"use client";

import { useState, useMemo, useCallback, useRef } from "react";
import { useAppStore } from "@/store";
import { Aria2Download } from "@/lib/aria2Client";
import { DownloadCard } from "@/components/download-card";
import { DownloadTable } from "@/components/download-table";
import { DownloadContextMenu } from "@/components/download-context-menu";
import { DeleteDownloadDialog } from "@/components/delete-download-dialog";
import { RefreshAddressDialog } from "@/components/refresh-address-dialog";
import { Button } from "@/components/ui/button";
import { List, LayoutGrid, Plus, Search, X, Inbox, AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatInvokeError } from "@/lib/diagnostics";
import { canOpenProgressWindow, openProgressWindow } from "@/lib/platform";
import {
  copyTextToClipboard,
  dedupeDownloadsByGid,
  openDownloadFile,
  revealDownloadInFolder,
} from "@/lib/downloadUiHelpers";

interface DownloadListViewProps {
  title: string;
  description: string;
  downloads: Aria2Download[];
  emptyIcon?: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  emptyTitle?: string;
  emptyMessage?: string;
}

export function DownloadListView({
  title,
  description,
  downloads,
  emptyIcon: EmptyIcon = Inbox,
  emptyTitle,
  emptyMessage,
}: DownloadListViewProps) {
  const viewMode = useAppStore((state) => state.viewMode);
  const setViewMode = useAppStore((state) => state.setViewMode);
  const isPlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const engineStatus = useAppStore((state) => state.engineStatus);
  const engineError = useAppStore((state) => state.engineError);
  const setAddDownloadOpen = useAppStore((state) => state.setAddDownloadOpen);
  const setSelectedDownload = useAppStore((state) => state.setSelectedDownload);
  const pauseDownload = useAppStore((state) => state.pauseDownload);
  const resumeDownload = useAppStore((state) => state.resumeDownload);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
  const redownload = useAppStore((state) => state.redownload);
  const moveDownloadPosition = useAppStore((state) => state.moveDownloadPosition);
  const [searchQuery, setSearchQuery] = useState("");
  const [deleteTargetGid, setDeleteTargetGid] = useState<string | null>(null);
  const [refreshTargetGid, setRefreshTargetGid] = useState<string | null>(null);
  const [pendingRedownloads, setPendingRedownloads] = useState<Record<string, boolean>>({});
  const [cardActionError, setCardActionError] = useState<string | null>(null);
  const pendingRedownloadSetRef = useRef<Set<string>>(new Set());
  const [contextMenu, setContextMenu] = useState<{
    gid: string;
    position: { x: number; y: number };
  } | null>(null);

  const filteredDownloads = useMemo(() => {
    const list = searchQuery.trim()
      ? downloads.filter((d) => {
          const filePath = d.files?.[0]?.path || "";
          const fileName = (filePath.includes("/")
            ? filePath.split("/").pop()
            : filePath.split("\\").pop()) || "";
          const uri = d.files?.[0]?.uris?.[0]?.uri || "";
          const query = searchQuery.toLowerCase();
          return fileName.toLowerCase().includes(query) || uri.toLowerCase().includes(query);
        })
      : downloads;

    return dedupeDownloadsByGid(list);
  }, [downloads, searchQuery]);

  const contextMenuDownload = useMemo(() => {
    if (!contextMenu) return null;
    return filteredDownloads.find((d) => d.gid === contextMenu.gid) ?? null;
  }, [contextMenu, filteredDownloads]);

  const deleteTargetDownload = useMemo(() => {
    if (!deleteTargetGid) return null;
    return filteredDownloads.find((d) => d.gid === deleteTargetGid) ?? null;
  }, [deleteTargetGid, filteredDownloads]);

  const refreshTargetDownload = useMemo(() => {
    if (!refreshTargetGid) return null;
    return filteredDownloads.find((d) => d.gid === refreshTargetGid) ?? null;
  }, [refreshTargetGid, filteredDownloads]);

  const handleRequestDelete = useCallback((gid: string) => {
    setDeleteTargetGid(gid);
  }, []);

  const handleRequestContextMenu = useCallback(
    (gid: string, position: { x: number; y: number }) => {
      setContextMenu({ gid, position });
    },
    []
  );

  const handleCloseContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleOpenProgressWindow = useCallback(
    (gid: string) => {
      if (!canOpenProgressWindow(gid)) {
        setSelectedDownload(gid);
        setCardActionError(
          "Standalone progress window is only available for direct downloads; showing details here."
        );
        return;
      }
      setCardActionError(null);
      void openProgressWindow(gid).catch((err) => {
        setCardActionError(formatInvokeError(err, "Failed to open progress window."));
      });
    },
    [setSelectedDownload]
  );

  const handleRedownload = useCallback(
    (gid: string) => {
      if (pendingRedownloadSetRef.current.has(gid)) return;
      pendingRedownloadSetRef.current.add(gid);
      setCardActionError(null);
      setPendingRedownloads((prev) => ({ ...prev, [gid]: true }));
      void redownload(gid)
        .catch((err) => {
          setCardActionError(formatInvokeError(err, "Failed to restart download."));
        })
        .finally(() => {
          pendingRedownloadSetRef.current.delete(gid);
          setPendingRedownloads((prev) => {
            const next = { ...prev };
            delete next[gid];
            return next;
          });
        });
    },
    [redownload]
  );

  const handleDelete = async (shouldDeleteLocal: boolean) => {
    if (!deleteTargetGid) return;
    const targetGid = deleteTargetGid;
    await deleteDownload(targetGid, shouldDeleteLocal);
    if (useAppStore.getState().selectedDownloadId === targetGid) {
      setSelectedDownload(null);
    }
    setDeleteTargetGid(null);
  };

  return (
    <div className="space-y-3.5 max-w-full">
      {/* Sub-header Bar: Title + Filter + View Mode Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2 border-b border-border/60">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight text-foreground">{title}</h1>
            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-muted text-muted-foreground">
              {downloads.length}
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
        </div>

        <div className="flex items-center gap-2">
          {/* Search filter */}
          <div className="flex items-center bg-muted/50 rounded-md border border-border px-2 py-0.5 focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20 transition-all text-xs h-7 w-44 sm:w-52">
            <Search className="w-3.5 h-3.5 text-muted-foreground mr-1.5 shrink-0" />
            <input
              type="text"
              data-pdm-search-input=""
              placeholder="Filter downloads..."
              aria-label="Filter downloads"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground/60 w-full"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery("")}
                className="text-muted-foreground hover:text-foreground shrink-0 ml-1"
                title="Clear filter"
                aria-label="Clear filter"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* View mode toggle */}
          <div className="flex items-center bg-muted/60 p-0.5 rounded-lg border border-border shrink-0">
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(
                "h-6 w-6 rounded-md transition-colors",
                viewMode === "table"
                  ? "bg-background text-foreground shadow-xs font-semibold"
                  : "text-muted-foreground hover:text-foreground"
              )}
              title="Table View (Compact)"
              aria-label="Switch to table view"
              aria-pressed={viewMode === "table"}
              onClick={() => setViewMode("table")}
            >
              <List className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(
                "h-6 w-6 rounded-md transition-colors",
                viewMode === "cards"
                  ? "bg-background text-foreground shadow-xs font-semibold"
                  : "text-muted-foreground hover:text-foreground"
              )}
              title="Card View"
              aria-label="Switch to card view"
              aria-pressed={viewMode === "cards"}
              onClick={() => setViewMode("cards")}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>

      {/* Engine Status Banner */}
      {engineStatus === "error" && (
        <div className="flex items-center gap-2.5 p-3 rounded-lg bg-destructive/10 border border-destructive/30 text-destructive text-xs">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="font-semibold">Engine Connection Failure</p>
            <p className="text-muted-foreground text-[11px] truncate">
              {engineError || "The download engine isn't responding. Restart the app or check Settings > Advanced."}
            </p>
          </div>
        </div>
      )}

      {/* Content Area */}
      {downloads.length === 0 ? (
        /* Empty State */
        <div className="flex flex-col items-center justify-center py-8 px-4 text-center border border-dashed border-border rounded-xl bg-card/40 space-y-3">
          <div className="p-2.5 bg-muted/60 rounded-full text-muted-foreground">
            <EmptyIcon className="h-6 w-6" strokeWidth={1.5} />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">
              {emptyTitle || (isPlayfulMode ? "The hunting ground is empty!" : "No downloads found")}
            </h3>
            <p className="text-xs text-muted-foreground max-w-sm mx-auto">
              {emptyMessage || (isPlayfulMode
                ? "Your cat is waiting for instructions. Give it a URL to pounce on! 🐾"
                : "You haven't added any downloads to this view yet.")}
            </p>
          </div>
          <Button size="sm" className="gap-1.5 shadow-sm text-xs" onClick={() => setAddDownloadOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            New Download
          </Button>
        </div>
      ) : filteredDownloads.length === 0 ? (
        /* Search Filter Empty */
        <div className="flex flex-col items-center justify-center py-8 px-4 text-center border border-dashed border-border rounded-xl bg-card/40 space-y-2.5">
          <p className="text-sm text-muted-foreground">
            No downloads matching <span className="font-semibold text-foreground">&quot;{searchQuery}&quot;</span>
          </p>
          <Button variant="outline" size="sm" onClick={() => setSearchQuery("")}>
            Clear Search
          </Button>
        </div>
      ) : viewMode === "table" ? (
        /* Table View */
        <DownloadTable downloads={filteredDownloads} />
      ) : (
        /* Cards View */
        <div className="space-y-2">
          {cardActionError && (
            <p role="alert" className="text-xs text-destructive flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{cardActionError}</span>
            </p>
          )}
          <div className="grid gap-2">
            {filteredDownloads.map((download) => (
              <DownloadCard
                key={download.gid}
                download={download}
                isRedownloading={Boolean(pendingRedownloads[download.gid])}
                onRequestDelete={handleRequestDelete}
                onRequestContextMenu={handleRequestContextMenu}
                onRedownload={handleRedownload}
              />
            ))}
          </div>

          <DeleteDownloadDialog
            key={deleteTargetDownload?.gid ?? "none"}
            open={!!deleteTargetDownload}
            onOpenChange={(openState) => {
              if (!openState) {
                setDeleteTargetGid(null);
              }
            }}
            onConfirm={handleDelete}
            checkboxId={`delete-local-card-${deleteTargetDownload?.gid ?? "none"}`}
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
              const dl = filteredDownloads.find((d) => d.gid === gid);
              if (dl && dl.status !== "muxing") {
                void pauseDownload(gid).catch((err) =>
                  setCardActionError(formatInvokeError(err, "Failed to pause download."))
                );
              }
            }}
            onResume={(gid) => {
              const dl = filteredDownloads.find((d) => d.gid === gid);
              if (dl && dl.status !== "muxing") {
                void resumeDownload(gid).catch((err) =>
                  setCardActionError(formatInvokeError(err, "Failed to resume download."))
                );
              }
            }}
            onOpenFile={(path) => {
              void openDownloadFile(path).catch((err) =>
                setCardActionError(formatInvokeError(err, "Failed to open download file."))
              );
            }}
            onOpenFolder={(path) => {
              void revealDownloadInFolder(path, contextMenuDownload?.dir).catch((err) =>
                setCardActionError(formatInvokeError(err, "Failed to show download in folder."))
              );
            }}
            onRedownload={handleRedownload}
            onRefreshAddress={(gid) => setRefreshTargetGid(gid)}
            onViewDetails={(gid) => setSelectedDownload(gid)}
            onOpenProgressWindow={handleOpenProgressWindow}
            onCopyPath={(path) => void copyTextToClipboard(path)}
            onMovePosition={(gid, pos, how) => {
              void moveDownloadPosition(gid, pos, how).catch((err) =>
                setCardActionError(formatInvokeError(err, "Failed to reorder download."))
              );
            }}
            onDelete={handleRequestDelete}
          />
        </div>
      )}
    </div>
  );
}
