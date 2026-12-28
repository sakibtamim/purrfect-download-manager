"use client";

import { useState, useEffect } from "react";
import { ChevronDown, AlertCircle, Film, Loader2 } from "lucide-react";
import { useAppStore } from "@/store";
import { isTauri } from "@/lib/platform";
import { ytdlpClient } from "@/lib/ytdlpClient";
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
  isSafeHttpUrl,
  validateChecksum,
} from "@/lib/utils";

export function AddDownloadModal() {
  const open = useAppStore((state) => state.isAddDownloadOpen);
  const setOpen = useAppStore((state) => state.setAddDownloadOpen);
  const addDownload = useAppStore((state) => state.addDownload);
  const stageDownload = useAppStore((state) => state.stageDownload);

  const [url, setUrl] = useState("");
  const [checksumDigest, setChecksumDigest] = useState("");
  const [checksumAlgorithm, setChecksumAlgorithm] = useState<ChecksumAlgorithm>("sha256");
  const [formError, setFormError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const looksLikeMedia = isMediaPageUrl(url);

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

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setFormError("");
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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
      setUrl("");
      setChecksumDigest("");
      setChecksumAlgorithm("sha256");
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
      });
      setUrl("");
      setChecksumDigest("");
      setChecksumAlgorithm("sha256");
      setOpen(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Failed to extract media info.");
    } finally {
      setIsExtracting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-106.25 bg-card border-border text-foreground">
        <DialogHeader>
          <DialogTitle>Add New Download</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            Paste a file URL to download directly, or extract streams from a media page.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="grid gap-4 py-4">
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
            {formError && (
              <p role="alert" className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5 flex items-start gap-2">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{formError}</span>
              </p>
            )}
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              type="button"
              variant={looksLikeMedia ? "default" : "outline"}
              onClick={() => void handleExtractMedia()}
              disabled={isSubmitting || isExtracting || !url.trim()}
              className="gap-1.5"
            >
              {isExtracting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Film className="w-3.5 h-3.5" />
              )}
              {isExtracting ? "Extracting..." : "Extract Media"}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={isSubmitting || isExtracting}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant={looksLikeMedia ? "outline" : "default"}
                disabled={isSubmitting || isExtracting}
              >
                {isSubmitting ? "Starting..." : "Start Download"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
