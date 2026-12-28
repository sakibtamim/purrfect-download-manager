"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { AlertCircle } from "lucide-react";
import {
  aria2Client,
  deriveResumeCapability,
  type Aria2Download,
  type Aria2FileServers,
} from "@/lib/aria2Client";
import { isTauri } from "@/lib/platform";
import {
  copyTextToClipboard,
  formatEta,
  getDownloadByteMetrics,
  getDownloadFileName,
  getDownloadFilePath,
} from "@/lib/downloadUiHelpers";
import { useAppStore } from "@/store";
import type { CompletionOptions } from "@/store/types";
import { getMetaStore } from "@/store/slices/download/runtimeState";
import { getSettingsStore } from "@/lib/settingsStore";
import type { CachedMeta } from "@/store/slices/muxRunner";
import {
  buildSegmentBuckets,
  formatMaskedUpstreamLabel,
  formatProgressTitle,
  isLoopbackProxyUri,
  mapServerRows,
  parseAria2LimitToKbps,
  resolveProgressStatusLabel,
} from "./progressHelpers";
import { CompletionOptionsTab, SpeedLimiterTab } from "./download-progress-tabs";
import { DownloadStatusTab } from "./download-status-tab";
import { DownloadCompleteView } from "./download-complete-view";

const PROGRESS_STATUS_KEYS = [
  "gid",
  "status",
  "totalLength",
  "completedLength",
  "downloadSpeed",
  "dir",
  "files",
  "errorMessage",
  "bitfield",
  "numPieces",
  "connections",
  "pieceLength",
];

type ProgressTabId = "status" | "limiter" | "completion";

export interface DownloadProgressViewProps {
  gid: string;
}

