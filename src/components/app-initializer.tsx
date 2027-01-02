"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Loader2 } from "lucide-react";
import { useAppStore } from "@/store";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "@/lib/platform";
import {
  formatSpeed,
  isDirectMediaUrl,
  isManifestUrl,
  isMediaPageUrl,
  isPublicHttpUrl,
  isSafeHttpUrl,
  sanitizeHeaderLines,
  validateChecksum,
  type ChecksumAlgorithm,
  type DetectedChecksum,
} from "@/lib/utils";
import { ytdlpClient } from "@/lib/ytdlpClient";
import type { BatchDownloadItem, StagedDownload } from "@/store/types";
import { AddDownloadModal } from "@/components/add-download-modal";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export function handleAria2ErrorEvent(message: string): void {
  useAppStore.getState().setEngineStatus("error", message);
}

export function handleAria2CrashedEvent(message: string): void {
  const text =
    message?.trim() || "Download engine crashed and could not be restarted.";
  useAppStore.getState().setEngineStatus("error", text);
}

export function handleAria2RestartedEvent(): void {
  useAppStore.getState().setEngineStatus("connected", null);
  void useAppStore
    .getState()
    .fetchDownloads()
    .catch((err) => {
      console.warn("Failed to refresh downloads after aria2 restart:", err);
    });
}

export function attachAria2LifecycleListeners(
  listen: <T>(
    event: string,
    handler: (event: { payload: T }) => void
  ) => Promise<() => void>,
  onUnlisten: (unlisten: () => void) => void
): void {
  listen("tray-pause-all", () => {
    void useAppStore
      .getState()
      .pauseAllDownloads()
      .catch((err) => {
        console.warn("Failed to pause all downloads from tray:", err);
      });
  })
    .then(onUnlisten)
    .catch(console.warn);
  listen("tray-resume-all", () => {
    void useAppStore
      .getState()
      .resumeAllDownloads()
      .catch((err) => {
        console.warn("Failed to resume all downloads from tray:", err);
      });
  })
    .then(onUnlisten)
    .catch(console.warn);
  listen<boolean>("tray-autostart-changed", (event) => {
    useAppStore.setState({ autoStart: event.payload });
  })
    .then(onUnlisten)
    .catch(console.warn);
  listen<string>("aria2-error", (event) => {
    handleAria2ErrorEvent(event.payload);
  })
    .then(onUnlisten)
    .catch(console.warn);
  listen<string>("aria2-crashed", (event) => {
    handleAria2CrashedEvent(event.payload);
  })
    .then(onUnlisten)
    .catch(console.warn);
  listen<number>("aria2-restarted", () => {
    handleAria2RestartedEvent();
  })
    .then(onUnlisten)
    .catch(console.warn);
}

const KNOWN_CHECKSUM_ALGOS = new Set<ChecksumAlgorithm>([
  "md5",
  "sha1",
  "sha224",
  "sha256",
  "sha384",
  "sha512",
]);

function parsePayloadChecksum(raw: unknown): DetectedChecksum | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.algorithm !== "string" || typeof obj.digest !== "string") return undefined;
  const algo = obj.algorithm.toLowerCase().replace("-", "") as ChecksumAlgorithm;
  if (!KNOWN_CHECKSUM_ALGOS.has(algo)) return undefined;
  const source =
    obj.source === "labeled" ||
    obj.source === "raw-length" ||
    obj.source === "manual" ||
    obj.source === "checksum-file"
      ? obj.source
      : "labeled";
  const candidate: DetectedChecksum = {
    algorithm: algo,
    digest: obj.digest.trim(),
    source,
  };
  return validateChecksum(candidate) ? candidate : undefined;
}

const SAFE_EXT_RE = /^[a-z0-9]{1,10}$/i;

function getUrlOrigin(rawUrl?: string): string | undefined {
  if (!rawUrl || !isSafeHttpUrl(rawUrl)) return undefined;
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return undefined;
  }
}

function stripCookieHeaders(headers: string[]): string[] {
  return headers.filter((line) => line.split(":")[0]?.trim().toLowerCase() !== "cookie");
}

