import React from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Archive,
  Code,
  File,
  FileText,
  Film,
  Image as ImageIcon,
  Music,
} from "lucide-react";
import { cn, decodeFilename } from "@/lib/utils";

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/**
 * Formats a byte count (number or numeric string) into human-readable units up to TB.
 * Non-finite, negative, or non-positive values normalize to "0 B".
 */
export function formatBytes(bytes: number | string | undefined, decimals = 2): string {
  const num = typeof bytes === "string" ? Number(bytes) : bytes;
  if (num === undefined || !Number.isFinite(num) || num <= 0) {
    return "0 B";
  }
  const k = 1024;
  const i = Math.max(0, Math.min(Math.floor(Math.log(num) / Math.log(k)), BYTE_UNITS.length - 1));
  const safeDecimals = Math.max(0, decimals);
  const value = parseFloat((num / Math.pow(k, i)).toFixed(safeDecimals));
  return `${value} ${BYTE_UNITS[i]}`;
}

/**
 * Formats an epoch-ms timestamp for download added-at display.
 */
export function formatAddedAt(ts?: number, options?: { dateOnly?: boolean }): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) {
    return "";
  }
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return options?.dateOnly ? date.toLocaleDateString() : date.toLocaleString();
}

/**
 * Deduplicates download lists by non-empty `gid`, preserving first-seen order.
 */
export function dedupeDownloadsByGid<T extends { gid: string }>(downloads: T[]): T[] {
  const seen = new Set<string>();
  return downloads.filter((d) => {
    if (!d.gid || seen.has(d.gid)) return false;
    seen.add(d.gid);
    return true;
  });
}

/**
 * Opens a downloaded file via the validated Tauri `open_file` command.
 */
export async function openDownloadFile(path?: string): Promise<void> {
  if (!path) return;
  try {
    await invoke("open_file", { path });
  } catch (err) {
    console.error("Open file failed:", err);
  }
}

/**
 * Reveals a downloaded file in the OS file manager, falling back to its parent directory.
 */
export async function revealDownloadInFolder(path?: string, dir?: string): Promise<void> {
  if (path) {
    try {
      await invoke("reveal_in_folder", { path });
      return;
    } catch (err) {
      console.warn("Reveal in folder failed:", err);
      if (dir && dir !== path) {
        try {
          await invoke("reveal_in_folder", { path: dir });
        } catch (dirErr) {
          console.error("Reveal folder fallback failed:", dirErr);
        }
      }
      return;
    }
  }
  if (dir) {
    try {
      await invoke("reveal_in_folder", { path: dir });
    } catch (dirErr) {
      console.error("Reveal folder failed:", dirErr);
    }
  }
}

export function getDownloadFilePath(download: { files?: { path?: string }[] }): string | undefined {
  return download.files?.[0]?.path || undefined;
}

export function getDownloadFileName(download: { files?: { path?: string }[] }): string {
  const filePath = download.files?.[0]?.path || "Unknown File";
  const rawName = filePath.includes("/")
    ? filePath.split("/").pop()
    : filePath.split("\\").pop() || "Unknown File";
  return decodeFilename(rawName);
}

export function getDownloadByteMetrics(download: {
  totalLength: string;
  completedLength: string;
  files?: { length: string; completedLength: string }[];
}): { totalLength: number; completedLength: number } {
  const rawTotal = parseInt(download.totalLength, 10) || 0;
  const rawCompleted = parseInt(download.completedLength, 10) || 0;
  const firstFile = download.files?.[0];
  const fileTotal = firstFile ? parseInt(firstFile.length, 10) || 0 : 0;
  const fileCompleted = firstFile ? parseInt(firstFile.completedLength, 10) || 0 : 0;
  return {
    totalLength: rawTotal > 0 ? rawTotal : fileTotal,
    completedLength: rawCompleted > 0 ? rawCompleted : fileCompleted,
  };
}

