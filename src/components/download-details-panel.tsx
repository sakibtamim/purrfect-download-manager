"use client";

import { useAppStore } from "@/store";
import { useState, useEffect, useRef } from "react";
import { aria2Client } from "@/lib/aria2Client";
import {
  X,
  FolderOpen,
  Trash2,
  Play,
  Check,
  RefreshCw,
  Link2,
  ExternalLink,
} from "lucide-react";
import { canOpenProgressWindow, openProgressWindow } from "@/lib/platform";
import { DeleteDownloadDialog } from "@/components/delete-download-dialog";
import { RefreshAddressDialog } from "@/components/refresh-address-dialog";
import { OverviewTab } from "@/components/download-details/overview-tab";
import { PiecesTab } from "@/components/download-details/pieces-tab";
import { parseAria2LimitToKbps } from "@/components/progress/progressHelpers";
import {
  NetworkTab,
  RANGE_PROXY_URI_RE,
  resolveConnectionEndpoint,
} from "@/components/download-details/network-tab";
import {
  copyTextToClipboard,
  formatAddedAt,
  formatBytes,
  formatEta,
  getDownloadByteMetrics,
  getDownloadFileName,
  getDownloadFilePath,
  getFileIcon,
  getStatusText,
  openDownloadFile,
  revealDownloadInFolder,
} from "@/lib/downloadUiHelpers";
import { formatSpeed, type SpeedUnit } from "@/lib/utils";
import { formatInvokeError } from "@/lib/diagnostics";

export { resolveConnectionEndpoint };

export function resolveActiveTransferDisplay(
  speed: number,
  completedLength: number,
  connections: number,
  speedUnit: SpeedUnit
): { primary: string; secondary: string } {
  if (speed > 0) {
    const activeConn = connections || 1;
    return {
      primary: formatSpeed(speed, speedUnit),
      secondary: `• ${activeConn} split connection${activeConn > 1 ? 's' : ''}`,
    };
  }
  if (completedLength > 0) {
    return {
      primary: 'Buffering / Flushing disk...',
      secondary:
        connections > 0
          ? `• ${connections} active socket${connections > 1 ? 's' : ''} • Waiting on I/O`
          : '• Waiting on disk/network I/O',
    };
  }
  return {
    primary: 'Connecting...',
    secondary: connections > 0 ? '• Negotiating stream...' : '',
  };
}

export function parseKbpsInputToBytes(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0') {
    return '0';
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error('Speed limit must be a non-negative integer in KB/s.');
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error('Speed limit must be a non-negative integer in KB/s.');
  }
  const bytes = num * 1024;
  if (!Number.isSafeInteger(bytes)) {
    throw new Error('Speed limit is too large.');
  }
  return String(bytes);
}

export function DownloadDetailsPanel() {
  const selectedDownloadId = useAppStore((state) => state.selectedDownloadId);
  if (!selectedDownloadId) return null;
  return <DownloadDetailsPanelContent key={selectedDownloadId} selectedDownloadId={selectedDownloadId} />;
}

