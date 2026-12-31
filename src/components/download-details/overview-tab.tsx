"use client";

import { Check, Copy, ExternalLink, FolderOpen, Link2 } from "lucide-react";
import type { Aria2Download } from "@/lib/aria2Client";
import { formatBytes } from "@/lib/downloadUiHelpers";
import { isSafeHttpUrl } from "@/lib/utils";

export interface OverviewTabProps {
  download: Aria2Download;
  activeTransferDisplay: { primary: string; secondary: string };
  progress: number;
  completedLength: number;
  totalLength: number;
  eta: string | null;
  isMuxing: boolean;
  ext?: string;
  filePath: string;
  displayUrl: string;
  copiedPath: boolean;
  copiedUrl: boolean;
  onCopyPath: () => void;
  onCopyUrl: () => void;
  onRefreshAddress?: () => void;
  checksumOpt: string | null;
  isChecksumError: boolean;
  hashAlgo: string;
  hashDigest: string;
  canEditSpeedLimit?: boolean;
  speedLimitInput?: string;
  onSpeedLimitChange?: (value: string) => void;
  onSpeedLimitCommit?: () => void;
  speedLimitError?: string | null;
  isUpdatingSpeedLimit?: boolean;
}

export function OverviewTab({
  download,
  activeTransferDisplay,
  progress,
  completedLength,
  totalLength,
  eta,
  isMuxing,
  ext,
  filePath,
  displayUrl,
  copiedPath,
  copiedUrl,
  onCopyPath,
  onCopyUrl,
  onRefreshAddress,
  checksumOpt,
  isChecksumError,
  hashAlgo,
  hashDigest,
  canEditSpeedLimit = false,
  speedLimitInput = "",
  onSpeedLimitChange,
  onSpeedLimitCommit,
  speedLimitError = null,
  isUpdatingSpeedLimit = false,
}: OverviewTabProps) {
  const canOpenUrl = isSafeHttpUrl(displayUrl);

  return (
    <div className="space-y-3">
      {/* Realtime Progress & Bandwidth Card */}
      <div className="p-3.5 rounded-xl bg-gradient-to-br from-blue-500/10 via-background to-background border border-blue-500/20 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <span className="font-mono font-bold text-sm text-foreground">
              {download.status === "active"
                ? activeTransferDisplay.primary
                : download.status === "muxing"
                ? "Merging..."
                : download.status === "complete"
                ? "Finished"
                : download.status === "paused"
                ? "Paused"
                : "Stopped"}
            </span>
            <span className="text-[10px] text-muted-foreground font-mono">
              {download.status === "active"
                ? activeTransferDisplay.secondary
                : download.status === "muxing"
                ? "• Merging audio & video"
                : download.status === "complete"
                ? "• Status: Done"
                : ""}
            </span>
          </div>
          <div className="flex items-center gap-1 font-mono">
            <span className="text-sm font-extrabold text-blue-500">{progress.toFixed(1)}%</span>
          </div>
        </div>

        {/* Sleek Linear Progress Bar with Gradient */}
        <div className="h-2 w-full bg-card rounded-full overflow-hidden border border-border">
          <div
            className="h-full bg-gradient-to-r from-blue-500 via-indigo-500 to-emerald-400 rounded-full transition-all duration-500"
            style={{ width: `${progress}%` }}
          />
        </div>

        <div className="grid grid-cols-3 gap-2 pt-1 text-[11px]">
          <div>
            <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Downloaded</span>
            <span className="font-mono font-bold text-foreground">
              {formatBytes(completedLength)} / {formatBytes(totalLength)}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Elapsed / ETA</span>
            <span className="font-mono font-medium text-foreground">
              {download.status === "complete"
                ? "Completed"
                : isMuxing
                ? "Finalizing..."
                : eta
                ? `${eta} remaining`
                : "--"}
            </span>
          </div>
          <div>
            <span className="text-muted-foreground block text-[10px] uppercase font-semibold">Engine</span>
            <span className="font-mono font-medium text-emerald-500">
              {parseInt(download.connections || "0", 10) > 1 ? "Aria2 Multi-Chunk" : "Aria2 Direct Stream"}
            </span>
          </div>
        </div>

        {canEditSpeedLimit && (
          <div className="pt-2 border-t border-border/60 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <label htmlFor={`task-speed-limit-${download.gid}`} className="text-muted-foreground font-medium">
              Speed Limit (KB/s)
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id={`task-speed-limit-${download.gid}`}
                type="text"
                inputMode="numeric"
                value={speedLimitInput}
                disabled={isUpdatingSpeedLimit}
                placeholder="0 = unlimited"
                aria-label="Per-download speed limit in KB/s"
                onChange={(e) => onSpeedLimitChange?.(e.target.value)}
                onBlur={() => onSpeedLimitCommit?.()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onSpeedLimitCommit?.();
                  }
                }}
                className="w-28 h-6 px-2 rounded-md border border-border bg-card font-mono text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-50"
              />
              <span className="text-[10px] text-muted-foreground">KB/s</span>
            </div>
            {speedLimitError && (
              <p role="alert" className="w-full text-[10px] text-destructive">
                {speedLimitError}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Storage & Origin Stacked (One per row) */}
      <div className="space-y-3">
        {/* Storage & Destination Card */}
        <div className="p-3 rounded-xl bg-background border border-border space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              Storage Location
            </span>
            <span
              className={`text-[10px] font-mono ${
                download.fileMissing ? "text-amber-500 font-semibold" : "text-emerald-500"
              }`}
            >
              {download.fileMissing ? "File Missing on Disk" : ext ? `${ext.toUpperCase()} File` : "Local Storage"}
            </span>
          </div>
          <div
            className={`flex items-center gap-2 p-2 rounded-lg bg-card border font-mono text-[11px] select-all ${
              download.fileMissing ? "border-amber-500/30 text-amber-500/90" : "border-border text-foreground"
            }`}
          >
            <FolderOpen className="w-4 h-4 text-amber-500 shrink-0" />
            <span className="truncate flex-1" title={filePath}>
              {filePath}
            </span>
            <button
              type="button"
              title="Copy Path"
              aria-label="Copy file path"
              disabled={!filePath || filePath === "Unknown File"}
              onClick={onCopyPath}
              className="text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed p-1 transition-colors cursor-pointer"
            >
              {copiedPath ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* Source & Checksum Integrity Card */}
        <div className="p-3 rounded-xl bg-background border border-border space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              Origin & Integrity Check
            </span>
            <div className="flex items-center gap-2">
              {onRefreshAddress && (
                <button
                  type="button"
                  onClick={onRefreshAddress}
                  title="Refresh Download Address"
                  aria-label="Refresh download address"
                  className="text-[10px] text-primary hover:underline flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <Link2 className="w-2.5 h-2.5" />
                  <span>Refresh Address</span>
                </button>
              )}
              <button
                type="button"
                onClick={onCopyUrl}
                title="Copy URL"
                aria-label="Copy download URL"
                className="text-[10px] text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors cursor-pointer"
              >
                {copiedUrl ? <Check className="w-2.5 h-2.5 text-emerald-500" /> : <Copy className="w-2.5 h-2.5" />}
                <span>{copiedUrl ? "Copied" : "Copy"}</span>
              </button>
              {canOpenUrl ? (
                <a
                  href={displayUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[10px] text-primary hover:underline flex items-center gap-0.5"
                  title="Open in Browser"
                >
                  Open <ExternalLink className="w-2.5 h-2.5" />
                </a>
              ) : (
                <span
                  className="text-[10px] text-muted-foreground/60 flex items-center gap-0.5 cursor-not-allowed"
                  title="Unavailable or unsupported URL scheme"
                >
                  Open <ExternalLink className="w-2.5 h-2.5" />
                </span>
              )}
            </div>
          </div>

          {/* URL row */}
          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-muted-foreground w-20 shrink-0 whitespace-nowrap font-medium">URL:</span>
            <span className="text-blue-500 truncate flex-1 font-mono text-[11px] select-text" title={displayUrl}>
              {displayUrl}
            </span>
          </div>

          {/* Hash row */}
          <div className="flex items-center gap-2 text-[11px] pt-1 border-t border-border/60">
            <span className="text-muted-foreground w-20 shrink-0 whitespace-nowrap font-medium">{hashAlgo}:</span>
            <span className="font-mono text-foreground truncate flex-1 opacity-80 text-[10px]" title={hashDigest}>
              {hashDigest}
            </span>
            {checksumOpt ? (
              isChecksumError ? (
                <span className="px-1.5 py-0.5 rounded text-[9px] bg-red-500/10 text-red-500 font-bold border border-red-500/20">
                  MISMATCH
                </span>
              ) : download.status === "complete" ? (
                <span className="px-1.5 py-0.5 rounded text-[9px] bg-emerald-500/10 text-emerald-500 font-bold border border-emerald-500/20">
                  MATCH
                </span>
              ) : (
                <span className="px-1.5 py-0.5 rounded text-[9px] bg-blue-500/10 text-blue-400 font-bold border border-blue-500/20">
                  CHECKING
                </span>
              )
            ) : (
              <span className="px-1.5 py-0.5 rounded text-[9px] bg-muted text-muted-foreground font-mono">
                OPTIONAL
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
