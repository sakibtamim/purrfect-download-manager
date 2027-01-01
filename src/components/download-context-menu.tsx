"use client";

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Aria2Download } from "@/lib/aria2Client";
import { useAppStore } from "@/store";
import {
  Play,
  Pause,
  FolderOpen,
  FileText,
  RefreshCw,
  Link2,
  Copy,
  Info,
  Trash2,
  ExternalLink,
  ArrowUp,
  ArrowDown,
  ArrowUpToLine,
  ArrowDownToLine,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { copyTextToClipboard } from "@/lib/downloadUiHelpers";

export interface Position {
  x: number;
  y: number;
}

export interface Dimensions {
  width: number;
  height: number;
}

export interface DownloadContextMenuProps {
  download: Aria2Download | null;
  position: Position | null;
  onClose: () => void;
  onPause?: (gid: string) => void;
  onResume?: (gid: string) => void;
  onOpenFile?: (filePath: string) => void;
  onOpenFolder?: (filePath: string) => void;
  onRedownload?: (gid: string) => void;
  onRefreshAddress?: (gid: string) => void;
  onViewDetails?: (gid: string) => void;
  onOpenProgressWindow?: (gid: string) => void;
  onCopyPath?: (path: string) => void;
  onMovePosition?: (gid: string, pos: number, how: 'POS_SET' | 'POS_CUR' | 'POS_END') => void;
  onDelete?: (gid: string) => void;
  isPlayfulMode?: boolean;
  isRedownloading?: boolean;
}

export function getNextMenuFocusIndex(
  currentIndex: number,
  itemCount: number,
  key: string
): number | null {
  if (itemCount <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return currentIndex < 0 ? 0 : (currentIndex + 1) % itemCount;
    case "ArrowUp":
      return currentIndex < 0 ? itemCount - 1 : (currentIndex - 1 + itemCount) % itemCount;
    case "Home":
      return 0;
    case "End":
      return itemCount - 1;
    default:
      return null;
  }
}

export function clampPosition(
  pos: Position,
  menuDimensions: Dimensions = { width: 220, height: 320 },
  viewport: Dimensions = {
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  },
  padding: number = 8
): Position {
  let x = pos.x;
  let y = pos.y;

  if (x + menuDimensions.width > viewport.width - padding) {
    x = Math.max(padding, viewport.width - menuDimensions.width - padding);
  }
  if (x < padding) {
    x = padding;
  }

  if (y + menuDimensions.height > viewport.height - padding) {
    y = Math.max(padding, viewport.height - menuDimensions.height - padding);
  }
  if (y < padding) {
    y = padding;
  }

  return { x, y };
}

export function getDownloadContextMenuActions(
  download: Aria2Download,
  options?: { isPlayfulMode?: boolean }
) {
  const isPlayful = options?.isPlayfulMode ?? false;
  const isMuxing = download.status === "muxing";
  const filePath = download.files?.[0]?.path || undefined;
  const rawUrl = download.files?.[0]?.uris?.[0]?.uri;
  const downloadUrl = rawUrl && rawUrl !== "Unknown URL" ? rawUrl : undefined;
  const hasMissingFile = Boolean(download.fileMissing);
  const isFailedOrError = download.status === "error" || download.status === "removed";
  const isCorrupted = Boolean(download.fileMissing) || Boolean(download.fileCorrupt);
  const canRedownload = !isMuxing && (hasMissingFile || isFailedOrError || isCorrupted);
  const canRefreshAddress =
    !isMuxing &&
    (download.status === "paused" ||
      download.status === "waiting" ||
      download.status === "error" ||
      download.status === "removed");

  const canPause = download.status === "active" && !isMuxing;
  const canResume =
    (download.status === "paused" || download.status === "waiting") && !isMuxing;
  const canOpenFile = download.status === "complete" && !isMuxing && !hasMissingFile && !isCorrupted && Boolean(filePath);
  const canOpenFolder = Boolean(filePath || download.dir);
  const canReorderQueue =
    !isMuxing && (download.status === "waiting" || download.status === "paused");

  const pauseLabel = isPlayful ? "Put to Sleep 💤" : "Pause";
  const resumeLabel = isPlayful ? "Wake Up & Pounce 🐾" : "Resume";
  const openFileLabel = isPlayful ? "Open File 😻" : "Open File";

  return {
    canPause,
    canResume,
    canOpenFile,
    canOpenFolder,
    canRedownload,
    canRefreshAddress,
    canReorderQueue,
    pauseLabel,
    resumeLabel,
    openFileLabel,
    hasMissingFile,
    filePath,
    downloadUrl,
  };
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function DownloadContextMenu({
  download,
  position,
  onClose,
  onPause,
  onResume,
  onOpenFile,
  onOpenFolder,
  onRedownload,
  onRefreshAddress,
  onViewDetails,
  onOpenProgressWindow,
  onCopyPath,
  onMovePosition,
  onDelete,
  isPlayfulMode: propPlayfulMode,
  isRedownloading = false,
}: DownloadContextMenuProps) {
  const storePlayfulMode = useAppStore((state) => state.isPlayfulMode);
  const isPlayful = propPlayfulMode ?? storePlayfulMode;
  const isOpen = Boolean(position && download);

  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const [coords, setCoords] = useState<Position>(() => {
    if (!position) return { x: 0, y: 0 };
    return clampPosition(position);
  });

  useIsomorphicLayoutEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const posX = position?.x;
  const posY = position?.y;
  const downloadStatus = download?.status;
  const downloadFileMissing = download?.fileMissing;

  useIsomorphicLayoutEffect(() => {
    if (posX === undefined || posY === undefined) return;
    const menuEl = menuRef.current;
    const width = menuEl ? menuEl.offsetWidth : 220;
    const height = menuEl ? menuEl.offsetHeight : 320;
    const viewport = {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    const nextCoords = clampPosition({ x: posX, y: posY }, { width, height }, viewport);
    setCoords((prev) =>
      prev.x === nextCoords.x && prev.y === nextCoords.y ? prev : nextCoords
    );
  }, [posX, posY, isOpen, downloadStatus, downloadFileMissing, isPlayful, isRedownloading]);

  useEffect(() => {
    if (!isOpen || posX === undefined || posY === undefined) return;
    const menuEl = menuRef.current;
    if (!menuEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const nextCoords = clampPosition(
        { x: posX, y: posY },
        { width: menuEl.offsetWidth, height: menuEl.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight }
      );
      setCoords((prev) =>
        prev.x === nextCoords.x && prev.y === nextCoords.y ? prev : nextCoords
      );
    });
    observer.observe(menuEl);
    return () => observer.disconnect();
  }, [isOpen, posX, posY]);

  useEffect(() => {
    if (!isOpen) return;
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const items = Array.from(
      menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
    );
    if (items.length > 0) {
      items[0].focus();
    } else {
      menuEl.focus();
    }
  }, [isOpen, posX, posY]);

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (e: MouseEvent | PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    };

    const handleContextMenuCapture = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab") {
        onCloseRef.current();
        return;
      }
      const menuEl = menuRef.current;
      if (!menuEl) return;
      const items = Array.from(
        menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
      );
      const currentIndex = items.findIndex((el) => el === document.activeElement);
      const nextIndex = getNextMenuFocusIndex(currentIndex, items.length, e.key);
      if (nextIndex !== null) {
        e.preventDefault();
        items[nextIndex]?.focus();
      }
    };

    const handleBlur = () => {
      onCloseRef.current();
    };

    const handleResize = () => {
      onCloseRef.current();
    };

    const handleScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      onCloseRef.current();
    };

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("contextmenu", handleContextMenuCapture, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, true);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("contextmenu", handleContextMenuCapture, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [isOpen]);

  if (!download || !position) return null;

  const actions = getDownloadContextMenuActions(download, { isPlayfulMode: isPlayful });
  const filePath = actions.filePath;

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-orientation="vertical"
      tabIndex={-1}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      style={{ left: `${coords.x}px`, top: `${coords.y}px` }}
      className="fixed z-50 min-w-[210px] max-w-[280px] max-h-[calc(100vh-16px)] overflow-y-auto rounded-xl border border-border/80 bg-popover/95 dark:bg-slate-900/95 backdrop-blur-md p-1.5 shadow-2xl text-popover-foreground text-xs animate-in fade-in-0 zoom-in-95 select-none"
    >
      {/* 1. Resume */}
      {actions.canResume && (
        <button
          type="button"
          role="menuitem"
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
          onClick={() => {
            onResume?.(download.gid);
            onClose();
          }}
        >
          <Play className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
          <span className="truncate">{actions.resumeLabel}</span>
        </button>
      )}

      {/* 2. Pause */}
      {actions.canPause && (
        <button
          type="button"
          role="menuitem"
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
          onClick={() => {
            onPause?.(download.gid);
            onClose();
          }}
        >
          <Pause className="h-3.5 w-3.5 text-amber-500 shrink-0" />
          <span className="truncate">{actions.pauseLabel}</span>
        </button>
      )}

      {/* 3. Open File */}
      {actions.canOpenFile && (
        <button
          type="button"
          role="menuitem"
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
          onClick={() => {
            if (filePath) onOpenFile?.(filePath);
            onClose();
          }}
        >
          <FileText className="h-3.5 w-3.5 text-blue-500 shrink-0" />
          <span className="truncate">{actions.openFileLabel}</span>
        </button>
      )}

      {/* 4. Show in Folder */}
      <button
        type="button"
        role="menuitem"
        disabled={!actions.canOpenFolder}
        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        onClick={() => {
          const target = filePath || download.dir;
          if (target) onOpenFolder?.(target);
          onClose();
        }}
      >
        <FolderOpen className="h-3.5 w-3.5 text-amber-500 shrink-0" />
        <span className="truncate">Show in Folder</span>
      </button>

      {/* 5. Refresh Download Address */}
      {actions.canRefreshAddress && (
        <button
          type="button"
          role="menuitem"
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
          onClick={() => {
            onRefreshAddress?.(download.gid);
            onClose();
          }}
        >
          <Link2 className="h-3.5 w-3.5 text-primary shrink-0" />
          <span className="truncate">Refresh Download Address</span>
        </button>
      )}

      {/* 6. Redownload */}
      {actions.canRedownload && (
        <button
          type="button"
          role="menuitem"
          disabled={isRedownloading}
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
          onClick={() => {
            if (isRedownloading) return;
            onRedownload?.(download.gid);
            onClose();
          }}
        >
          <RefreshCw
            className={cn(
              "h-3.5 w-3.5 shrink-0",
              isRedownloading && "animate-spin",
              actions.hasMissingFile ? "text-amber-500" : "text-muted-foreground"
            )}
          />
          <span className="flex-1 truncate">{isRedownloading ? "Starting..." : "Redownload"}</span>
          {actions.hasMissingFile && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 font-medium shrink-0">
              Missing
            </span>
          )}
        </button>
      )}

      {/* Separator */}
      <div className="my-1 h-px bg-border/60" role="separator" />

      {/* Queue Priority Actions */}
      {actions.canReorderQueue && (
        <>
          <button
            type="button"
            role="menuitem"
            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
            onClick={() => {
              onMovePosition?.(download.gid, 0, "POS_SET");
              onClose();
            }}
          >
            <ArrowUpToLine className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">Move to Top</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
            onClick={() => {
              onMovePosition?.(download.gid, -1, "POS_CUR");
              onClose();
            }}
          >
            <ArrowUp className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">Move Up</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
            onClick={() => {
              onMovePosition?.(download.gid, 1, "POS_CUR");
              onClose();
            }}
          >
            <ArrowDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">Move Down</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
            onClick={() => {
              onMovePosition?.(download.gid, 0, "POS_END");
              onClose();
            }}
          >
            <ArrowDownToLine className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">Move to Bottom</span>
          </button>
          <div className="my-1 h-px bg-border/60" role="separator" />
        </>
      )}

      {/* 6. Copy File Path */}
      <button
        type="button"
        role="menuitem"
        disabled={!filePath}
        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        onClick={() => {
          if (filePath) {
            onCopyPath?.(filePath);
            if (!onCopyPath) {
              void copyTextToClipboard(filePath);
            }
          }
          onClose();
        }}
      >
        <Copy className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <span className="truncate">Copy File Path</span>
      </button>

      {/* 8. Open Progress Window */}
      <button
        type="button"
        role="menuitem"
        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
        onClick={() => {
          onOpenProgressWindow?.(download.gid);
          onClose();
        }}
      >
        <ExternalLink className="h-3.5 w-3.5 text-primary shrink-0" />
        <span className="truncate">Open Progress Window</span>
      </button>

      {/* 9. View Details */}
      <button
        type="button"
        role="menuitem"
        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-foreground hover:bg-muted/80 focus:bg-muted/80 focus:outline-none transition-colors cursor-pointer"
        onClick={() => {
          onViewDetails?.(download.gid);
          onClose();
        }}
      >
        <Info className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <span className="truncate">View Details</span>
      </button>

      {/* Separator */}
      <div className="my-1 h-px bg-border/60" role="separator" />

      {/* 9. Remove */}
      <button
        type="button"
        role="menuitem"
        className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-xs font-medium text-destructive hover:bg-destructive/10 focus:bg-destructive/10 focus:outline-none transition-colors cursor-pointer"
        onClick={() => {
          onDelete?.(download.gid);
          onClose();
        }}
      >
        <Trash2 className="h-3.5 w-3.5 text-destructive shrink-0" />
        <span className="truncate">Remove</span>
      </button>
    </div>
  );
}