function sanitizeMediaFilename(rawTitle: string, primaryExt?: string, secondaryExt?: string): string {
  const cleanTitle = rawTitle
    .replace(/[\x00-\x1f\x7f/\\]/g, "")
    .replace(/[.\s]+$/, "")
    .trim()
    .slice(0, 200)
    .replace(/[.\s]+$/, "");
  const titleBase = cleanTitle || "video";
  let safeExt = "mp4";
  for (const candidate of [primaryExt, secondaryExt]) {
    if (typeof candidate !== "string") continue;
    const cleaned = candidate.trim().replace(/^\.+/, "").toLowerCase();
    if (SAFE_EXT_RE.test(cleaned)) {
      safeExt = cleaned;
      break;
    }
  }
  return `${titleBase}.${safeExt}`;
}

function buildHeaders(
  payload: Record<string, unknown>,
  safeReferrer?: string,
  destinationUrl?: string,
  cookieOrigin?: string
): string[] {
  const rawHeaders: string[] = [];
  if (typeof payload.cookies === "string") {
    const destOrigin = destinationUrl ? getUrlOrigin(destinationUrl) : undefined;
    const allowCookies =
      destinationUrl === undefined ||
      (Boolean(cookieOrigin) && Boolean(destOrigin) && destOrigin === cookieOrigin);
    if (allowCookies) {
      rawHeaders.push(`Cookie: ${payload.cookies}`);
    }
  }
  if (safeReferrer) rawHeaders.push(`Referer: ${safeReferrer}`);
  if (typeof payload.userAgent === "string") rawHeaders.push(`User-Agent: ${payload.userAgent}`);
  return sanitizeHeaderLines(rawHeaders);
}

/**
 * Formats a concise, user-facing error message when yt-dlp cannot extract media from a page.
 */
export function formatMediaGrabErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (/timed out/i.test(raw)) {
    return "Video extraction timed out. Open the video's direct page and try again.";
  }
  if (/unsupported url/i.test(raw)) {
    return "Could not extract video from this page (unsupported URL). Open the video's post page and try again.";
  }
  if (/could not find a direct stream url/i.test(raw)) {
    return "Could not extract a downloadable video stream from this page. Open the video's post page and try again.";
  }
  return "Could not extract video from this page. Open the video's post page and try again.";
}

async function notifyGrabMediaError(body: string): Promise<void> {
  if (!isTauri()) return;
  try {
    const { isPermissionGranted, requestPermission, sendNotification } = await import(
      "@tauri-apps/plugin-notification"
    );
    let permissionGranted = await isPermissionGranted();
    if (!permissionGranted) {
      const permission = await requestPermission();
      permissionGranted = permission === "granted";
    }
    if (permissionGranted) {
      sendNotification({
        title: "Video Extraction Failed",
        body,
      });
    }
  } catch (e) {
    console.warn("Notification failed", e);
  }
}

export interface HandleBrowserGrabMediaOptions {
  inFlightUrls?: Set<string>;
  onExtractionStateChange?: (extracting: boolean) => void;
  onConfirmUntrustedGrab?: (payload: Record<string, unknown>, targetUrl: string) => void;
}

/**
 * Handles a `browser-grab-media` payload from the extension bridge.
 * Refuses to fall back to staging an HTML media webpage when yt-dlp extraction fails.
 */
