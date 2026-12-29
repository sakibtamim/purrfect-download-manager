"use client";

import {
  Pause,
  Play,
  X,
  Copy,
  Check,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  ExternalLink,
  RefreshCw,
} from "lucide-react";
import type { Aria2Download } from "@/lib/aria2Client";
import { formatBytes, openDownloadFile, revealDownloadInFolder } from "@/lib/downloadUiHelpers";
import { formatSpeed, type SpeedUnit } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { resolveEmptyServerStatusLabel, type ProgressServerRow } from "./progressHelpers";

export interface DownloadStatusTabProps {
  download: Aria2Download | null;
  fileName: string;
  filePath: string | undefined;
  displayUrl: string;
  copiedUrl: boolean;
  onCopyUrl: () => void;
  statusLabel: string;
  totalLength: number;
  completedLength: number;
  progress: number;
  speed: number;
  speedUnit: SpeedUnit;
  eta: string | null;
  resumeCap: "yes" | "no" | "unknown";
  showDetails: boolean;
  onToggleDetails: () => void;
  segmentBuckets: number[];
  serverRows: ProgressServerRow[];
  upstreamLabel: string;
  isTerminal: boolean;
  onTogglePause: () => void;
  onCancel: () => void;
  onRetry: () => void;
  isRetrying?: boolean;
  onCloseWindow: () => void;
}