export function DownloadProgressView({ gid }: DownloadProgressViewProps) {
  const speedUnit = useAppStore((state) => state.speedUnit);
  const showCompletionDialog = useAppStore((state) => state.showCompletionDialog);
  const setShowCompletionDialog = useAppStore((state) => state.setShowCompletionDialog);

  const [activeTab, setActiveTab] = useState<ProgressTabId>("status");
  const [download, setDownload] = useState<Aria2Download | null>(null);
  const [fileServers, setFileServers] = useState<Aria2FileServers[]>([]);
  const [showDetails, setShowDetails] = useState(true);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | undefined>(undefined);
  const [downloadUrl, setDownloadUrl] = useState<string | undefined>(undefined);
  const [metaTitle, setMetaTitle] = useState<string | undefined>(undefined);
  const [completionOptions, setCompletionOptions] = useState<CompletionOptions>({});
  const [limiterEnabled, setLimiterEnabled] = useState(false);
  const [limiterKbps, setLimiterKbps] = useState(512);
  const [limiterLoaded, setLimiterLoaded] = useState(false);
  const [completionDialogAllowed, setCompletionDialogAllowed] = useState<boolean | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Load persisted metadata and per-GID options once
  useEffect(() => {
    if (!gid) return;
    let active = true;

    getMetaStore()
      .then(async (store) => {
        const cached = await store.get<CachedMeta>(gid);
        if (!active || !cached) return;
        setSourceUrl(cached.sourceUrl || cached.downloadUrl);
        setDownloadUrl(cached.downloadUrl);
        setMetaTitle(cached.title);
        if (cached.completionOptions) {
          setCompletionOptions(cached.completionOptions);
        }
      })
      .catch((err) => {
        console.debug("Progress window metaStore read unavailable:", err);
      });

    return () => {
      active = false;
    };
  }, [gid]);

  // Adaptive polling for tellStatus + getServers (and one-shot getOption for non-terminal GIDs)
  useEffect(() => {
    if (!gid) return;
    let active = true;
    let optionLoaded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      if (!active) return;
      let nextDelayMs: number | null = 3000;
      try {
        const statusData = await aria2Client.tellStatus(gid, PROGRESS_STATUS_KEYS);
        if (!active) return;
        setDownload(statusData);
        setError(null);

        const isTerminal =
          statusData.status === "complete" ||
          statusData.status === "removed" ||
          statusData.status === "error";

        if (isTerminal) {
          nextDelayMs = null;
          setFileServers([]);
          if (!optionLoaded) {
            optionLoaded = true;
            setLimiterLoaded(true);
          }
        } else {
          if (!optionLoaded) {
            optionLoaded = true;
            aria2Client
              .getOption(gid)
              .then((opts) => {
                if (!active) return;
                const parsed = parseAria2LimitToKbps(opts["max-download-limit"]);
                if (parsed !== null) {
                  setLimiterEnabled(true);
                  setLimiterKbps(parsed);
                } else {
                  setLimiterEnabled(false);
                }
                setLimiterLoaded(true);
              })
              .catch(() => {
                if (active) setLimiterLoaded(true);
              });
          }

          if (statusData.status === "active" || statusData.status === "waiting") {
            nextDelayMs = 1000;
            aria2Client
              .getServers(gid)
              .then((servers) => {
                if (active) setFileServers(servers);
              })
              .catch(() => {
                if (active) setFileServers([]);
              });
          } else if (statusData.status === "paused") {
            nextDelayMs = 3000;
            setFileServers([]);
          }
        }
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Unable to load download status.");
        if (!optionLoaded) {
          optionLoaded = true;
          setLimiterLoaded(true);
        }
        nextDelayMs = null;
      }

      if (active && nextDelayMs !== null) {
        timer = setTimeout(() => {
          void poll();
        }, nextDelayMs);
      }
    };

    void poll();

    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [gid]);

  const fileName = metaTitle || (download ? getDownloadFileName(download) : "Download");
  const filePath = download ? getDownloadFilePath(download) : undefined;
  const { totalLength, completedLength } = download
    ? getDownloadByteMetrics(download)
    : { totalLength: 0, completedLength: 0 };
  const speed = download ? parseInt(download.downloadSpeed, 10) || 0 : 0;
  const progress =
    totalLength > 0 ? Math.min(100, (completedLength / totalLength) * 100) : download?.status === "complete" ? 100 : 0;

  const isComplete = download?.status === "complete";
  const effectiveShowCompleteDialog = completionDialogAllowed ?? showCompletionDialog;

  // Mirror percentage + filename (or "Download complete") to OS window title
  useEffect(() => {
    if (!download) return;
    const title = isComplete ? "Download complete" : formatProgressTitle(progress, fileName);
    document.title = title;
    if (isTauri()) {
      import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
        .catch(() => {});
    }
  }, [download, isComplete, progress, fileName]);

  // Auto-resize standalone Tauri window to fit active state with zero clipping
  useEffect(() => {
    if (!isTauri()) return;
    const width = isComplete ? 540 : 560;
    const height = isComplete ? 280 : activeTab === "status" && showDetails ? 496 : 345;
    import("@tauri-apps/api/window")
      .then(({ getCurrentWindow, LogicalSize }) => {
        try {
          getCurrentWindow()
            .setSize(new LogicalSize(width, height))
            .catch((err) => {
              console.debug("Progress window resize failed:", err);
            });
        } catch (err) {
          console.debug("Progress window resize failed:", err);
        }
      })
      .catch(() => {});
  }, [isComplete, activeTab, showDetails]);

  const rawUri = download?.files?.[0]?.uris?.[0]?.uri;
  const safeRawUri = rawUri && !isLoopbackProxyUri(rawUri) ? rawUri : undefined;
  const safeSourceUrl = sourceUrl && !isLoopbackProxyUri(sourceUrl) ? sourceUrl : undefined;
  const displayUrl = safeSourceUrl || safeRawUri || "Unknown URL";

  const statusLabel = download
    ? resolveProgressStatusLabel(download.status, speed, completedLength)
    : error
      ? "Error"
      : "Connecting...";
  const eta = download?.status === "active" ? formatEta(totalLength - completedLength, speed) : null;
  const resumeCap = download ? deriveResumeCapability(download) : "unknown";

  const segmentBuckets = download
    ? buildSegmentBuckets(download.bitfield || "", parseInt(download.numPieces || "0", 10) || 0, 48)
    : [];
  const upstreamHostUrl =
    downloadUrl && !isLoopbackProxyUri(downloadUrl)
      ? downloadUrl
      : safeSourceUrl || "";
  const serverRows = mapServerRows(fileServers, upstreamHostUrl);
  const upstreamLabel = formatMaskedUpstreamLabel(upstreamHostUrl);

  const handleCopyUrl = () => {
    if (!displayUrl || displayUrl === "Unknown URL" || isLoopbackProxyUri(displayUrl)) return;
    void copyTextToClipboard(displayUrl).then((ok) => {
      if (!ok) return;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      setCopiedUrl(true);
      copiedTimerRef.current = setTimeout(() => setCopiedUrl(false), 1800);
    });
  };

  const handleTogglePause = useCallback(async () => {
    if (!download) return;
    try {
      if (download.status === "paused" || download.status === "waiting") {
        await aria2Client.unpause(gid);
        setDownload((prev) => (prev ? { ...prev, status: "active" } : prev));
      } else if (download.status === "active") {
        await aria2Client.pause(gid);
        setDownload((prev) => (prev ? { ...prev, status: "paused", downloadSpeed: "0" } : prev));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed.");
    }
  }, [download, gid]);

  const handleCancel = useCallback(async () => {
    try {
      await aria2Client.remove(gid);
      setDownload((prev) => (prev ? { ...prev, status: "removed", downloadSpeed: "0" } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel download.");
    }
  }, [gid]);

  const handleRetry = useCallback(async () => {
    setIsRetrying(true);
    setRetryNotice(null);
    try {
      if (isTauri()) {
        const { emit } = await import("@tauri-apps/api/event");
        await emit("progress-retry-download", { gid });
        setRetryNotice("Retry requested in main window.");
      } else {
        setError("Retry requires the desktop main window.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to request retry.");
    } finally {
      setIsRetrying(false);
    }
  }, [gid]);

  const handleCloseWindow = useCallback(() => {
    if (isTauri()) {
      import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().close())
        .catch(() => window.close());
    } else {
      window.close();
    }
  }, []);

  // Re-check persisted showCompletionDialog when transitioning to complete; auto-close if disabled
  useEffect(() => {
    if (!isComplete) return;
    let active = true;
    getSettingsStore()
      .then(async (store) => {
        if (typeof store.reload === "function") {
          try {
            await store.reload();
          } catch {
            // Ignore reload errors in non-file stores
          }
        }
        const stored = await store.get<boolean>("showCompletionDialog");
        const allowed = stored !== null && stored !== undefined ? stored : true;
        if (!active) return;
        setCompletionDialogAllowed(allowed);
        if (!allowed) {
          handleCloseWindow();
        }
      })
      .catch(() => {
        if (active) setCompletionDialogAllowed(true);
      });
    return () => {
      active = false;
    };
  }, [isComplete, handleCloseWindow]);

  const handleApplySpeedLimit = useCallback(
    async (enabled: boolean, kbps: number) => {
      const value = enabled ? `${kbps}K` : "0";
      await aria2Client.changeOption(gid, { "max-download-limit": value });
      setLimiterEnabled(enabled);
      setLimiterKbps(kbps);
    },
    [gid]
  );

  const handleSaveCompletionOptions = useCallback(
    async (next: CompletionOptions) => {
      setCompletionOptions(next);
      const store = await getMetaStore();
      const existing = (await store.get<CachedMeta>(gid)) || {
        totalLength: String(totalLength),
        completedLength: String(completedLength),
        addedAt: Date.now(),
      };
      await store.set(gid, { ...existing, completionOptions: next });
      await store.save();
    },
    [gid, totalLength, completedLength]
  );

  const isTerminal =
    download?.status === "complete" ||
    download?.status === "removed" ||
    download?.status === "error";

  if (!gid) {
    return (
      <div className="flex-1 flex items-center justify-center p-4 text-xs text-muted-foreground">
        No download GID specified.
      </div>
    );
  }

  if (isComplete && download) {
    if (completionDialogAllowed === false) {
      return null;
    }
    return (
      <DownloadCompleteView
        address={displayUrl}
        savedPath={filePath || ""}
        dir={download.dir || ""}
        totalBytes={totalLength || completedLength}
        dontShowAgain={!effectiveShowCompleteDialog}
        onToggleDontShowAgain={(checked) => {
          const next = !checked;
          setCompletionDialogAllowed(next);
          void setShowCompletionDialog(next);
        }}
        onClose={handleCloseWindow}
      />
    );
  }

  return (
    <div className="h-screen flex flex-col bg-background text-foreground overflow-hidden select-none">
      {/* Tab Bar */}
      <div
        role="tablist"
        aria-label="Download progress tabs"
        className="flex items-center gap-1 px-3 pt-2.5 pb-1.5 border-b border-border bg-card/50 shrink-0"
      >
        {(
          [
            { id: "status", label: "Download status" },
            { id: "limiter", label: "Speed Limiter" },
            { id: "completion", label: "Options on completion" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-2.5 py-1 rounded-md text-xs transition-colors cursor-pointer ${
              activeTab === tab.id
                ? "bg-primary/15 text-primary font-semibold"
                : "text-muted-foreground hover:text-foreground hover:bg-muted/60"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-2.5 min-h-0">
        {error && (
          <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive flex items-center gap-2">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
        )}
        {retryNotice && !error && (
          <div className="rounded-md border border-primary/30 bg-primary/10 px-2.5 py-1.5 text-xs text-primary">
            {retryNotice}
          </div>
        )}

        {activeTab === "status" && (
          <DownloadStatusTab
            download={download}
            fileName={fileName}
            filePath={filePath}
            displayUrl={displayUrl}
            copiedUrl={copiedUrl}
            onCopyUrl={handleCopyUrl}
            statusLabel={statusLabel}
            totalLength={totalLength}
            completedLength={completedLength}
            progress={progress}
            speed={speed}
            speedUnit={speedUnit}
            eta={eta}
            resumeCap={resumeCap}
            showDetails={showDetails}
            onToggleDetails={() => setShowDetails((prev) => !prev)}
            segmentBuckets={segmentBuckets}
            serverRows={serverRows}
            upstreamLabel={upstreamLabel}
            isTerminal={Boolean(isTerminal)}
            onTogglePause={() => void handleTogglePause()}
            onCancel={() => void handleCancel()}
            onRetry={() => void handleRetry()}
            isRetrying={isRetrying}
            onCloseWindow={handleCloseWindow}
          />
        )}

        {activeTab === "limiter" && (
          <SpeedLimiterTab
            key={`limiter-${limiterLoaded}-${limiterEnabled}-${limiterKbps}`}
            initialEnabled={limiterEnabled}
            initialKbps={limiterKbps}
            disabled={isTerminal}
            onApply={handleApplySpeedLimit}
          />
        )}

        {activeTab === "completion" && (
          <CompletionOptionsTab
            options={completionOptions}
            onChange={handleSaveCompletionOptions}
          />
        )}
      </div>
    </div>
  );
}