export async function handleBrowserGrabMediaPayload(
  rawPayload: unknown,
  stageDownload: (download: StagedDownload) => Promise<void> | void,
  options?: HandleBrowserGrabMediaOptions
): Promise<void> {
  const payload = rawPayload as Record<string, unknown> | null;
  if (!payload) return;
  const rawUrl = typeof payload.url === "string" ? payload.url.trim() : "";
  const rawPageUrl = typeof payload.pageUrl === "string" ? payload.pageUrl.trim() : "";
  const safePageUrl = rawPageUrl && isPublicHttpUrl(rawPageUrl) ? rawPageUrl : undefined;
  const safeDirectUrl = rawUrl && isPublicHttpUrl(rawUrl) ? rawUrl : undefined;
  const safeUrl = safeDirectUrl || safePageUrl;
  if (!safeUrl) {
    return;
  }
  const safeReferrer =
    typeof payload.referrer === "string" && isSafeHttpUrl(payload.referrer)
      ? payload.referrer.trim()
      : undefined;
  const cookieOrigin = safePageUrl ? getUrlOrigin(safePageUrl) : getUrlOrigin(safeDirectUrl);
  const explicitFilename = typeof payload.filename === "string" ? payload.filename : undefined;
  const urlIsMediaPage = isMediaPageUrl(safeUrl);
  const pageIsMediaHost = Boolean(safePageUrl && isMediaPageUrl(safePageUrl));
  const urlIsDirectMedia = isDirectMediaUrl(safeUrl);
  const urlIsManifest = isManifestUrl(safeUrl);
  // browser-grab-media only fires from the floating media bar/sniffer (regular file downloads
  // use browser-download), so any non-direct URL or HLS/DASH manifest should try yt-dlp.
  const shouldExtract = urlIsMediaPage || pageIsMediaHost || urlIsManifest || !urlIsDirectMedia;

  if (shouldExtract) {
    const targetUrl = urlIsMediaPage ? safeUrl : pageIsMediaHost ? safePageUrl! : safeUrl;
    const isAllowlistedHost = isMediaPageUrl(targetUrl);
    const hasCookies = typeof payload.cookies === "string" && payload.cookies.trim().length > 0;
    if (!isAllowlistedHost && hasCookies && options?.onConfirmUntrustedGrab) {
      options.onConfirmUntrustedGrab(payload, targetUrl);
      return;
    }
    if (options?.inFlightUrls?.has(targetUrl)) {
      return;
    }
    options?.inFlightUrls?.add(targetUrl);
    options?.onExtractionStateChange?.(true);
    const extractHeaders = buildHeaders(payload, safeReferrer || safePageUrl, targetUrl, cookieOrigin);
    let extractedInfo: Awaited<ReturnType<typeof ytdlpClient.extractVideoInfo>> | null = null;
    let extractError: unknown = null;
    try {
      extractedInfo = await ytdlpClient.extractVideoInfo(targetUrl, { headers: extractHeaders });
    } catch (err) {
      extractError = err;
    } finally {
      options?.inFlightUrls?.delete(targetUrl);
      options?.onExtractionStateChange?.(false);
    }

    if (extractedInfo) {
      const topFormat = extractedInfo.formats?.[0];
      await stageDownload({
        url: topFormat?.url || extractedInfo.url || safeUrl,
        sourceUrl: targetUrl,
        headers: extractHeaders,
        filename: extractedInfo.title
          ? sanitizeMediaFilename(extractedInfo.title, topFormat?.ext, extractedInfo.ext)
          : explicitFilename,
        fileSize: extractedInfo.fileSize || topFormat?.fileSize || undefined,
        mediaFormats: extractedInfo.formats,
        ...(extractedInfo.subtitles?.length ? { subtitles: extractedInfo.subtitles } : {}),
        ...(extractedInfo.hasChapters ? { hasChapters: true } : {}),
        ...(extractedInfo.thumbnail ? { thumbnail: extractedInfo.thumbnail } : {}),
      });
      return;
    }

    const hasDistinctDirectUrl =
      Boolean(safeDirectUrl) &&
      safeDirectUrl !== targetUrl &&
      !isMediaPageUrl(safeDirectUrl!) &&
      isDirectMediaUrl(safeDirectUrl!);
    if (hasDistinctDirectUrl) {
      console.warn(
        "yt-dlp extraction failed for browser-grab-media, falling back to direct URL:",
        extractError
      );
      const sameOriginFallback = getUrlOrigin(safeDirectUrl!) === getUrlOrigin(targetUrl);
      const fallbackHeaders = sameOriginFallback ? extractHeaders : stripCookieHeaders(extractHeaders);
      await stageDownload({
        url: safeDirectUrl!,
        sourceUrl: safePageUrl || safeReferrer || safeDirectUrl!,
        headers: fallbackHeaders,
        filename: explicitFilename,
      });
      return;
    }
    console.warn(
      "yt-dlp extraction failed for browser-grab-media; refusing to stage webpage URL:",
      extractError
    );
    await notifyGrabMediaError(formatMediaGrabErrorMessage(extractError));
    return;
  }

  const directHeaders = buildHeaders(payload, safeReferrer || safePageUrl, safeUrl, cookieOrigin);
  await stageDownload({
    url: safeUrl,
    sourceUrl: safePageUrl || safeReferrer || safeUrl,
    headers: directHeaders,
    filename: explicitFilename,
  });
}

