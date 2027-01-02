"use client";

import { useState, useMemo, useCallback, useRef } from "react";
import { useAppStore } from "@/store";
import { Aria2Download } from "@/lib/aria2Client";
import { DownloadContextMenu } from "@/components/download-context-menu";
import { DeleteDownloadDialog } from "@/components/delete-download-dialog";
import { RefreshAddressDialog } from "@/components/refresh-address-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Play, Pause, X, FolderOpen, RefreshCw, Trash2, AlertCircle, ArrowUp, ArrowDown, Gauge } from "lucide-react";
import { parseAria2LimitToKbps } from "@/components/progress/progressHelpers";
import { formatSpeed, cn } from "@/lib/utils";
import { formatInvokeError } from "@/lib/diagnostics";
import { canOpenProgressWindow, openProgressWindow } from "@/lib/platform";
import {
  copyTextToClipboard,
  dedupeDownloadsByGid,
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

interface DownloadTableProps {
  downloads: Aria2Download[];
}

export function DownloadTable({ downloads }: DownloadTableProps) {
  const isPlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const speedUnit = useAppStore((state) => state.speedUnit);
  const selectedDownloadId = useAppStore((state) => state.selectedDownloadId);
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const pauseDownload = useAppStore((state) => state.pauseDownload);
  const resumeDownload = useAppStore((state) => state.resumeDownload);
  const cancelDownload = useAppStore((state) => state.cancelDownload);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
  const redownload = useAppStore((state) => state.redownload);
  const moveDownloadPosition = useAppStore((state) => state.moveDownloadPosition);
  const downloadMetadata = useAppStore((state) => state.downloadMetadata);

  const [deleteTargetGid, setDeleteTargetGid] = useState<string | null>(null);
  const [refreshTargetGid, setRefreshTargetGid] = useState<string | null>(null);
  const [pendingRedownloads, setPendingRedownloads] = useState<Record<string, boolean>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const pendingRedownloadSetRef = useRef<Set<string>>(new Set());
  const [contextMenu, setContextMenu] = useState<{
    gid: string;
    position: { x: number; y: number };
  } | null>(null);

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

  const uniqueDownloads = useMemo(() => dedupeDownloadsByGid(downloads), [downloads]);

  const contextMenuDownload = useMemo(() => {
    if (!contextMenu) return null;
    return uniqueDownloads.find((d) => d.gid === contextMenu.gid) ?? null;
  }, [contextMenu, uniqueDownloads]);

  const refreshTargetDownload = useMemo(() => {
    if (!refreshTargetGid) return null;
    return uniqueDownloads.find((d) => d.gid === refreshTargetGid) ?? null;
  }, [refreshTargetGid, uniqueDownloads]);

  const handleCloseContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleRedownload = useCallback(
    async (gid: string) => {
      if (pendingRedownloadSetRef.current.has(gid)) return;
      pendingRedownloadSetRef.current.add(gid);
      setActionError(null);
      setPendingRedownloads((prev) => ({ ...prev, [gid]: true }));
      try {
        await redownload(gid);
      } catch (err) {
        setActionError(formatInvokeError(err, "Failed to restart download."));
      } finally {
        pendingRedownloadSetRef.current.delete(gid);
        setPendingRedownloads((prev) => {
          const next = { ...prev };
          delete next[gid];
          return next;
        });
      }
    },
    [redownload]
  );

  const handleDelete = async (shouldDeleteLocal: boolean) => {
    if (!deleteTargetGid) return;
    const targetGid = deleteTargetGid;
    await deleteDownload(targetGid, shouldDeleteLocal);
    if (selectedDownloadId === targetGid) {
      setSelectedDownload(null);
    }
    setDeleteTargetGid(null);
  };

  const getStatusBadgeVariant = (status: string): "default" | "secondary" | "destructive" | "outline" => {
    switch (status) {
      case "complete": return "default";
      case "error": case "removed": return "destructive";
      case "active": case "muxing": return "secondary";
      default: return "outline";
    }
  };

  return (
    <div className="w-full rounded-lg border border-border bg-card/60 overflow-hidden shadow-xs">
      {actionError && (
        <div role="alert" className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-destructive bg-destructive/10 border-b border-destructive/20">
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            {actionError}
          </span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-destructive/80 hover:text-destructive shrink-0"
            aria-label="Dismiss error"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <table className="table-fixed w-full text-left text-xs">
        <thead className="bg-muted/40 text-muted-foreground border-b border-border font-medium select-none">
          <tr>
            <th className="py-2 px-3 w-auto min-w-0">File Name</th>
            <th className="py-2 px-2 w-[74px] hidden md:table-cell">Size</th>
            <th className="py-2 px-2 w-[90px] sm:w-[98px]">Progress</th>
            <th className="py-2 px-2 w-[88px] sm:w-[96px]">Speed</th>
            <th className="py-2 px-2 w-[56px] sm:w-[64px] hidden lg:table-cell">ETA</th>
            <th className="py-2 px-2 w-[90px] sm:w-[96px]">Status</th>
            <th className="py-2 pl-1 pr-2 w-[112px] sm:w-[120px] text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {uniqueDownloads.map((download) => {
            const filePath = getDownloadFilePath(download);
            const fileName = getDownloadFileName(download);
            const { totalLength, completedLength } = getDownloadByteMetrics(download);
            const isMuxing = download.status === "muxing";
            const isRedownloading = Boolean(pendingRedownloads[download.gid]);
            const progress = isMuxing
              ? (download.muxProgress ?? 0)
              : (totalLength > 0 ? (completedLength / totalLength) * 100 : 0);
            const speed = parseInt(download.downloadSpeed, 10) || 0;
            const limitKbps = parseAria2LimitToKbps(downloadMetadata[download.gid]?.maxDownloadLimit);
            const canReorder = download.status === "waiting" || download.status === "paused";
            const isSelected = selectedDownloadId === download.gid;
            const etaStr =
              download.status === "active"
                ? formatEta(totalLength - completedLength, speed) || "--"
                : "--";

            return (
              <tr
                key={download.gid}
                tabIndex={0}
                role="row"
                aria-selected={isSelected}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setContextMenu({ gid: download.gid, position: { x: e.clientX, y: e.clientY } });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedDownload(isSelected ? null : download.gid);
                  }
                }}
                onClick={() => setSelectedDownload(isSelected ? null : download.gid)}
                onDoubleClick={() => handleOpenProgressWindow(download.gid)}
                className={cn(
                  "h-10 transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary",
                  isSelected
                    ? "bg-primary/10 hover:bg-primary/15"
                    : "hover:bg-muted/40"
                )}
              >
                {/* File Name */}
                <td className="py-1.5 px-3 w-auto min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    {getFileIcon(fileName || "")}
                    <span className="font-medium text-foreground min-w-0 flex-1 truncate" title={fileName}>
                      {fileName}
                    </span>
                  </div>
                </td>

                {/* Size */}
                <td className="py-1.5 px-2 w-[74px] text-muted-foreground whitespace-nowrap hidden md:table-cell">
                  {formatBytes(completedLength, 1)}
                  {totalLength > 0 && (
                    <span className="text-muted-foreground/60 text-[11px] block">
                      of {formatBytes(totalLength, 1)}
                    </span>
                  )}
                </td>

                {/* Progress */}
                <td className="py-1.5 px-2 w-[90px] sm:w-[98px]">
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] text-muted-foreground font-mono">
                      <span>{progress.toFixed(0)}%</span>
                      {isMuxing && <span className="text-primary font-sans text-[10px]">Merging {download.muxProgress ?? 0}%</span>}
                    </div>
                    <Progress value={progress} className="h-1 bg-muted" />
                  </div>
                </td>

                {/* Speed */}
                <td className="py-1.5 px-2 w-[88px] sm:w-[96px] whitespace-nowrap text-muted-foreground font-mono">
                  <div className="flex flex-col leading-tight">
                    {download.status === "active" && speed > 0 ? (
                      <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                        {formatSpeed(speed, speedUnit)}
                      </span>
                    ) : (
                      <span>--</span>
                    )}
                    {limitKbps !== null && (
                      <span
                        className="inline-flex items-center gap-0.5 text-[9px] text-amber-600 dark:text-amber-400 font-mono"
                        title={`Speed limit: ${Math.round(limitKbps)} KB/s`}
                      >
                        <Gauge className="h-2.5 w-2.5 shrink-0" />
                        {Math.round(limitKbps)}K/s
                      </span>
                    )}
                  </div>
                </td>

                {/* ETA */}
                <td className="py-1.5 px-2 w-[56px] sm:w-[64px] whitespace-nowrap text-muted-foreground font-mono text-[11px] hidden lg:table-cell">
                  {etaStr}
                </td>

                {/* Status */}
                <td className="py-1.5 px-2 w-[90px] sm:w-[96px] whitespace-nowrap">
                  <Badge
                    variant={download.fileMissing ? "outline" : getStatusBadgeVariant(download.status)}
                    className={cn(
                      "text-[10px] px-1.5 py-0 font-normal",
                      download.fileMissing && "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
                      !download.fileMissing && download.status === "active" && "bg-primary/15 text-primary border-primary/20",
                      !download.fileMissing && download.status === "paused" && "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/20",
                      !download.fileMissing && download.status === "complete" && "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/20"
                    )}
                  >
                    {getStatusText(download.status, {
                      fileMissing: download.fileMissing,
                      isPlayfulMode,
                      variant: "compact",
                    })}
                  </Badge>
                </td>

                {/* Actions */}
                <td
                  className="py-1.5 pl-1 pr-2 w-[112px] sm:w-[120px] whitespace-nowrap text-right"
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center justify-end gap-0.5">
                      {canReorder && (
                        <div className="flex flex-col -space-y-0.5 mr-0.5">
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="h-3.5 w-4 p-0 text-muted-foreground hover:text-primary"
                            title="Move Up"
                            aria-label="Move download up in queue"
                            onClick={() => {
                              void moveDownloadPosition(download.gid, -1, "POS_CUR").catch((err) =>
                                setActionError(formatInvokeError(err, "Failed to reorder download."))
                              );
                            }}
                          >
                            <ArrowUp className="h-2.5 w-2.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="h-3.5 w-4 p-0 text-muted-foreground hover:text-primary"
                            title="Move Down"
                            aria-label="Move download down in queue"
                            onClick={() => {
                              void moveDownloadPosition(download.gid, 1, "POS_CUR").catch((err) =>
                                setActionError(formatInvokeError(err, "Failed to reorder download."))
                              );
                            }}
                          >
                            <ArrowDown className="h-2.5 w-2.5" />
                          </Button>
                        </div>
                      )}
                      {download.status === "active" && (
                        <Button
                          disabled={isMuxing}
                          variant="ghost"
                          size="icon-xs"
                          className="h-6 w-6 text-muted-foreground hover:text-amber-500 hover:bg-amber-500/10"
                          title="Pause"
                          aria-label="Pause download"
                          onClick={() => {
                            if (!isMuxing) {
                              void pauseDownload(download.gid).catch((err) =>
                                setActionError(formatInvokeError(err, "Failed to pause download."))
                              );
                            }
                          }}
                        >
                          <Pause className="h-3 w-3" />
                        </Button>
                      )}

                      {download.status === "paused" && (
                        <Button
                          disabled={isMuxing}
                          variant="ghost"
                          size="icon-xs"
                          className="h-6 w-6 text-muted-foreground hover:text-emerald-500 hover:bg-emerald-500/10"
                          title="Resume"
                          aria-label="Resume download"
                          onClick={() => {
                            if (!isMuxing) {
                              void resumeDownload(download.gid).catch((err) =>
                                setActionError(formatInvokeError(err, "Failed to resume download."))
                              );
                            }
                          }}
                        >
                          <Play className="h-3 w-3" />
                        </Button>
                      )}

                      {(download.status === "active" || download.status === "paused" || download.status === "waiting") && (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="h-6 w-6 text-muted-foreground hover:text-red-500 hover:bg-red-500/10"
                          title="Cancel"
                          aria-label="Cancel download"
                          onClick={() => {
                            void cancelDownload(download.gid).catch((err) =>
                              setActionError(formatInvokeError(err, "Failed to cancel download."))
                            );
                          }}
                        >
                          <X className="h-3 w-3" />
                        </Button>
                      )}

                      {download.status === "complete" && (
                        download.fileMissing ? (
                          <Button
                            disabled={isRedownloading}
                            variant="ghost"
                            size="icon-xs"
                            className="h-6 w-6 text-amber-500 hover:text-amber-400 hover:bg-amber-500/10"
                            title="Redownload missing file"
                            aria-label="Redownload missing file"
                            onClick={() => void handleRedownload(download.gid)}
                          >
                            <RefreshCw className={cn("h-3 w-3", isRedownloading && "animate-spin")} />
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="h-6 w-6 text-muted-foreground hover:text-primary hover:bg-primary/10"
                            title="Show in Folder"
                            aria-label="Show download in folder"
                            onClick={() => {
                              void revealDownloadInFolder(filePath, download.dir).catch((err) =>
                                setActionError(formatInvokeError(err, "Failed to show download in folder."))
                              );
                            }}
                          >
                            <FolderOpen className="h-3 w-3" />
                          </Button>
                        )
                      )}

                      {(download.status === "error" || download.status === "removed") && (
                        <Button
                          disabled={isRedownloading}
                          variant="ghost"
                          size="icon-xs"
                          className="h-6 w-6 text-muted-foreground hover:text-emerald-500 hover:bg-emerald-500/10"
                          title="Retry"
                          aria-label="Retry download"
                          onClick={() => void handleRedownload(download.gid)}
                        >
                          <RefreshCw className={cn("h-3 w-3", isRedownloading && "animate-spin")} />
                        </Button>
                      )}

                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="h-6 w-6 text-muted-foreground hover:text-red-500 hover:bg-red-500/10"
                        title="Remove"
                        aria-label="Remove download"
                        onClick={() => setDeleteTargetGid(download.gid)}
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

      <DeleteDownloadDialog
        open={!!deleteTargetGid}
        onOpenChange={(openState) => {
          if (!openState) {
            setDeleteTargetGid(null);
          }
        }}
        onConfirm={handleDelete}
        checkboxId="delete-local-table"
      />

      <RefreshAddressDialog
        open={!!refreshTargetDownload}
        onOpenChange={(openState) => {
          if (!openState) {
            setRefreshTargetGid(null);
          }
        }}
        download={refreshTargetDownload}
      />

      <DownloadContextMenu
        download={contextMenuDownload}
        position={contextMenu?.position ?? null}
        onClose={handleCloseContextMenu}
        isRedownloading={Boolean(contextMenuDownload && pendingRedownloads[contextMenuDownload.gid])}
        onPause={(gid) => {
          const dl = uniqueDownloads.find((d) => d.gid === gid);
          if (dl && dl.status !== "muxing") {
            void pauseDownload(gid).catch((err) =>
              setActionError(formatInvokeError(err, "Failed to pause download."))
            );
          }
        }}
        onResume={(gid) => {
          const dl = uniqueDownloads.find((d) => d.gid === gid);
          if (dl && dl.status !== "muxing") {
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
          void revealDownloadInFolder(path, contextMenuDownload?.dir).catch((err) =>
            setActionError(formatInvokeError(err, "Failed to show download in folder."))
          );
        }}
        onRedownload={(gid) => void handleRedownload(gid)}
        onRefreshAddress={(gid) => setRefreshTargetGid(gid)}
        onViewDetails={(gid) => setSelectedDownload(gid)}
        onOpenProgressWindow={handleOpenProgressWindow}
        onCopyPath={(path) => void copyTextToClipboard(path)}
        onMovePosition={(gid, pos, how) => {
          void moveDownloadPosition(gid, pos, how).catch((err) =>
            setActionError(formatInvokeError(err, "Failed to reorder download."))
          );
        }}
        onDelete={(gid) => setDeleteTargetGid(gid)}
      />
    </div>
  );
}