export function formatEta(remainingBytes: number, speed: number, suffix = ""): string | null {
  if (!Number.isFinite(remainingBytes) || !Number.isFinite(speed) || speed <= 0 || remainingBytes <= 0) {
    return null;
  }
  const seconds = Math.floor(remainingBytes / speed);
  if (!Number.isFinite(seconds) || seconds < 0) return null;

  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const core = h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
  return suffix ? `${core} ${suffix}` : core;
}

export async function copyTextToClipboard(text?: string): Promise<boolean> {
  if (!text || typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    console.error("Clipboard copy failed:", err);
    return false;
  }
}

export interface StatusTextOptions {
  fileMissing?: boolean;
  isPlayfulMode?: boolean;
  variant?: "compact" | "card" | "panel";
  muxProgress?: number;
}

/**
 * Shared human-readable status label formatter across table, card, and details panel views.
 */
export function getStatusText(status: string, options: StatusTextOptions = {}): string {
  const { fileMissing = false, isPlayfulMode = false, variant = "compact", muxProgress } = options;

  if (fileMissing) {
    if (isPlayfulMode) {
      return variant === "card" ? "Where did it go? 🐾 (Missing)" : "Missing 🐾";
    }
    return "File Missing";
  }

  if (isPlayfulMode) {
    switch (status) {
      case "muxing":
        return variant === "card" ? "Merging your catch... 🎬" : "Merging 🎬";
      case "active":
        return variant === "card" ? "Your cat is on the hunt 🐾" : "Hunting 🐾";
      case "paused":
        return variant === "card" ? "Cat is sleeping 💤" : "Sleeping 💤";
      case "complete":
        return variant === "compact" ? "Caught! 😻" : "Caught it! 😻";
      case "error":
        return variant === "compact" ? "Slipped 😿" : variant === "card" ? "Oops, slipped away 😿" : "Slipped away 😿";
      case "removed":
        return variant === "compact" ? "Lost 🐈" : "Lost interest 🐈";
      case "waiting":
        return variant === "card" ? "Waiting to pounce 🐈‍⬛" : "Waiting 🐈‍⬛";
      default:
        return variant === "compact" ? "Observing" : "Observing...";
    }
  }

  switch (status) {
    case "muxing":
      if (variant === "card") {
        return muxProgress !== undefined
          ? `Merging Audio & Video (${muxProgress}%)... 🎬`
          : "Merging Audio & Video... 🎬";
      }
      return "Merging";
    case "active":
      return "Downloading";
    case "paused":
      return "Paused";
    case "complete":
      return variant === "compact" ? "Complete" : "Completed";
    case "error":
      return "Failed";
    case "removed":
      return "Cancelled";
    case "waiting":
      return "Waiting";
    default:
      return "Unknown";
  }
}

/**
 * Shared file-type icon renderer keyed by extension.
 */
export function getFileIcon(fileName: string, className = "h-3.5 w-3.5"): React.ReactElement {
  const base = fileName.split(/[/\\]/).pop() || "";
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx > 0 && dotIdx < base.length - 1 ? base.slice(dotIdx + 1).toLowerCase() : "";

  switch (ext) {
    case "mp4": case "mkv": case "avi": case "webm": case "mov":
      return React.createElement(Film, { className: cn(className, "text-blue-500 shrink-0") });
    case "mp3": case "flac": case "wav": case "ogg": case "m4a":
      return React.createElement(Music, { className: cn(className, "text-purple-500 shrink-0") });
    case "zip": case "rar": case "7z": case "tar": case "gz":
      return React.createElement(Archive, { className: cn(className, "text-amber-500 shrink-0") });
    case "jpg": case "jpeg": case "png": case "gif": case "webp": case "svg":
      return React.createElement(ImageIcon, { className: cn(className, "text-emerald-500 shrink-0") });
    case "js": case "ts": case "json": case "html": case "css": case "rs": case "py":
      return React.createElement(Code, { className: cn(className, "text-yellow-500 shrink-0") });
    case "pdf": case "doc": case "docx": case "txt": case "md":
      return React.createElement(FileText, { className: cn(className, "text-slate-400 shrink-0") });
    default:
      return React.createElement(File, { className: cn(className, "text-muted-foreground shrink-0") });
  }
}