export function DownloadStatusTab({
  download,
  fileName,
  filePath,
  displayUrl,
  copiedUrl,
  onCopyUrl,
  statusLabel,
  totalLength,
  completedLength,
  progress,
  speed,
  speedUnit,
  eta,
  resumeCap,
  showDetails,
  onToggleDetails,
  segmentBuckets,
  serverRows,
  upstreamLabel,
  isTerminal,
  onTogglePause,
  onCancel,
  onRetry,
  isRetrying = false,
  onCloseWindow,
}: DownloadStatusTabProps) {
  const resumeLabel = resumeCap === "yes" ? "Yes" : resumeCap === "no" ? "No" : "Unknown";

  return (
    <div className="space-y-2.5 text-xs">
      <div className="grid grid-cols-[120px_1fr] gap-y-1 gap-x-2 items-center">
        <span className="text-muted-foreground">File:</span>
        <span className="font-medium text-foreground truncate" title={fileName}>
          {fileName}
        </span>

        <span className="text-muted-foreground">URL:</span>
        <div className="flex items-center gap-1 min-w-0">
          <span className="font-mono text-[11px] text-foreground/85 truncate flex-1" title={displayUrl}>
            {displayUrl}
          </span>
          {displayUrl !== "Unknown URL" && (
            <button
              type="button"
              onClick={onCopyUrl}
              aria-label="Copy URL"
              className="p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
            >
              {copiedUrl ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
            </button>
          )}
        </div>

        <span className="text-muted-foreground">Status:</span>
        <div className="min-w-0">
          <span
            className={`font-medium ${
              download?.status === "complete"
                ? "text-emerald-600 dark:text-emerald-400"
                : download?.status === "error" || download?.status === "removed"
                  ? "text-destructive"
                  : download?.status === "paused"
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-primary"
            }`}
          >
            {statusLabel}
          </span>
          {download?.status === "error" && download.errorMessage && (
            <p
              className="text-[11px] text-destructive/90 leading-snug truncate mt-0.5"
              title={download.errorMessage}
            >
              {download.errorMessage}
            </p>
          )}
        </div>

        <span className="text-muted-foreground">File size:</span>
        <span className="font-mono">{totalLength > 0 ? formatBytes(totalLength) : "Unknown"}</span>

        <span className="text-muted-foreground">Downloaded:</span>
        <span className="font-mono">
          {formatBytes(completedLength)} ({progress.toFixed(1)}%)
        </span>

        <span className="text-muted-foreground">Transfer rate:</span>
        <span className="font-mono">{speed > 0 ? formatSpeed(speed, speedUnit) : "--"}</span>

        <span className="text-muted-foreground">Time left:</span>
        <span className="font-mono">{eta || "--"}</span>

        <span className="text-muted-foreground">Resume capability:</span>
        <span
          className={`font-medium ${
            resumeCap === "yes"
              ? "text-emerald-600 dark:text-emerald-400"
              : resumeCap === "no"
                ? "text-amber-600 dark:text-amber-400"
                : "text-muted-foreground"
          }`}
        >
          {resumeLabel}
        </span>
      </div>

      <Progress value={progress} className="h-2.5 bg-muted rounded-sm" />

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onToggleDetails}
          className="h-7 px-2.5 text-xs gap-1"
        >
          {showDetails ? (
            <>
              <ChevronUp className="w-3.5 h-3.5" />
              Hide details
            </>
          ) : (
            <>
              <ChevronDown className="w-3.5 h-3.5" />
              Show details
            </>
          )}
        </Button>

        <div className="flex items-center gap-1.5">
          {download?.status === "complete" ? (
            <>
              <Button
                type="button"
                size="sm"
                disabled={!filePath}
                onClick={() => filePath && void openDownloadFile(filePath)}
                className="h-7 px-2.5 text-xs gap-1"
              >
                <ExternalLink className="w-3 h-3" />
                Open
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void revealDownloadInFolder(filePath, download.dir)}
                className="h-7 px-2.5 text-xs gap-1"
              >
                <FolderOpen className="w-3 h-3" />
                Open Folder
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onCloseWindow}
                className="h-7 px-2.5 text-xs"
              >
                Close
              </Button>
            </>
          ) : (
            <>
              {!isTerminal && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onTogglePause}
                  className="h-7 px-2.5 text-xs gap-1"
                >
                  {download?.status === "paused" || download?.status === "waiting" ? (
                    <>
                      <Play className="w-3 h-3" />
                      Resume
                    </>
                  ) : (
                    <>
                      <Pause className="w-3 h-3" />
                      Pause
                    </>
                  )}
                </Button>
              )}
              {download?.status === "error" && (
                <Button
                  type="button"
                  size="sm"
                  disabled={isRetrying}
                  onClick={onRetry}
                  className="h-7 px-2.5 text-xs gap-1"
                >
                  <RefreshCw className={`w-3 h-3 ${isRetrying ? "animate-spin" : ""}`} />
                  {isRetrying ? "Retrying..." : "Retry"}
                </Button>
              )}
              <Button
                type="button"
                variant={isTerminal ? "outline" : "destructive"}
                size="sm"
                onClick={isTerminal ? onCloseWindow : onCancel}
                className="h-7 px-2.5 text-xs gap-1"
              >
                <X className="w-3 h-3" />
                {isTerminal ? "Close" : "Cancel"}
              </Button>
            </>
          )}
        </div>
      </div>

      {showDetails && (
        <div className="space-y-2 pt-2 border-t border-border/60">
          <div className="space-y-1 shrink-0">
            <p className="text-[11px] font-medium text-muted-foreground">
              Start positions and download progress by connections
            </p>
            {segmentBuckets.length > 0 ? (
              <div
                aria-label="Segment progress bar"
                className="flex h-4 w-full overflow-hidden rounded-xs border border-border bg-muted/60 divide-x divide-background/60"
              >
                {segmentBuckets.map((ratio, idx) => (
                  <div key={idx} className="flex-1 h-full relative bg-muted/40">
                    {ratio > 0 && (
                      <div
                        className="h-full bg-primary transition-[width] duration-300"
                        style={{ width: `${Math.round(ratio * 100)}%` }}
                      />
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="h-4 w-full rounded-xs border border-dashed border-border bg-muted/30 flex items-center justify-center text-[10px] text-muted-foreground">
                Continuous sequential stream
              </div>
            )}
          </div>

          <div className="rounded-md border border-border bg-card overflow-hidden">
            <div className="h-[140px] min-h-[140px] max-h-[140px] overflow-y-auto">
              <table className="w-full table-fixed border-collapse text-left text-[11px]">
                <thead className="bg-muted/95 text-muted-foreground sticky top-0 z-10">
                  <tr className="h-7 border-b border-border">
                    <th className="px-2 w-8 font-medium leading-none">N.</th>
                    <th className="px-2 font-medium leading-none">Server / URI</th>
                    <th className="px-2 w-24 font-medium leading-none">Speed</th>
                    <th className="px-2 w-24 font-medium leading-none">Status</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {serverRows.length > 0 ? (
                    serverRows.map((row) => (
                      <tr key={`${row.index}-${row.uri}`} className="h-7 border-b border-border/50 last:border-b-0">
                        <td className="px-2 text-muted-foreground leading-none">{row.index}</td>
                        <td className="px-2 truncate leading-none" title={row.uri}>
                          {row.uri}
                        </td>
                        <td className="px-2 leading-none">
                          {row.speedBytesPerSec > 0 ? formatSpeed(row.speedBytesPerSec, speedUnit) : "--"}
                        </td>
                        <td className="px-2 font-sans leading-none truncate">
                          {row.status === "receiving" ? "Receiving data" : "Connected"}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr className="h-7 border-b border-border/50 text-muted-foreground">
                      <td className="px-2 leading-none">1</td>
                      <td className="px-2 truncate leading-none" title={upstreamLabel}>
                        {upstreamLabel}
                      </td>
                      <td className="px-2 leading-none">0 bps</td>
                      <td className="px-2 font-sans leading-none truncate">
                        {resolveEmptyServerStatusLabel(download?.status)}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
