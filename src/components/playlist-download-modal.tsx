"use client";

import { useState, useEffect, useRef } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  AlertTriangle,
  CheckSquare,
  FolderOpen,
  Loader2,
  Square,
} from "lucide-react";
import { useAppStore } from "@/store";
import { formatInvokeError } from "@/lib/diagnostics";
import {
  parseResolutionHeight,
  ytdlpClient,
  type StreamProtocol,
  type YtDlpAudioTrack,
  type YtDlpFormat,
  type YtDlpPlaylistInfo,
  type YtDlpVideoInfo,
} from "@/lib/ytdlpClient";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { DriveQuickPicker } from "@/components/drive-quick-picker";
import { loadSystemDrives } from "@/lib/drivePicker";
import { decodeFilename, sanitizeHeaderLines, type SystemDrive } from "@/lib/utils";

export type PlaylistQualityPreset = "best" | "1080p" | "720p" | "audio";

export interface SelectedPlaylistFormat {
  url: string;
  ext: string;
  fileSize?: number;
  audioUrl?: string;
  audioTracks?: YtDlpAudioTrack[];
  formatId?: string;
  streamProtocol?: StreamProtocol;
  httpHeaders?: Record<string, string>;
}

const PLAYLIST_QUEUE_CONCURRENCY = 2;

export function buildPlaylistItemFilename(title: string | undefined, ext: string): string {
  const safeExt = (ext || "mp4").replace(/^\.+/, "").toLowerCase() || "mp4";
  const baseName = decodeFilename(title || "video");
  return baseName.toLowerCase().endsWith(`.${safeExt}`) ? baseName : `${baseName}.${safeExt}`;
}