function DownloadDetailsPanelContent({ selectedDownloadId }: { selectedDownloadId: string }) {
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
  const redownload = useAppStore((state) => state.redownload);
  const setDownloadSpeedLimit = useAppStore((state) => state.setDownloadSpeedLimit);
  const isPlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const downloadMetadata = useAppStore((state) => state.downloadMetadata);
  const download = useAppStore((state) =>
    [...state.active, ...state.completed, ...state.failed].find((d) => d.gid === selectedDownloadId)
  );

  const [activeTab, setActiveTab] = useState<'overview' | 'pieces' | 'network'>('overview');
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isRefreshAddressOpen, setIsRefreshAddressOpen] = useState(false);
  const [checksumOpt, setChecksumOpt] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [isRedownloading, setIsRedownloading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [speedLimitInput, setSpeedLimitInput] = useState(() => {
    const cached = downloadMetadata[selectedDownloadId]?.maxDownloadLimit;
    const kbps = parseAria2LimitToKbps(cached);
    return kbps !== null ? String(Math.round(kbps)) : "0";
  });
  const [lastCommittedSpeedLimit, setLastCommittedSpeedLimit] = useState(() => {
    const cached = downloadMetadata[selectedDownloadId]?.maxDownloadLimit;
    const kbps = parseAria2LimitToKbps(cached);
    return kbps !== null ? String(Math.round(kbps)) : "0";
  });
  const [speedLimitError, setSpeedLimitError] = useState<string | null>(null);
  const [isUpdatingSpeedLimit, setIsUpdatingSpeedLimit] = useState(false);

  const isRedownloadingRef = useRef(false);
  const isUpdatingSpeedLimitRef = useRef(false);
  const speedLimitDirtyRef = useRef(false);
  const copiedPathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showConnections = Boolean(
    download && (download.status === 'active' || download.status === 'waiting' || download.status === 'paused')
  );
  const currentTab = activeTab === 'network' && !showConnections ? 'overview' : activeTab;

  useEffect(() => {
    return () => {
      if (copiedPathTimerRef.current) clearTimeout(copiedPathTimerRef.current);
      if (copiedUrlTimerRef.current) clearTimeout(copiedUrlTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let isMounted = true;
    if (selectedDownloadId && showConnections) {
      aria2Client.getOption(selectedDownloadId).then(options => {
        if (!isMounted) return;
        setChecksumOpt(options.checksum || null);
        if (speedLimitDirtyRef.current) return;
        const fallbackLimit = useAppStore.getState().downloadMetadata[selectedDownloadId]?.maxDownloadLimit;
        const rawLimit = options['max-download-limit'] ?? fallbackLimit;
        const kbps = parseAria2LimitToKbps(rawLimit);
        const formatted = kbps !== null ? String(Math.round(kbps)) : "0";
        setSpeedLimitInput(formatted);
        setLastCommittedSpeedLimit(formatted);
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/is not found/i.test(msg)) {
          console.warn("Failed to get option", err);
        }
        if (isMounted) {
          setChecksumOpt(null);
          if (speedLimitDirtyRef.current) return;
          const fallbackLimit = useAppStore.getState().downloadMetadata[selectedDownloadId]?.maxDownloadLimit;
          const kbps = parseAria2LimitToKbps(fallbackLimit);
          const formatted = kbps !== null ? String(Math.round(kbps)) : "0";
          setSpeedLimitInput(formatted);
          setLastCommittedSpeedLimit(formatted);
        }
      });
    } else {
      Promise.resolve().then(() => {
        if (isMounted) setChecksumOpt(null);
      });
    }
    return () => { isMounted = false; };
  }, [selectedDownloadId, showConnections]);

  if (!download) {
    return null;
  }

  const rawFilePath = getDownloadFilePath(download);
  const filePath = rawFilePath || "Unknown File";
  const fileName = getDownloadFileName(download);
  const ext = fileName?.split('.').pop()?.toLowerCase();

  const handleDelete = async (shouldDeleteLocal: boolean) => {
    await deleteDownload(download.gid, shouldDeleteLocal);
    setSelectedDownload(null);
  };

  const handleRedownload = async () => {
    if (isRedownloadingRef.current) return;
    isRedownloadingRef.current = true;
    setActionError(null);
    setIsRedownloading(true);
    try {
      await redownload(download.gid);
    } catch (err) {
      setActionError(formatInvokeError(err, "Failed to restart download."));
    } finally {
      isRedownloadingRef.current = false;
      setIsRedownloading(false);
    }
  };

  const handleCopyPath = () => {
    if (!rawFilePath) return;
    void copyTextToClipboard(rawFilePath).then((ok) => {
      if (!ok) return;
      if (copiedPathTimerRef.current) clearTimeout(copiedPathTimerRef.current);
      setCopiedPath(true);
      copiedPathTimerRef.current = setTimeout(() => setCopiedPath(false), 2000);
    });
  };

  const metadata = downloadMetadata[download.gid];
  const sourceUrl = metadata?.sourceUrl;
  const rawUrl = download.files?.[0]?.uris?.[0]?.uri || "Unknown URL";
  const safeRawUrl = RANGE_PROXY_URI_RE.test(rawUrl) ? undefined : rawUrl;
  const displayUrl = sourceUrl || metadata?.downloadUrl || safeRawUrl || "Unknown URL";

  const handleCopyUrl = () => {
    if (!displayUrl) return;
    void copyTextToClipboard(displayUrl).then((ok) => {
      if (!ok) return;
      if (copiedUrlTimerRef.current) clearTimeout(copiedUrlTimerRef.current);
      setCopiedUrl(true);
      copiedUrlTimerRef.current = setTimeout(() => setCopiedUrl(false), 2000);
    });
  };

  const handleSpeedLimitCommit = async () => {
    if (isUpdatingSpeedLimitRef.current) return;
    const trimmed = speedLimitInput.trim();
    const normalizedInput = trimmed === "" ? "0" : trimmed;
    if (normalizedInput === lastCommittedSpeedLimit && !speedLimitError) {
      speedLimitDirtyRef.current = false;
      return;
    }
    setSpeedLimitError(null);
    let bytesPerSecond: string;
    try {
      bytesPerSecond = parseKbpsInputToBytes(normalizedInput);
    } catch (err) {
      setSpeedLimitError(err instanceof Error ? err.message : "Invalid speed limit.");
      return;
    }
    isUpdatingSpeedLimitRef.current = true;
    setIsUpdatingSpeedLimit(true);
    try {
      await setDownloadSpeedLimit(download.gid, bytesPerSecond);
      const kbps = parseAria2LimitToKbps(bytesPerSecond);
      const formatted = kbps !== null ? String(Math.round(kbps)) : "0";
      speedLimitDirtyRef.current = false;
      setSpeedLimitInput(formatted);
      setLastCommittedSpeedLimit(formatted);
    } catch (err) {
      setSpeedLimitError(formatInvokeError(err, "Failed to update speed limit."));
    } finally {
      isUpdatingSpeedLimitRef.current = false;
      setIsUpdatingSpeedLimit(false);
    }
  };

  const { totalLength, completedLength } = getDownloadByteMetrics(download);

  const statusText = getStatusText(download.status, {
    fileMissing: download.fileMissing,
    isPlayfulMode,
    variant: "panel",
  });

  const isMuxing = download.status === 'muxing';
  const canRefreshAddress =
    !isMuxing &&
    (download.status === 'paused' ||
      download.status === 'waiting' ||
      download.status === 'error' ||
      download.status === 'removed');
  const speed = parseInt(download.downloadSpeed, 10) || 0;
  const connectionsCount = parseInt(download.connections || "0", 10) || 0;
  const activeTransferDisplay = resolveActiveTransferDisplay(
    speed,
    completedLength,
    connectionsCount,
    speedUnit
  );
  const progress = isMuxing ? (download.muxProgress ?? 0) : (totalLength > 0 ? (completedLength / totalLength) * 100 : 0);
  const eta = download.status === "active" ? formatEta(totalLength - completedLength, speed) : null;

  const isChecksumError = download.status === 'error' && download.errorMessage?.toLowerCase().includes('checksum');
  let hashAlgo = "SHA-256";
  let hashDigest = "No hash specified";
  if (checksumOpt) {
    const parts = checksumOpt.split('=');
    hashAlgo = parts[0]?.toUpperCase() || 'HASH';
    hashDigest = parts.slice(1).join('=') || checksumOpt;
  }

  return (
    <section
      role="region"
      aria-label="Download Details Inspector"
      className="h-[340px] max-h-[50vh] min-h-[260px] shrink-0 border-t border-border bg-card/95 backdrop-blur-xl shadow-2xl flex flex-col z-30 animate-in slide-in-from-bottom duration-200 ease-out overflow-hidden"
    >
      {/* STREAMLINED COMPACT HEADER */}
      <div className="px-4 py-2 border-b border-border bg-card/60 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          {/* Clean File Icon */}
          <div className="w-7 h-7 rounded-lg bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-500 shrink-0">
            {getFileIcon(fileName, "w-4 h-4")}
          </div>

          {/* Filename */}
          <h3 className="text-sm font-bold text-foreground tracking-tight truncate max-w-xs sm:max-w-md lg:max-w-xl" title={fileName}>
            {fileName}
          </h3>

          {/* Clean Inline Status & Size Meta */}
          <div className="flex items-center gap-2 shrink-0 text-xs">
            <span className="flex items-center gap-1.5 font-medium">
              <span className={`w-1.5 h-1.5 rounded-full ${
                download.fileMissing ? 'bg-amber-500' :
                download.status === 'complete' ? 'bg-emerald-500' :
                download.status === 'active' || isMuxing ? 'bg-blue-500 animate-pulse' :
                download.status === 'error' ? 'bg-red-500' : 'bg-amber-500'
              }`} />
              <span className={
                download.fileMissing ? 'text-amber-500' :
                download.status === 'complete' ? 'text-emerald-500' :
                download.status === 'active' || isMuxing ? 'text-blue-400' :
                download.status === 'error' ? 'text-red-500' : 'text-amber-500'
              }>
                {statusText}
              </span>
            </span>

            <span className="text-muted-foreground text-[11px] font-mono hidden sm:inline">
              • {totalLength > 0 ? formatBytes(totalLength) : ''} {ext ? `• ${ext.toUpperCase()}` : ''}
            </span>

            {/* Only show integrity pill if a real hash is verified or failed */}
            {checksumOpt && (
              isChecksumError ? (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-500/10 text-red-500 border border-red-500/20 flex items-center gap-1">
                  <X className="w-2.5 h-2.5" /> Mismatch
                </span>
              ) : download.status === 'complete' ? (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 flex items-center gap-1">
                  <Check className="w-2.5 h-2.5" /> Verified
                </span>
              ) : null
            )}
          </div>
        </div>

        {/* Top Close & Action Buttons */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            title="Open Progress Window"
            aria-label="Open Progress Window"
            onClick={() => {
              if (!canOpenProgressWindow(download.gid)) {
                setActionError(
                  "Standalone progress window is only available for direct downloads; details are already open here."
                );
                return;
              }
              setActionError(null);
              void openProgressWindow(download.gid).catch((err) => {
                setActionError(formatInvokeError(err, "Failed to open progress window."));
              });
            }}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            title="Delete Download"
            aria-label="Delete Download"
            onClick={() => setIsDeleteDialogOpen(true)}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-red-500 hover:bg-red-500/10 transition-colors cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            title="Close (Esc)"
            aria-label="Close details panel"
            onClick={() => setSelectedDownload(null)}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* TAB CONTROLLER (Pill Segmented Style) & QUICK ACTIONS */}
      <div className="px-4 py-2 border-b border-border bg-background/60 flex items-center justify-between shrink-0">
        <div
          role="tablist"
          aria-label="Download details sections"
          className="flex items-center gap-1 p-0.5 rounded-lg bg-card border border-border text-xs"
        >
          <button
            type="button"
            role="tab"
            id="details-tab-overview"
            aria-selected={currentTab === 'overview'}
            aria-controls="details-panel-overview"
            onClick={() => setActiveTab('overview')}
            className={`px-3 py-1 rounded-md transition-colors cursor-pointer ${
              currentTab === 'overview'
                ? 'font-semibold text-blue-500 bg-blue-500/10'
                : 'font-medium text-muted-foreground hover:text-foreground'
            }`}
          >
            Overview & Specs
          </button>
          <button
            type="button"
            role="tab"
            id="details-tab-pieces"
            aria-selected={currentTab === 'pieces'}
            aria-controls="details-panel-pieces"
            onClick={() => setActiveTab('pieces')}
            className={`px-3 py-1 rounded-md transition-colors cursor-pointer ${
              currentTab === 'pieces'
                ? 'font-semibold text-blue-500 bg-blue-500/10'
                : 'font-medium text-muted-foreground hover:text-foreground'
            }`}
          >
            Chunk Map (Pieces)
          </button>
          {showConnections && (
            <button
              type="button"
              role="tab"
              id="details-tab-network"
              aria-selected={currentTab === 'network'}
              aria-controls="details-panel-network"
              onClick={() => setActiveTab('network')}
              className={`px-3 py-1 rounded-md transition-colors cursor-pointer ${
                currentTab === 'network'
                  ? 'font-semibold text-blue-500 bg-blue-500/10'
                  : 'font-medium text-muted-foreground hover:text-foreground'
              }`}
            >
              Sockets & Streams ({download.connections || "0"})
            </button>
          )}
        </div>

        {/* Quick Action Bar */}
        <div className="flex items-center gap-1.5">
          {canRefreshAddress && (
            <button
              type="button"
              onClick={() => setIsRefreshAddressOpen(true)}
              className="px-2.5 py-1 rounded-md text-xs font-medium bg-card hover:bg-muted border border-border text-primary flex items-center gap-1 transition-colors cursor-pointer"
              title="Refresh Download Address"
            >
              <Link2 className="w-3.5 h-3.5" />
              Refresh Address
            </button>
          )}
          {download.status === 'complete' && (
            download.fileMissing ? (
              <button
                type="button"
                disabled={isRedownloading}
                onClick={() => void handleRedownload()}
                className="px-2.5 py-1 rounded-md text-xs font-medium bg-amber-600 hover:bg-amber-500 disabled:opacity-50 disabled:cursor-not-allowed text-white flex items-center gap-1 shadow-xs transition-colors cursor-pointer"
                title="Redownload missing file"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRedownloading ? 'animate-spin' : ''}`} />
                {isRedownloading ? 'Starting...' : 'Redownload'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void openDownloadFile(rawFilePath)}
                className="px-2.5 py-1 rounded-md text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-1 shadow-xs transition-colors cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                Play File
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => void revealDownloadInFolder(rawFilePath, download.dir)}
            className="px-2.5 py-1 rounded-md text-xs font-medium bg-card hover:bg-muted border border-border text-foreground flex items-center gap-1 transition-colors cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5 text-muted-foreground" />
            Show in Folder
          </button>
        </div>
      </div>

      {/* TAB CONTENT SCROLL AREA */}
      <div
        role="tabpanel"
        id={`details-panel-${currentTab}`}
        aria-labelledby={`details-tab-${currentTab}`}
        className="p-4 overflow-y-auto space-y-3.5 flex-1 text-xs min-h-0"
      >
        {actionError && (
          <p role="alert" className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5">
            {actionError}
          </p>
        )}
        {currentTab === 'overview' && (
          <OverviewTab
            download={download}
            activeTransferDisplay={activeTransferDisplay}
            progress={progress}
            completedLength={completedLength}
            totalLength={totalLength}
            eta={eta}
            isMuxing={isMuxing}
            ext={ext}
            filePath={filePath}
            displayUrl={displayUrl}
            copiedPath={copiedPath}
            copiedUrl={copiedUrl}
            onCopyPath={handleCopyPath}
            onCopyUrl={handleCopyUrl}
            onRefreshAddress={canRefreshAddress ? () => setIsRefreshAddressOpen(true) : undefined}
            checksumOpt={checksumOpt}
            isChecksumError={Boolean(isChecksumError)}
            hashAlgo={hashAlgo}
            hashDigest={hashDigest}
            canEditSpeedLimit={showConnections}
            speedLimitInput={speedLimitInput}
            onSpeedLimitChange={(val) => {
              speedLimitDirtyRef.current = true;
              setSpeedLimitInput(val);
              if (speedLimitError) setSpeedLimitError(null);
            }}
            onSpeedLimitCommit={() => void handleSpeedLimitCommit()}
            speedLimitError={speedLimitError}
            isUpdatingSpeedLimit={isUpdatingSpeedLimit}
          />
        )}

        {currentTab === 'pieces' && <PiecesTab download={download} />}

        {currentTab === 'network' && (
          <NetworkTab
            download={download}
            speed={speed}
            speedUnit={speedUnit}
            metadata={metadata}
          />
        )}
      </div>

      {/* FOOTER STATUS STRIP */}
      <div className="px-4 py-2 border-t border-border bg-background flex items-center justify-between text-[11px] text-muted-foreground shrink-0">
        <div className="flex items-center gap-1.5">
          <span className={`w-2 h-2 rounded-full ${
            download.fileMissing ? 'bg-amber-500' :
            download.status === 'complete' ? 'bg-emerald-500' :
            download.status === 'active' || isMuxing ? 'bg-blue-500 animate-pulse' :
            download.status === 'error' || download.status === 'removed' ? 'bg-red-500' :
            'bg-amber-500'
          }`} />
          <span>
            Added at {formatAddedAt(download.addedAt)}
            {download.status === 'complete' && !download.fileMissing && ' • Completed'}
            {download.fileMissing && ' • Missing'}
          </span>
        </div>
        <div className="font-mono text-[10px] opacity-80">
          GID: {download.gid}
        </div>
      </div>

      <DeleteDownloadDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        onConfirm={handleDelete}
        checkboxId="delete-local-panel"
      />

      <RefreshAddressDialog
        open={isRefreshAddressOpen}
        onOpenChange={setIsRefreshAddressOpen}
        download={download}
      />
    </section>
  );
}
