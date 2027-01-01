"use client";

import { useState, useCallback, useRef } from "react";
import { useAppStore } from "@/store";
import { Aria2Download } from "@/lib/aria2Client";
import { DownloadContextMenu } from "@/components/download-context-menu";
import { DeleteDownloadDialog } from "@/components/delete-download-dialog";
import { RefreshAddressDialog } from "@/components/refresh-address-dialog";
import { Card, CardContent } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Play, Pause, X, FolderOpen, RefreshCw, Trash2, AlertCircle, ArrowUp, ArrowDown, Gauge } from "lucide-react";
import { parseAria2LimitToKbps } from "@/components/progress/progressHelpers";
import { cn, formatSpeed } from "@/lib/utils";
import { formatInvokeError } from "@/lib/diagnostics";
import { canOpenProgressWindow, openProgressWindow } from "@/lib/platform";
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

export function DownloadCard({ download }: { download: Aria2Download }) {
  const isPlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const isSelected = useAppStore((state) => state.selectedDownloadId === download.gid);
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const pauseDownload = useAppStore((state) => state.pauseDownload);
  const resumeDownload = useAppStore((state) => state.resumeDownload);
  const cancelDownload = useAppStore((state) => state.cancelDownload);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
  const redownload = useAppStore((state) => state.redownload);
  const moveDownloadPosition = useAppStore((state) => state.moveDownloadPosition);
  const maxDownloadLimit = useAppStore(
    (state) => state.downloadMetadata[download.gid]?.maxDownloadLimit
  );

  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isRefreshAddressOpen, setIsRefreshAddressOpen] = useState(false);
  const [isRedownloading, setIsRedownloading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const isRedownloadingRef = useRef(false);
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const isMuxing = download.status === "muxing";

  const handleCloseContextMenu = useCallback(() => {
    setContextMenuPos(null);
  }, []);

  const handleOpenProgressWindow = useCallback(
    (gid: string) => {
      if (!canOpenProgressWindow(gid)) {
        setSelectedDownload(gid);
        setActionError(
          "Standalone progress window is only available for direct downloads; showing details here."
        );
        return;
      }
      setActionError(null);
      void openProgressWindow(gid).catch((err) => {
        setActionError(formatInvokeError(err, "Failed to open progress window."));
      });
    },
    [setSelectedDownload]
  );

  const handleRedownload = useCallback(async () => {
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
  }, [download.gid, redownload]);

  const handleDelete = async (shouldDelete: boolean) => {
    await deleteDownload(download.gid, shouldDelete);
    if (isSelected) {
      setSelectedDownload(null);
    }
  };

  const { totalLength, completedLength } = getDownloadByteMetrics(download);
  const limitKbps = parseAria2LimitToKbps(maxDownloadLimit);
  const canReorder = download.status === "waiting" || download.status === "paused";
  const progress = isMuxing
    ? (download.muxProgress ?? 0)
    : (totalLength > 0 ? (completedLength / totalLength) * 100 : 0);

  const speed = parseInt(download.downloadSpeed, 10) || 0;

  const statusText = getStatusText(download.status, {
    fileMissing: download.fileMissing,
    isPlayfulMode,
    variant: "card",
    muxProgress: download.muxProgress,
  });

  const etaLabel = download.status === "active"
    ? formatEta(totalLength - completedLength, speed, "left")
    : null;

  const getStatusColor = () => {
    if (download.fileMissing) {
      return "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20";
    }
    switch (download.status) {
      case "muxing":
      case "active": return "bg-primary/10 text-primary border-primary/20";
      case "paused": return "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20";
      case "complete": return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20";
      case "error": 
      case "removed": return "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20";
      default: return "bg-muted text-muted-foreground border-border";
    }
  };

  const getLeftBorderColor = () => {
    if (download.fileMissing) {
      return "border-l-amber-500";
    }
    switch (download.status) {
      case "muxing":
      case "active": return "border-l-primary";
      case "paused": return "border-l-amber-500";
      case "complete": return "border-l-emerald-500";
      case "error":
      case "removed": return "border-l-red-500";
      default: return "border-l-muted-foreground";
    }
  };

  // Derive filename from path
  const filePath = getDownloadFilePath(download);
  const fileName = getDownloadFileName(download);

  return (
    <Card
      role="group"
      aria-label={`Download ${fileName}`}
      data-selected={isSelected || undefined}
      onClick={() => setSelectedDownload(isSelected ? null : download.gid)}
      onDoubleClick={() => handleOpenProgressWindow(download.gid)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setContextMenuPos({ x: e.clientX, y: e.clientY });
      }}
      className={`bg-card border hover:border-primary/50 transition-all duration-200 overflow-hidden group border-l-[3px] ${getLeftBorderColor()} cursor-pointer ${isSelected ? 'border-primary ring-1 ring-primary' : 'border-border'}`}
    >
      <CardContent className="p-3">
        <div className="flex flex-col gap-2.5">
          <div className="flex justify-between items-start gap-3">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSelectedDownload(isSelected ? null : download.gid);
              }}
              aria-pressed={isSelected}
              className="flex items-start gap-2.5 overflow-hidden text-left min-w-0 flex-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded-sm"
            >
              <div className="p-1.5 bg-muted rounded-md mt-0.5 shrink-0">
                {getFileIcon(fileName, "h-4 w-4")}
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-foreground truncate" title={fileName}>
                  {fileName}
                </h3>
                <div className="flex items-center gap-2 mt-0.5">
                  <Badge variant="outline" className={`text-[10px] px-1.5 py-0 ${getStatusColor()} ${isPlayfulMode && download.status === "paused" ? "animate-breathe" : ""}`}>
                    {statusText}
                  </Badge>
                  {limitKbps !== null && (
                    <Badge
                      variant="outline"
                      className="text-[9px] px-1 py-0 gap-0.5 text-amber-600 dark:text-amber-400 border-amber-500/30 font-mono"
                      title={`Speed limit: ${Math.round(limitKbps)} KB/s`}
                    >
                      <Gauge className="h-2.5 w-2.5 shrink-0" />
                      {Math.round(limitKbps)}K/s
                    </Badge>
                  )}
                  <span className="text-[11px] text-muted-foreground">
                    {formatBytes(completedLength)} / {formatBytes(totalLength)}
                  </span>
                  {download.addedAt && (
                    <>
                      <span className="text-xs text-muted-foreground/40">•</span>
                      <span className="text-[11px] text-muted-foreground" title={new Date(download.addedAt).toLocaleString()}>
                        {formatAddedAt(download.addedAt, { dateOnly: true })}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </button>

            <div
              className="flex items-center gap-0.5 shrink-0 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 focus-within:opacity-100 transition-opacity duration-200"
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {canReorder && (
                <>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="h-7 w-7 text-muted-foreground hover:text-primary hover:bg-primary/10"
                    title="Move Up"
                    aria-label="Move download up in queue"
                    onClick={(e) => {
                      e.stopPropagation();
                      void moveDownloadPosition(download.gid, -1, "POS_CUR").catch((err) =>
                        setActionError(formatInvokeError(err, "Failed to reorder download."))
                      );
                    }}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="h-7 w-7 text-muted-foreground hover:text-primary hover:bg-primary/10"
                    title="Move Down"
                    aria-label="Move download down in queue"
                    onClick={(e) => {
                      e.stopPropagation();
                      void moveDownloadPosition(download.gid, 1, "POS_CUR").catch((err) =>
                        setActionError(formatInvokeError(err, "Failed to reorder download."))
                      );
                    }}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </Button>
                </>
              )}
              {download.status === "active" && (
                <Button disabled={isMuxing} variant="ghost" size="icon-xs" className="h-7 w-7 text-muted-foreground hover:text-amber-500 dark:hover:text-amber-400 hover:bg-amber-500/10" title="Pause" aria-label="Pause download" onClick={(e) => { e.stopPropagation(); if (isMuxing) return; void pauseDownload(download.gid).catch((err) => setActionError(formatInvokeError(err, "Failed to pause download."))); }}>
                  <Pause className="h-3.5 w-3.5" />
                </Button>
              )}
              {download.status === "paused" && (
                <Button disabled={isMuxing} variant="ghost" size="icon-xs" className="h-7 w-7 text-muted-foreground hover:text-emerald-500 dark:hover:text-emerald-400 hover:bg-emerald-500/10" title="Resume" aria-label="Resume download" onClick={(e) => { e.stopPropagation(); if (isMuxing) return; void resumeDownload(download.gid).catch((err) => setActionError(formatInvokeError(err, "Failed to resume download."))); }}>
                  <Play className="h-3.5 w-3.5" />
                </Button>
              )}
              {(download.status === "active" || download.status === "paused" || download.status === "waiting") && (
                <Button variant="ghost" size="icon-xs" className="h-7 w-7 text-muted-foreground hover:text-red-500 dark:hover:text-red-400 hover:bg-red-500/10" title="Cancel" aria-label="Cancel download" onClick={(e) => { e.stopPropagation(); void cancelDownload(download.gid).catch((err) => setActionError(formatInvokeError(err, "Failed to cancel download."))); }}>
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
              {download.status === "complete" && (
                download.fileMissing ? (
                  <Button 
                    disabled={isRedownloading}
                    variant="ghost" 
                    size="icon-xs" 
                    className="h-7 w-7 text-amber-500 hover:text-amber-400 hover:bg-amber-500/10" 
                    title="Redownload missing file" 
                    aria-label="Redownload missing file"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleRedownload();
                    }}
                  >
                    <RefreshCw className={cn("h-3.5 w-3.5", isRedownloading && "animate-spin")} />
                  </Button>
                ) : (
                  <Button 
                    variant="ghost" 
                    size="icon-xs" 
                    className="h-7 w-7 text-muted-foreground hover:text-primary hover:bg-primary/10" 
                    title="Show in Folder" 
                    aria-label="Show download in folder"
                    onClick={(e) => {
                      e.stopPropagation();
                      void revealDownloadInFolder(filePath, download.dir).catch((err) =>
                        setActionError(formatInvokeError(err, "Failed to show download in folder."))
                      );
                    }}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </Button>
                )
              )}
              {(download.status === "error" || download.status === "removed") && (
                <Button 
                  disabled={isRedownloading}
                  variant="ghost" 
                  size="icon-xs" 
                  className="h-7 w-7 text-muted-foreground hover:text-emerald-500 dark:hover:text-emerald-400 hover:bg-emerald-500/10" 
                  title="Retry Download"
                  aria-label="Retry download"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleRedownload();
                  }}
                >
                  <RefreshCw className={cn("h-3.5 w-3.5", isRedownloading && "animate-spin")} />
                </Button>
              )}
              <Button 
                variant="ghost" 
                size="icon-xs" 
                className="h-7 w-7 text-muted-foreground hover:text-red-500 dark:hover:text-red-400 hover:bg-red-500/10" 
                title="Remove"
                aria-label="Remove download"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsDeleteDialogOpen(true);
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          {actionError && (
            <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{actionError}</span>
            </p>
          )}

          {(download.status === "active" || download.status === "paused" || download.status === "waiting" || download.status === "muxing") && (
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs text-muted-foreground">
                <div className="flex items-center gap-2">
                  <span>{download.status === "active" ? formatSpeed(speed, speedUnit) : download.status === "muxing" ? `Merging ${download.muxProgress ?? 0}%` : '--'}</span>
                  {download.status === "active" && speed > 0 && etaLabel && (
                    <span className="text-muted-foreground/60">
                      • {etaLabel}
                    </span>
                  )}
                </div>
                <span>{progress.toFixed(1)}%</span>
              </div>
              <Progress value={progress} className="h-1.5 bg-muted" />
            </div>
          )}
        </div>
      </CardContent>

      <DeleteDownloadDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        onConfirm={handleDelete}
        checkboxId={`delete-local-${download.gid}`}
      />

      <RefreshAddressDialog
        open={isRefreshAddressOpen}
        onOpenChange={setIsRefreshAddressOpen}
        download={download}
      />

      <DownloadContextMenu
        download={download}
        position={contextMenuPos}
        onClose={handleCloseContextMenu}
        isRedownloading={isRedownloading}
        onPause={(gid) => {
          if (!isMuxing) {
            void pauseDownload(gid).catch((err) =>
              setActionError(formatInvokeError(err, "Failed to pause download."))
            );
          }
        }}
        onResume={(gid) => {
          if (!isMuxing) {
            void resumeDownload(gid).catch((err) =>
              setActionError(formatInvokeError(err, "Failed to resume download."))
            );
          }
        }}
        onOpenFile={(path) => {
          void openDownloadFile(path).catch((err) =>
            setActionError(formatInvokeError(err, "Failed to open download file."))
          );
        }}
        onOpenFolder={(path) => {
          void revealDownloadInFolder(path, download.dir).catch((err) =>
            setActionError(formatInvokeError(err, "Failed to show download in folder."))
          );
        }}
        onRedownload={() => void handleRedownload()}
        onRefreshAddress={() => setIsRefreshAddressOpen(true)}
        onViewDetails={(gid) => setSelectedDownload(gid)}
        onOpenProgressWindow={handleOpenProgressWindow}
        onCopyPath={(path) => void copyTextToClipboard(path)}
        onMovePosition={(gid, pos, how) => {
          void moveDownloadPosition(gid, pos, how).catch((err) =>
            setActionError(formatInvokeError(err, "Failed to reorder download."))
          );
        }}
        onDelete={() => setIsDeleteDialogOpen(true)}
      />
    </Card>
  );
}