export function selectFormatForPreset(
  info: YtDlpVideoInfo,
  preset: PlaylistQualityPreset
): SelectedPlaylistFormat | null {
  const formats = Array.isArray(info.formats) ? info.formats : [];

  if (preset === "audio") {
    for (const f of formats) {
      const firstAudio = f.audioTracks?.[0];
      if (firstAudio?.url) {
        return {
          url: firstAudio.url,
          ext: firstAudio.ext || "m4a",
          fileSize: firstAudio.fileSize || undefined,
          formatId: firstAudio.format_id,
          streamProtocol: "http",
          httpHeaders: f.httpHeaders,
        };
      }
      if (f.audioUrl) {
        return {
          url: f.audioUrl,
          ext: "m4a",
          fileSize: undefined,
          streamProtocol: "http",
          httpHeaders: f.httpHeaders,
        };
      }
    }
    if (formats.length === 0 && info.url) {
      return {
        url: info.url,
        ext: info.ext || "m4a",
        fileSize: info.fileSize || undefined,
      };
    }
    return null;
  }

  const pickBest = (candidates: YtDlpFormat[]): YtDlpFormat | undefined => {
    if (candidates.length === 0) return undefined;
    const withHeight = candidates.map((f) => ({
      format: f,
      height: parseResolutionHeight(f.resolution, f.width, f.height),
    }));
    withHeight.sort((a, b) => b.height - a.height || b.format.fileSize - a.format.fileSize);

    if (preset === "best") {
      return withHeight[0].format;
    }

    const cap = preset === "1080p" ? 1080 : 720;
    const matching = withHeight.filter((entry) => entry.height > 0 && entry.height <= cap);
    if (matching.length > 0) {
      return matching[0].format;
    }
    // If all formats exceed the cap, pick the smallest available height.
    return withHeight[withHeight.length - 1].format;
  };

  const directHttp = formats.filter((f) => f.url && (f.streamProtocol === "http" || !f.streamProtocol));
  const streamFallback = formats.filter(
    (f) => f.url && (f.streamProtocol === "hls" || f.streamProtocol === "dash")
  );
  const chosen = pickBest(directHttp) || pickBest(streamFallback);

  if (chosen) {
    return {
      url: chosen.url,
      ext: chosen.ext || info.ext || "mp4",
      fileSize: chosen.fileSize || info.fileSize || undefined,
      audioUrl: chosen.audioUrl,
      audioTracks: chosen.audioTracks,
      formatId: chosen.format_id,
      streamProtocol: chosen.streamProtocol || "http",
      httpHeaders: chosen.httpHeaders,
    };
  }

  if (info.url) {
    return {
      url: info.url,
      ext: info.ext || "mp4",
      fileSize: info.fileSize || undefined,
    };
  }
  return null;
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop?: () => boolean
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      if (shouldStop?.()) return;
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      await worker(items[current], current);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

function formatEntryDuration(seconds?: number): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

interface PlaylistDownloadDialogContentProps {
  playlist: YtDlpPlaylistInfo;
  onClose: () => void;
  onSubmittingChange: (submitting: boolean) => void;
}

function PlaylistDownloadDialogContent({
  playlist,
  onClose,
  onSubmittingChange,
}: PlaylistDownloadDialogContentProps) {
  const addDownload = useAppStore((state) => state.addDownload);
  const defaultDownloadDir = useAppStore((state) => state.defaultDownloadDir);

  const items = playlist.entries;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(items.map((i) => i.id)));
  const [preset, setPreset] = useState<PlaylistQualityPreset>("best");
  const [saveDir, setSaveDir] = useState<string>("");
  const [drives, setDrives] = useState<SystemDrive[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [progressText, setProgressText] = useState<string>("");
  const [errors, setErrors] = useState<string[]>([]);
  const submittingRef = useRef(false);
  const isMountedRef = useRef(true);
  const abortedRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    abortedRef.current = false;
    return () => {
      isMountedRef.current = false;
      abortedRef.current = true;
      onSubmittingChange(false);
    };
  }, [onSubmittingChange]);

  useEffect(() => {
    let active = true;
    loadSystemDrives()
      .then((res) => {
        if (active && res.length > 0) setDrives(res);
      })
      .catch((err) => {
        console.warn("Failed to load drives for playlist modal:", err);
      });
    return () => {
      active = false;
    };
  }, []);

  const selectedCount = selectedIds.size;
  const allSelected = items.length > 0 && selectedCount === items.length;

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((i) => i.id)));
    }
  };

  const handleBrowse = async () => {
    try {
      const defaultPath = saveDir || defaultDownloadDir || drives[0]?.mount_point || "/mnt";
      const chosen = await openDialog({
        directory: true,
        multiple: false,
        title: "Select Destination Folder",
        defaultPath,
      });
      if (chosen && typeof chosen === "string") {
        setSaveDir(chosen);
      }
    } catch (err) {
      console.error("Failed to open folder picker:", err);
    }
  };

  const handleQueueSelected = async () => {
    if (submittingRef.current) return;
    const selectedItems = items.filter((item) => selectedIds.has(item.id));
    if (selectedItems.length === 0) return;

    submittingRef.current = true;
    setIsSubmitting(true);
    onSubmittingChange(true);
    setErrors([]);
    let finishedCount = 0;
    const failedIds = new Set<string>();
    const failureMessages: string[] = [];

    setProgressText(`Queueing 0 / ${selectedItems.length}...`);

    try {
      await runWithConcurrency(
        selectedItems,
        PLAYLIST_QUEUE_CONCURRENCY,
        async (entry) => {
          if (abortedRef.current) return;
          try {
            const info = await ytdlpClient.extractVideoInfo(entry.url);
            if (abortedRef.current) return;
            const chosen = selectFormatForPreset(info, preset);
            if (!chosen) {
              throw new Error(
                preset === "audio"
                  ? "No audio-only stream available for this item"
                  : "No downloadable format available"
              );
            }
            const rawHeaders = chosen.httpHeaders
              ? Object.entries(chosen.httpHeaders).map(([k, v]) => `${k}: ${v}`)
              : [];
            const safeHeaders = sanitizeHeaderLines(rawHeaders);
            const safeFilename = buildPlaylistItemFilename(info.title || entry.title, chosen.ext);

            await addDownload(
              chosen.url,
              safeHeaders,
              saveDir || undefined,
              safeFilename,
              chosen.audioUrl,
              undefined,
              entry.url,
              chosen.fileSize,
              chosen.audioTracks,
              {
                skipProgressWindow: true,
                formatId: chosen.formatId,
                streamProtocol: chosen.streamProtocol,
              }
            );
          } catch (err) {
            failedIds.add(entry.id);
            const reason = formatInvokeError(err, "Failed to queue item");
            failureMessages.push(`${entry.title}: ${reason}`);
          } finally {
            finishedCount += 1;
            if (isMountedRef.current) {
              setProgressText(`Queueing ${finishedCount} / ${selectedItems.length}...`);
            }
          }
        },
        () => abortedRef.current
      );
    } finally {
      submittingRef.current = false;
      if (isMountedRef.current) {
        setIsSubmitting(false);
        setProgressText("");
      }
      onSubmittingChange(false);
    }

    if (!isMountedRef.current) return;

    if (failureMessages.length === 0) {
      onClose();
      return;
    }

    setSelectedIds(failedIds);
    setErrors(failureMessages);
  };

  return (
    <DialogContent
      showCloseButton={!isSubmitting}
      className="sm:max-w-[560px] max-h-[calc(100vh-2rem)] overflow-y-auto flex flex-col bg-card border-border text-foreground p-5 gap-3.5"
    >
      <DialogHeader className="space-y-1 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-base font-semibold truncate" title={playlist.title}>
            {playlist.title || "Playlist Queue"}
          </DialogTitle>
          <Badge variant="secondary" className="text-xs font-mono shrink-0">
            {selectedCount} / {items.length}
          </Badge>
        </div>
        <DialogDescription className="text-xs text-muted-foreground">
          Choose items, quality preset, and destination folder to queue downloads.
        </DialogDescription>
      </DialogHeader>

      {playlist.truncated && (
        <div className="rounded-md bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2 shrink-0">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>Playlist reached the item limit and may be truncated.</span>
        </div>
      )}

      <div className="space-y-3 flex flex-col">
        <div className="flex items-center justify-between gap-2 flex-wrap shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={toggleAll}
            disabled={isSubmitting}
            className="h-7 px-2 text-xs gap-1.5"
          >
            {allSelected ? (
              <CheckSquare className="w-3.5 h-3.5 text-primary" />
            ) : (
              <Square className="w-3.5 h-3.5 text-muted-foreground" />
            )}
            {allSelected ? "Select None" : "Select All"}
          </Button>
          <div className="flex items-center gap-2">
            <Label htmlFor="playlist-quality-preset" className="text-xs text-muted-foreground">
              Quality
            </Label>
            <select
              id="playlist-quality-preset"
              value={preset}
              onChange={(e) => setPreset(e.target.value as PlaylistQualityPreset)}
              disabled={isSubmitting}
              className="bg-background border border-border text-foreground text-xs rounded-md px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer"
            >
              <option value="best">Best Available</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
              <option value="audio">Audio Only</option>
            </select>
          </div>
        </div>

        <div className="rounded-lg border border-border bg-background/60 overflow-y-auto max-h-[200px] divide-y divide-border/50">
          {items.length > 0 ? (
            items.map((item) => {
              const checked = selectedIds.has(item.id);
              const duration = formatEntryDuration(item.duration);
              return (
                <label
                  key={item.id}
                  className="flex items-start gap-2.5 px-3 py-2 hover:bg-muted/40 cursor-pointer text-xs select-none"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isSubmitting}
                    onChange={() => toggleItem(item.id)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-medium text-foreground truncate" title={item.title}>
                        {item.title}
                      </p>
                      {duration && (
                        <span className="text-[10px] font-mono text-muted-foreground shrink-0">
                          {duration}
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] font-mono text-muted-foreground truncate" title={item.url}>
                      {item.url}
                    </p>
                  </div>
                </label>
              );
            })
          ) : (
            <p className="p-4 text-center text-xs text-muted-foreground">
              No valid HTTP/HTTPS entries found in this playlist.
            </p>
          )}
        </div>

        <div className="space-y-1 shrink-0">
          <Label
            htmlFor="playlist-savedir"
            className="text-muted-foreground text-xs font-medium uppercase tracking-wide"
          >
            Save Location
          </Label>
          <div className="flex gap-2">
            <Input
              id="playlist-savedir"
              value={saveDir}
              disabled={isSubmitting}
              onChange={(e) => setSaveDir(e.target.value)}
              placeholder="Default Downloads Folder"
              className="bg-background border-border text-foreground text-sm h-9"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isSubmitting}
              onClick={() => void handleBrowse()}
              className="shrink-0 h-9 px-3 text-xs"
            >
              <FolderOpen className="w-3.5 h-3.5 mr-1.5" />
              Browse
            </Button>
          </div>
          <DriveQuickPicker
            drives={drives}
            selectedPath={saveDir}
            fallbackDefaultDir={defaultDownloadDir}
            onSelect={(targetPath) => setSaveDir(targetPath)}
          />
        </div>

        {progressText && (
          <div className="rounded-md bg-primary/10 border border-primary/20 px-3 py-2 text-xs text-primary flex items-center gap-2 shrink-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>{progressText}</span>
          </div>
        )}

        {errors.length > 0 && (
          <div
            role="alert"
            className="rounded-md bg-destructive/10 border border-destructive/20 p-2.5 text-xs text-destructive space-y-1 max-h-24 overflow-y-auto shrink-0"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{errors.length} item(s) failed to queue:</span>
            </div>
            {errors.map((msg, i) => (
              <p key={i} className="text-[11px] pl-5 truncate" title={msg}>
                {msg}
              </p>
            ))}
          </div>
        )}
      </div>

      <DialogFooter className="flex items-center justify-between sm:justify-between border-t border-border pt-3 mt-1 shrink-0">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          disabled={isSubmitting}
          className="h-8 text-xs"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={selectedCount === 0 || isSubmitting}
          onClick={() => void handleQueueSelected()}
          className="h-8 text-xs font-medium gap-1.5"
        >
          {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {isSubmitting ? "Queueing..." : `Queue Selected (${selectedCount})`}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function PlaylistDownloadModal() {
  const stagedPlaylist = useAppStore((state) => state.stagedPlaylist);
  const clearStagedPlaylist = useAppStore((state) => state.clearStagedPlaylist);
  const [isSubmitting, setIsSubmitting] = useState(false);

  if (!stagedPlaylist) return null;

  return (
    <Dialog
      open={Boolean(stagedPlaylist)}
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          clearStagedPlaylist();
        }
      }}
    >
      <PlaylistDownloadDialogContent
        key={`${stagedPlaylist.title}-${stagedPlaylist.entries.length}`}
        playlist={stagedPlaylist}
        onClose={clearStagedPlaylist}
        onSubmittingChange={setIsSubmitting}
      />
    </Dialog>
  );
}