export interface TaskbarProgressState {
  progress: number | null;
  status: string;
}

export function getAppPollIntervalMs(hasActive: boolean, isHidden: boolean): number {
  if (hasActive) {
    return isHidden ? 5000 : 1000;
  }
  return isHidden ? 15000 : 3000;
}

export function shouldSendTaskbarProgress(
  prev: TaskbarProgressState | null,
  next: TaskbarProgressState
): boolean {
  return !prev || prev.progress !== next.progress || prev.status !== next.status;
}

export function shouldSendTrayTooltip(prev: string | null, next: string): boolean {
  return prev !== next;
}

export interface TrayUnloadBusyInput {
  active: ReadonlyArray<{ gid: string }>;
  pendingMuxes: ReadonlyArray<{ status?: string }>;
  pendingPostQueueAction: string | null;
  postQueueAction?: string;
  stagedDownload: unknown;
  stagedBatch: unknown;
  stagedPlaylist: unknown;
  extractingMediaCount: number;
  pendingUntrustedGrab: unknown;
}

export function computeTrayUnloadBusy(input: TrayUnloadBusyInput): boolean {
  if (input.active.some((d) => d.gid.startsWith("ytdlp:"))) return true;
  if (input.pendingMuxes.some((m) => m.status !== "error")) return true;
  if (input.pendingPostQueueAction !== null) return true;
  if (input.postQueueAction && input.postQueueAction !== "none") return true;
  if (input.stagedDownload !== null) return true;
  if (input.stagedBatch !== null) return true;
  if (input.stagedPlaylist !== null) return true;
  if (input.extractingMediaCount > 0) return true;
  if (input.pendingUntrustedGrab !== null) return true;
  return false;
}

