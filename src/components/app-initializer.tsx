"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { useAppStore } from "@/store";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "@/lib/platform";
import {
  formatSpeed,
  isSafeHttpUrl,
  sanitizeHeaderLines,
  validateChecksum,
  type ChecksumAlgorithm,
  type DetectedChecksum,
} from "@/lib/utils";
import { AddDownloadModal } from "@/components/add-download-modal";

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

export function AppInitializer() {
  const pathname = usePathname();
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);

  useEffect(() => {
    setSelectedDownload(null);
  }, [pathname, setSelectedDownload]);

  const active = useAppStore((state) => state.active);
  const globalSpeed = useAppStore((state) => state.globalSpeed);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const showTaskbarProgress = useAppStore((state) => state.showTaskbarProgress);

  useEffect(() => {
    if (!isTauri()) {
      return;
    }

    if (showTaskbarProgress && active.length > 0) {
      let total = 0;
      let completed = 0;
      for (const d of active) {
        total += Number(d.totalLength) || 0;
        completed += Number(d.completedLength) || 0;
      }
      const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
      invoke("set_taskbar_progress", { progress: pct, status: "normal" }).catch(console.warn);
    } else {
      invoke("set_taskbar_progress", { progress: null, status: "none" }).catch(console.warn);
    }

    const tooltip =
      active.length > 0
        ? `Purrfect DL: ${active.length} active (${formatSpeed(globalSpeed, speedUnit)})`
        : "Purrfect DL — Ready";
    invoke("update_tray_tooltip", { tooltip }).catch(console.warn);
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
          listen("tray-pause-all", () => {
            void useAppStore.getState().pauseAllDownloads();
          })
            .then((f) => {
              if (isMounted) unlistens.push(f);
              else f();
            })
            .catch(console.warn);
          listen("tray-resume-all", () => {
            void useAppStore.getState().resumeAllDownloads();
          })
            .then((f) => {
              if (isMounted) unlistens.push(f);
              else f();
            })
            .catch(console.warn);
          listen<boolean>("tray-autostart-changed", (event) => {
            useAppStore.setState({ autoStart: event.payload });
          })
            .then((f) => {
              if (isMounted) unlistens.push(f);
              else f();
            })
            .catch(console.warn);
          listen<string>("aria2-error", (event) => {
            useAppStore.getState().setEngineStatus("error", event.payload);
          })
            .then((f) => {
              if (isMounted) unlistens.push(f);
              else f();
            })
            .catch(console.warn);
        })
        .catch(console.warn);
    }

    return () => {
      isMounted = false;
      unlistens.forEach((f) => f());
    };
  }, []);

  useEffect(() => {
    // Adaptive polling: 1s when downloads are active, 3s when idle to conserve system resources
    let timer: ReturnType<typeof setTimeout>;
    let isRunning = true;
    const poll = async () => {
      if (!isRunning) return;
      await fetchDownloads();
      if (!isRunning) return;
      const hasActive = useAppStore.getState().active.length > 0;
      timer = setTimeout(poll, hasActive ? 1000 : 3000);
    };
    void poll();

    // Listen for browser integration events
    let unlisten: (() => void) | undefined;
    if (isTauri()) {
      import("@tauri-apps/api/event")
        .then(({ listen }) => {
          if (!isRunning) return;
          return listen("browser-download", (event) => {
            const payload = event.payload as Record<string, unknown>;
            if (!payload || typeof payload.url !== "string" || !isSafeHttpUrl(payload.url)) {
              return;
            }
            const safeUrl = payload.url.trim();
            const safeReferrer =
              typeof payload.referrer === "string" && isSafeHttpUrl(payload.referrer)
                ? payload.referrer.trim()
                : undefined;

            const rawHeaders: string[] = [];
            if (typeof payload.cookies === "string") rawHeaders.push(`Cookie: ${payload.cookies}`);
            if (safeReferrer) rawHeaders.push(`Referer: ${safeReferrer}`);
            if (typeof payload.userAgent === "string") rawHeaders.push(`User-Agent: ${payload.userAgent}`);
            const headers = sanitizeHeaderLines(rawHeaders);

            const validFileSize =
              typeof payload.fileSize === "number" &&
              Number.isFinite(payload.fileSize) &&
              payload.fileSize >= 0
                ? payload.fileSize
                : undefined;

            void stageDownload({
              url: safeUrl,
              sourceUrl: safeReferrer || safeUrl,
              headers,
              filename: typeof payload.filename === "string" ? payload.filename : undefined,
              fileSize: validFileSize,
              checksum: parsePayloadChecksum(payload.checksum),
            });
          }).then((f) => {
            if (isRunning) {
              unlisten = f;
            } else {
              f();
            }
          });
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
      clearTimeout(timer);
      if (unlisten) unlisten();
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

  return <AddDownloadModal />;
}
