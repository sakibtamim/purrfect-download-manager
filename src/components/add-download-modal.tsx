"use client";

import { useState, useEffect, useMemo } from "react";
import { ChevronDown, AlertCircle, Film, ListVideo, Loader2, Upload, List } from "lucide-react";
import { useAppStore } from "@/store";
import { isTauri } from "@/lib/platform";
import { ytdlpClient } from "@/lib/ytdlpClient";
import {
  parsePlainTextUrls,
  parseQueueFileContent,
  type QueueFileContent,
} from "@/lib/queueImportExport";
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
import {
  type ChecksumAlgorithm,
  type DetectedChecksum,
  isMediaPageUrl,
  isPlaylistLikeUrl,
  isSafeHttpUrl,
  validateChecksum,
} from "@/lib/utils";

type AddDownloadMode = "single" | "multi";

export function AddDownloadModal() {
  const open = useAppStore((state) => state.isAddDownloadOpen);
  const setOpen = useAppStore((state) => state.setAddDownloadOpen);
  const addDownload = useAppStore((state) => state.addDownload);
  const stageDownload = useAppStore((state) => state.stageDownload);
  const stageBatch = useAppStore((state) => state.stageBatch);
  const stagePlaylist = useAppStore((state) => state.stagePlaylist);

  const [mode, setMode] = useState<AddDownloadMode>("single");
  const [url, setUrl] = useState("");
  const [multiUrlText, setMultiUrlText] = useState("");
  const [checksumDigest, setChecksumDigest] = useState("");
  const [checksumAlgorithm, setChecksumAlgorithm] = useState<ChecksumAlgorithm>("sha256");
  const [formError, setFormError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [isExtractingPlaylist, setIsExtractingPlaylist] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const looksLikeMedia = mode === "single" && isMediaPageUrl(url);
  const looksLikePlaylist = mode === "single" && isPlaylistLikeUrl(url);

  const parsedMulti = useMemo(() => parsePlainTextUrls(multiUrlText), [multiUrlText]);

  useEffect(() => {
    let isMounted = true;
    let unlistenFn: (() => void) | undefined;

    if (isTauri()) {
      import("@tauri-apps/api/event")
        .then(({ listen }) => {
          if (!isMounted) return;
          listen("tray-new-download", () => {
            useAppStore.getState().setAddDownloadOpen(true);
          })
            .then((f) => {
              if (isMounted) {
                unlistenFn = f;
              } else {
                f();
              }
            })
            .catch(console.warn);
        })
        .catch(console.warn);

      import("@tauri-apps/api/core")
        .then(({ invoke }) => {
          if (!isMounted) return;
          invoke<string | null>("take_pending_startup_action")
            .then((action) => {
              if (isMounted && action === "new") {
                useAppStore.getState().setAddDownloadOpen(true);
              }
            })
            .catch((err) => {
              console.debug("take_pending_startup_action unavailable:", err);
            });
        })
        .catch(console.warn);
    }

    return () => {
      isMounted = false;
      if (unlistenFn) unlistenFn();
    };
  }, []);

  const isBusy = isSubmitting || isExtracting || isExtractingPlaylist || isImporting;

  const resetForm = () => {
    setMode("single");
    setUrl("");
    setMultiUrlText("");
    setChecksumDigest("");
    setChecksumAlgorithm("sha256");
    setFormError("");
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isBusy) return;
    setOpen(nextOpen);
    if (!nextOpen) {
      resetForm();
    }
  };

  const handleImportFile = async () => {
    if (!isTauri()) {
      setFormError("Queue file import is only available in the desktop app.");
      return;
    }
    setIsImporting(true);
    setFormError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const file = await invoke<QueueFileContent | null>("import_queue_file");
      if (!file) return;

      const parsed = parseQueueFileContent(file.name, file.content);
      if (parsed.items.length === 0) {
        setFormError(
          `No valid HTTP/HTTPS URLs found in ${file.name}${parsed.rejectedCount > 0 ? ` (${parsed.rejectedCount} rejected).` : "."}`
        );
        return;
      }

      stageBatch({ urls: parsed.items });
      resetForm();
      setOpen(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsImporting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (mode === "multi") {
      if (parsedMulti.items.length === 0) {
        setFormError(
          parsedMulti.rejectedCount > 0
            ? `All ${parsedMulti.rejectedCount} entr${parsedMulti.rejectedCount === 1 ? "y was" : "ies were"} invalid. Only HTTP/HTTPS URLs are supported.`
            : "Please paste at least one HTTP/HTTPS URL."
        );
        return;
      }
      stageBatch({ urls: parsedMulti.items });
      resetForm();
      setOpen(false);
      return;
    }

    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setFormError("Please enter a download URL.");
      return;
    }
    if (!isSafeHttpUrl(trimmedUrl)) {
      setFormError("Only HTTP and HTTPS URLs are supported.");
      return;
    }

    const trimmedDigest = checksumDigest.trim();
    let checksum: DetectedChecksum | undefined;
    if (trimmedDigest) {
      const candidate: DetectedChecksum = {
        algorithm: checksumAlgorithm,
        digest: trimmedDigest,
        source: "manual",
      };
      if (!validateChecksum(candidate)) {
        setFormError(
          `Invalid ${checksumAlgorithm.toUpperCase()} checksum. Check the length and hex format of your hash.`
        );
        return;
      }
      checksum = candidate;
    }

    setIsSubmitting(true);
    setFormError("");
    try {
      await addDownload(trimmedUrl, [], undefined, undefined, undefined, checksum);
      resetForm();
      setOpen(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Failed to add download.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleExtractMedia = async () => {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setFormError("Please enter a media page URL.");
      return;
    }
    if (!isSafeHttpUrl(trimmedUrl)) {
      setFormError("Only HTTP and HTTPS URLs are supported.");
      return;
    }

    setIsExtracting(true);
    setFormError("");
    try {
      const info = await ytdlpClient.extractVideoInfo(trimmedUrl);
      const topFormat = info.formats?.[0];
      const safeFilename = info.title
        ? `${info.title}.${topFormat?.ext || info.ext || "mp4"}`
        : undefined;
      await stageDownload({
        url: topFormat?.url || info.url || trimmedUrl,
        sourceUrl: trimmedUrl,
        headers: [],
        filename: safeFilename,
        fileSize: info.fileSize || topFormat?.fileSize || undefined,
        mediaFormats: info.formats,
        ...(info.subtitles?.length ? { subtitles: info.subtitles } : {}),
        ...(info.hasChapters ? { hasChapters: true } : {}),
        ...(info.thumbnail ? { thumbnail: info.thumbnail } : {}),
      });
      resetForm();
      setOpen(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Failed to extract media info.");
    } finally {
      setIsExtracting(false);
    }
  };

  const handleExtractPlaylist = async () => {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setFormError("Please enter a playlist URL.");
      return;
    }
    if (!isSafeHttpUrl(trimmedUrl)) {
      setFormError("Only HTTP and HTTPS URLs are supported.");
      return;
    }

    setIsExtractingPlaylist(true);
    setFormError("");
    try {
      const playlist = await ytdlpClient.extractPlaylistInfo(trimmedUrl);
      stagePlaylist(playlist);
      resetForm();
      setOpen(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Failed to extract playlist info.");
    } finally {
      setIsExtractingPlaylist(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-106.25 bg-card border-border text-foreground">
        <DialogHeader>
          <DialogTitle>Add New Download</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {mode === "single"
              ? "Paste a file URL to download directly, or extract streams from a media page."
              : "Paste one URL per line (# comments ignored) or import a .txt/.json queue file."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-1 p-1 rounded-md bg-muted/60 border border-border">
          <button
            type="button"
            onClick={() => {
              setMode("single");
              setFormError("");
            }}
            className={`flex-1 text-xs font-medium py-1.5 px-2 rounded transition-colors ${
              mode === "single"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Single URL
          </button>
          <button
            type="button"
            onClick={() => {
              if (mode === "single" && url.trim() && !multiUrlText.trim()) {
                setMultiUrlText(url);
              }
              setMode("multi");
              setFormError("");
            }}
            className={`flex-1 text-xs font-medium py-1.5 px-2 rounded transition-colors inline-flex items-center justify-center gap-1.5 ${
              mode === "multi"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <List className="w-3.5 h-3.5" />
            Multiple URLs
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="grid gap-4 py-3">
            {mode === "single" ? (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="add-download-url" className="text-xs font-medium text-muted-foreground">
                    Download URL
                  </Label>
                  <Input
                    id="add-download-url"
                    type="url"
                    placeholder="https://example.com/file.zip"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      if (formError) setFormError("");
                    }}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData("text");
                      if (pasted && /\r?\n/.test(pasted.trim())) {
                        e.preventDefault();
                        setMultiUrlText(pasted);
                        setMode("multi");
                        setFormError("");
                      }
                    }}
                    className="bg-background border-border focus-visible:ring-primary"
                    required
                    autoFocus
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="add-download-checksum" className="text-xs font-medium text-muted-foreground">
                    Expected Checksum (Optional)
                  </Label>
                  <div className="flex gap-2">
                    <div className="relative shrink-0">
                      <select
                        value={checksumAlgorithm}
                        onChange={(e) => {
                          setChecksumAlgorithm(e.target.value as ChecksumAlgorithm);
                          if (formError) setFormError("");
                        }}
                        aria-label="Checksum algorithm"
                        className="appearance-none bg-card border border-border text-foreground text-sm rounded-md pl-3 pr-8 py-2 focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer"
                      >
                        <option value="md5" className="bg-card text-foreground">MD5</option>
                        <option value="sha1" className="bg-card text-foreground">SHA-1</option>
                        <option value="sha224" className="bg-card text-foreground">SHA-224</option>
                        <option value="sha256" className="bg-card text-foreground">SHA-256</option>
                        <option value="sha384" className="bg-card text-foreground">SHA-384</option>
                        <option value="sha512" className="bg-card text-foreground">SHA-512</option>
                      </select>
                      <ChevronDown className="w-3.5 h-3.5 text-muted-foreground absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>
                    <Input
                      id="add-download-checksum"
                      type="text"
                      placeholder="Expected hash digest"
                      value={checksumDigest}
                      onChange={(e) => {
                        setChecksumDigest(e.target.value);
                        if (formError) setFormError("");
                      }}
                      className="bg-background border-border focus-visible:ring-primary font-mono text-sm flex-1"
                    />
                  </div>
                </div>
              </>
            ) : (
              <div className="grid gap-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="add-download-multi-urls" className="text-xs font-medium text-muted-foreground">
                    URL List
                  </Label>
                  <span className="text-[11px] font-mono text-muted-foreground">
                    {parsedMulti.items.length} valid
                    {parsedMulti.rejectedCount > 0 && (
                      <span className="text-amber-600 dark:text-amber-400">
                        {" "}· {parsedMulti.rejectedCount} rejected
                      </span>
                    )}
                  </span>
                </div>
                <textarea
                  id="add-download-multi-urls"
                  rows={5}
                  placeholder={"https://example.com/file1.zip\nhttps://example.com/file2.iso\n# Comments start with #"}
                  value={multiUrlText}
                  onChange={(e) => {
                    setMultiUrlText(e.target.value);
                    if (formError) setFormError("");
                  }}
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-primary resize-y min-h-[110px]"
                  autoFocus
                />
              </div>
            )}

            {formError && (
              <p role="alert" className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5 flex items-start gap-2">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{formError}</span>
              </p>
            )}
          </div>
          <DialogFooter className="gap-2 sm:justify-between flex-wrap">
            {mode === "single" ? (
              <div className="flex items-center gap-2 flex-wrap">
                <Button
                  type="button"
                  variant={looksLikeMedia ? "default" : "outline"}
                  onClick={() => void handleExtractMedia()}
                  disabled={isBusy || !url.trim()}
                  className="gap-1.5"
                >
                  {isExtracting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Film className="w-3.5 h-3.5" />
                  )}
                  {isExtracting ? "Extracting..." : "Extract Media"}
                </Button>
                {looksLikePlaylist && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => void handleExtractPlaylist()}
                    disabled={isBusy || !url.trim()}
                    className="gap-1.5"
                  >
                    {isExtractingPlaylist ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ListVideo className="w-3.5 h-3.5" />
                    )}
                    {isExtractingPlaylist ? "Loading..." : "Extract Playlist"}
                  </Button>
                )}
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleImportFile()}
                disabled={isBusy}
                className="gap-1.5"
              >
                {isImporting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Upload className="w-3.5 h-3.5" />
                )}
                {isImporting ? "Importing..." : "Import File"}
              </Button>
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={isBusy}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant={looksLikeMedia ? "outline" : "default"}
                disabled={isBusy || (mode === "multi" && parsedMulti.items.length === 0)}
              >
                {mode === "multi"
                  ? `Stage Batch (${parsedMulti.items.length})`
                  : isSubmitting
                    ? "Starting..."
                    : "Start Download"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