export function AppInitializer() {
  const pathname = usePathname();
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const [extractingMediaCount, setExtractingMediaCount] = useState(0);
  const inFlightMediaExtractionsRef = useRef(new Set<string>());
  const lastTaskbarRef = useRef<TaskbarProgressState | null>(null);
  const lastTrayTooltipRef = useRef<string | null>(null);
  const lastTrayBusyRef = useRef<boolean | null>(null);
  const lastFreeMemoryInTrayRef = useRef<boolean | null>(null);
  const [pendingUntrustedGrab, setPendingUntrustedGrab] = useState<{
    payload: Record<string, unknown>;
    targetUrl: string;
  } | null>(null);

  useEffect(() => {
    setSelectedDownload(null);
  }, [pathname, setSelectedDownload]);

  const active = useAppStore((state) => state.active);
  const globalSpeed = useAppStore((state) => state.globalSpeed);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const showTaskbarProgress = useAppStore((state) => state.showTaskbarProgress);
  const freeMemoryInTray = useAppStore((state) => state.freeMemoryInTray);
  const pendingMuxes = useAppStore((state) => state.pendingMuxes);
  const pendingPostQueueAction = useAppStore((state) => state.pendingPostQueueAction);
  const postQueueAction = useAppStore((state) => state.postQueueAction);
  const stagedDownload = useAppStore((state) => state.stagedDownload);
  const stagedBatch = useAppStore((state) => state.stagedBatch);
  const stagedPlaylist = useAppStore((state) => state.stagedPlaylist);

  useEffect(() => {
    if (!isTauri()) {
      return;
    }
    if (lastFreeMemoryInTrayRef.current !== freeMemoryInTray) {
      lastFreeMemoryInTrayRef.current = freeMemoryInTray;
      invoke("set_free_memory_in_tray", { enabled: freeMemoryInTray }).catch(console.warn);
    }
  }, [freeMemoryInTray]);

  useEffect(() => {
    if (!isTauri()) {
      return;
    }
    const busy = computeTrayUnloadBusy({
      active,
      pendingMuxes,
      pendingPostQueueAction,
      postQueueAction,
      stagedDownload,
      stagedBatch,
      stagedPlaylist,
      extractingMediaCount,
      pendingUntrustedGrab,
    });
    if (lastTrayBusyRef.current !== busy) {
      lastTrayBusyRef.current = busy;
      invoke("set_tray_unload_busy", { busy }).catch(console.warn);
    }
  }, [
    active,
    pendingMuxes,
    pendingPostQueueAction,
    postQueueAction,
    stagedDownload,
    stagedBatch,
    stagedPlaylist,
    extractingMediaCount,
    pendingUntrustedGrab,
  ]);

  useEffect(() => {
    if (!isTauri()) {
      return;
    }

    let nextTaskbar: TaskbarProgressState;
    if (showTaskbarProgress && active.length > 0) {
      let total = 0;
      let completed = 0;
      for (const d of active) {
        total += Number(d.totalLength) || 0;
        completed += Number(d.completedLength) || 0;
      }
      const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
      nextTaskbar = { progress: pct, status: "normal" };
    } else {
      nextTaskbar = { progress: null, status: "none" };
    }

    if (shouldSendTaskbarProgress(lastTaskbarRef.current, nextTaskbar)) {
      lastTaskbarRef.current = nextTaskbar;
      invoke("set_taskbar_progress", { ...nextTaskbar }).catch(console.warn);
    }

    const tooltip =
      active.length > 0
        ? `Purrfect Download Manager: ${active.length} active (${formatSpeed(globalSpeed, speedUnit)})`
        : "Purrfect Download Manager — Ready";
    if (shouldSendTrayTooltip(lastTrayTooltipRef.current, tooltip)) {
      lastTrayTooltipRef.current = tooltip;
      invoke("update_tray_tooltip", { tooltip }).catch(console.warn);
    }
  }, [active, globalSpeed, speedUnit, showTaskbarProgress]);

  const fetchDownloads = useAppStore((state) => state.fetchDownloads);
  const stageDownload = useAppStore((state) => state.stageDownload);

  useEffect(() => {
    let isMounted = true;
    const unlistens: (() => void)[] = [];

    if (isTauri()) {
      invoke<string | null>("get_aria2_error")
        .then((err) => {
          if (err && isMounted) {
            useAppStore.getState().setEngineStatus("error", err);
          }
        })
        .catch((err) => {
          console.debug("get_aria2_error unavailable:", err);
        });

      import("@tauri-apps/api/event")
        .then(({ listen }) => {
          if (!isMounted) return;
          attachAria2LifecycleListeners(listen, (f) => {
            if (isMounted) unlistens.push(f);
            else f();
          });
        })
        .catch(console.warn);
    }

    return () => {
      isMounted = false;
      unlistens.forEach((f) => f());
    };
  }, []);

  useEffect(() => {
    // Visibility-aware adaptive polling:
    // active: 1s visible / 5s hidden; idle: 3s visible / 15s hidden.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isRunning = true;
    let isPolling = false;
    let wasHidden = typeof document !== "undefined" ? document.hidden : false;

    const scheduleNext = () => {
      if (!isRunning) return;
      if (timer !== undefined) clearTimeout(timer);
      const hasActive = useAppStore.getState().active.length > 0;
      const isHidden = typeof document !== "undefined" && document.hidden;
      timer = setTimeout(() => {
        void poll();
      }, getAppPollIntervalMs(hasActive, isHidden));
    };

    const poll = async () => {
      if (!isRunning || isPolling) return;
      isPolling = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        await fetchDownloads();
      } finally {
        isPolling = false;
      }
      if (!isRunning) return;
      scheduleNext();
    };

    const handleVisibilityChange = () => {
      if (!isRunning || typeof document === "undefined") return;
      const isHidden = document.hidden;
      const becameVisible = wasHidden && !isHidden;
      wasHidden = isHidden;
      if (becameVisible) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        void poll();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    void poll();

    // Listen for browser integration events & drain cold-launch queue
    const browserUnlistens: (() => void)[] = [];
    if (isTauri()) {
      const handleBrowserDownload = (rawPayload: unknown) => {
        const payload = rawPayload as Record<string, unknown> | null;
        if (!payload || typeof payload.url !== "string" || !isSafeHttpUrl(payload.url)) {
          return;
        }
        const safeUrl = payload.url.trim();
        const safeReferrer =
          typeof payload.referrer === "string" && isSafeHttpUrl(payload.referrer)
            ? payload.referrer.trim()
            : undefined;

        const headers = buildHeaders(payload, safeReferrer);
        const validFileSize =
          typeof payload.fileSize === "number" &&
          Number.isFinite(payload.fileSize) &&
          payload.fileSize >= 0
            ? payload.fileSize
            : undefined;

        const validRiskReasons = Array.isArray(payload.riskReasons)
          ? payload.riskReasons.filter((r): r is string => typeof r === "string")
          : undefined;

        void stageDownload({
          url: safeUrl,
          sourceUrl: safeReferrer || safeUrl,
          headers,
          filename: typeof payload.filename === "string" ? payload.filename : undefined,
          fileSize: validFileSize,
          checksum: parsePayloadChecksum(payload.checksum),
          risky: typeof payload.risky === "boolean" ? payload.risky : undefined,
          riskReasons: validRiskReasons,
        });
      };

      const handleBrowserDownloadBatch = (rawPayload: unknown) => {
        const payload = rawPayload as Record<string, unknown> | null;
        if (!payload || !Array.isArray(payload.urls)) return;
        const urls: BatchDownloadItem[] = [];
        for (const item of payload.urls) {
          if (typeof item === "string") {
            if (isSafeHttpUrl(item)) {
              urls.push({ url: item.trim() });
            }
            continue;
          }
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec.url !== "string" || !isSafeHttpUrl(rec.url)) continue;
          const itemRiskReasons = Array.isArray(rec.riskReasons)
            ? rec.riskReasons.filter((r): r is string => typeof r === "string")
            : undefined;
          urls.push({
            url: rec.url.trim(),
            filename: typeof rec.filename === "string" ? rec.filename : undefined,
            cookies: typeof rec.cookies === "string" ? rec.cookies : undefined,
            checksum: parsePayloadChecksum(rec.checksum),
            risky: typeof rec.risky === "boolean" ? rec.risky : undefined,
            riskReasons: itemRiskReasons,
          });
        }
        if (urls.length === 0) return;
        useAppStore.getState().stageBatch({
          urls,
          referrer: typeof payload.referrer === "string" ? payload.referrer : undefined,
          cookies: typeof payload.cookies === "string" ? payload.cookies : undefined,
          userAgent: typeof payload.userAgent === "string" ? payload.userAgent : undefined,
          pageUrl: typeof payload.pageUrl === "string" ? payload.pageUrl : undefined,
        });
      };

      const handleBrowserGrabMedia = (rawPayload: unknown) => {
        void handleBrowserGrabMediaPayload(rawPayload, stageDownload, {
          inFlightUrls: inFlightMediaExtractionsRef.current,
          onExtractionStateChange: (extracting) => {
            if (!isRunning) return;
            setExtractingMediaCount((count) => Math.max(0, count + (extracting ? 1 : -1)));
          },
          onConfirmUntrustedGrab: (payload, targetUrl) => {
            if (!isRunning) return;
            setPendingUntrustedGrab({ payload, targetUrl });
          },
        });
      };

      const dispatchQueuedEvent = (entry: { event: string; payload: unknown }) => {
        if (!entry || typeof entry.event !== "string") return;
        switch (entry.event) {
          case "browser-download":
            handleBrowserDownload(entry.payload);
            break;
          case "browser-download-batch":
            handleBrowserDownloadBatch(entry.payload);
            break;
          case "browser-grab-media":
            handleBrowserGrabMedia(entry.payload);
            break;
          default:
            break;
        }
      };

      const handleProgressRetry = (rawPayload: unknown) => {
        const payload = rawPayload as Record<string, unknown> | null;
        const gid = typeof payload?.gid === "string" ? payload.gid.trim() : "";
        if (!gid) return;
        void useAppStore.getState().redownload(gid);
      };

      import("@tauri-apps/api/event")
        .then(async ({ listen }) => {
          if (!isRunning) return;
          const regs = await Promise.all([
            listen("browser-download", (event) => handleBrowserDownload(event.payload)),
            listen("browser-download-batch", (event) => handleBrowserDownloadBatch(event.payload)),
            listen("browser-grab-media", (event) => handleBrowserGrabMedia(event.payload)),
            listen("progress-retry-download", (event) => handleProgressRetry(event.payload)),
          ]);
          if (!isRunning) {
            regs.forEach((f) => f());
            return;
          }
          browserUnlistens.push(...regs);

          try {
            const pending = await invoke<Array<{ event: string; payload: unknown }>>(
              "take_pending_extension_events"
            );
            if (isRunning && Array.isArray(pending)) {
              for (const entry of pending) {
                dispatchQueuedEvent(entry);
              }
            }
          } catch (drainErr) {
            console.debug("take_pending_extension_events unavailable:", drainErr);
          }
        })
        .catch((e) => console.warn("Tauri event listen failed:", e));
    }

    // Handle Drag & Drop
    const handleDragOver = (e: DragEvent) => e.preventDefault();
    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      const rawDrop = e.dataTransfer?.getData("text/plain") || e.dataTransfer?.getData("text/uri-list") || "";
      const candidateUrl = rawDrop
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith("#"));
      if (candidateUrl && isSafeHttpUrl(candidateUrl)) {
        void stageDownload({ url: candidateUrl, headers: [] });
      }
    };

    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("drop", handleDrop);

    return () => {
      isRunning = false;
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      browserUnlistens.forEach((f) => f());
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("drop", handleDrop);
    };
  }, [fetchDownloads, stageDownload]);

  // Global WebKit/Browser context menu suppression
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      const target =
        e.target instanceof Element
          ? e.target
          : e.target instanceof Node
            ? e.target.parentElement
            : null;
      if (!target) return;
      const isEditable =
        (target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(target.closest("[contenteditable]:not([contenteditable='false'])"));
      const allowNativeMenu =
        isEditable ||
        Boolean(target.closest("input, textarea, a[href], .select-all, .select-text, [data-native-contextmenu]"));
      if (!allowNativeMenu) {
        e.preventDefault();
      }
    };

    window.addEventListener("contextmenu", handleContextMenu);
    return () => {
      window.removeEventListener("contextmenu", handleContextMenu);
    };
  }, []);

  const handleConfirmUntrustedGrab = (includeCookies: boolean) => {
    const pending = pendingUntrustedGrab;
    setPendingUntrustedGrab(null);
    if (!pending) return;
    const nextPayload = includeCookies
      ? pending.payload
      : { ...pending.payload, cookies: undefined };
    void handleBrowserGrabMediaPayload(nextPayload, stageDownload, {
      inFlightUrls: inFlightMediaExtractionsRef.current,
      onExtractionStateChange: (extracting) => {
        setExtractingMediaCount((count) => Math.max(0, count + (extracting ? 1 : -1)));
      },
    });
  };

  return (
    <>
      <AddDownloadModal />
      {pendingUntrustedGrab && (
        <Dialog open onOpenChange={(open) => !open && setPendingUntrustedGrab(null)}>
          <DialogContent className="sm:max-w-[440px] bg-card border-border text-foreground p-5 gap-3">
            <DialogHeader>
              <DialogTitle className="text-base font-semibold">Confirm Media Extraction</DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                This request asks yt-dlp to extract media from a non-allowlisted site using your browser cookies.
              </DialogDescription>
            </DialogHeader>
            <p className="text-[11px] font-mono break-all rounded-md border border-border bg-muted/40 p-2">
              {pendingUntrustedGrab.targetUrl}
            </p>
            <DialogFooter className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <Button variant="ghost" size="sm" onClick={() => setPendingUntrustedGrab(null)}>
                Cancel
              </Button>
              <Button variant="outline" size="sm" onClick={() => handleConfirmUntrustedGrab(false)}>
                Extract Without Cookies
              </Button>
              <Button size="sm" onClick={() => handleConfirmUntrustedGrab(true)}>
                Allow &amp; Extract
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {extractingMediaCount > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-full border border-border bg-card/95 px-3.5 py-2 text-xs font-medium text-foreground shadow-lg backdrop-blur"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
          <span>
            {extractingMediaCount > 1
              ? `Extracting media info (${extractingMediaCount})...`
              : "Extracting media info..."}
          </span>
        </div>
      )}
    </>
  );
}
