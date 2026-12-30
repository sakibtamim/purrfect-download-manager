"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Link2, ShieldAlert } from "lucide-react";
import type { Aria2Download } from "@/lib/aria2Client";
import { formatInvokeError } from "@/lib/diagnostics";
import { getDownloadFileName } from "@/lib/downloadUiHelpers";
import { isSafeHttpUrl, sanitizeHeaderLines } from "@/lib/utils";
import { LOOPBACK_RANGE_PROXY_RE } from "@/store/slices/rangeProxyHelpers";
import { useAppStore } from "@/store";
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

export interface RefreshAddressDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  download: Aria2Download | null;
}

export function validateRefreshUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return "Please enter a download URL.";
  }
  if (!isSafeHttpUrl(trimmed)) {
    return "Only valid HTTP/HTTPS URLs are supported.";
  }
  if (LOOPBACK_RANGE_PROXY_RE.test(trimmed)) {
    return "Local range-proxy URLs cannot be used as a download address.";
  }
  return null;
}

export function parseHeaderTextarea(rawText: string): string[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return sanitizeHeaderLines(lines);
}

export function getDisplayHost(rawUrl: string | undefined): string | null {
  if (!rawUrl || !isSafeHttpUrl(rawUrl)) return null;
  try {
    return new URL(rawUrl).host;
  } catch {
    return null;
  }
}

export function isOriginChanged(
  previousUrl: string | undefined,
  nextUrl: string | undefined
): boolean {
  if (!previousUrl || !nextUrl || !isSafeHttpUrl(previousUrl) || !isSafeHttpUrl(nextUrl)) {
    return false;
  }
  try {
    return new URL(previousUrl).origin !== new URL(nextUrl).origin;
  } catch {
    return false;
  }
}

function resolveInitialUrl(
  download: Aria2Download,
  metadataDownloadUrl?: string
): string {
  const candidates = [
    metadataDownloadUrl,
    download.files?.[0]?.uris?.find(
      (u) => u.uri && u.uri !== "Unknown URL" && !LOOPBACK_RANGE_PROXY_RE.test(u.uri)
    )?.uri,
  ];
  return (
    candidates.find(
      (u): u is string =>
        Boolean(u && u !== "Unknown URL" && !LOOPBACK_RANGE_PROXY_RE.test(u) && isSafeHttpUrl(u))
    ) ?? ""
  );
}

function RefreshAddressDialogBody({
  download,
  initialUrl,
  onClose,
}: {
  download: Aria2Download;
  initialUrl: string;
  onClose: () => void;
}) {
  const refreshDownloadAddress = useAppStore((state) => state.refreshDownloadAddress);

  const [url, setUrl] = useState(initialUrl);
  const [showHeaders, setShowHeaders] = useState(false);
  const [headersText, setHeadersText] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileName = getDownloadFileName(download);
  const currentHost = getDisplayHost(initialUrl);
  const originChanged = isOriginChanged(initialUrl, url.trim());
  const urlInputId = `refresh-url-${download.gid}`;
  const headersInputId = `refresh-headers-${download.gid}`;
  const headersPanelId = `refresh-headers-panel-${download.gid}`;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const validationError = validateRefreshUrl(url);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    let parsedHeaders: string[] | undefined;
    if (headersText.trim()) {
      const sanitized = parseHeaderTextarea(headersText);
      if (sanitized.length === 0) {
        setErrorMessage(
          "No valid headers found. Use one 'Name: Value' header per line (blocked hop-by-hop headers like Host are ignored)."
        );
        return;
      }
      parsedHeaders = sanitized;
    }

    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      await refreshDownloadAddress(download.gid, url.trim(), parsedHeaders);
      onClose();
    } catch (err) {
      setErrorMessage(
        formatInvokeError(err, "Failed to refresh download address.")
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <DialogContent
      className="sm:max-w-lg max-h-[calc(100vh-2rem)] overflow-y-auto"
      onClick={(e) => e.stopPropagation()}
    >
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Link2 className="h-4 w-4 text-primary" />
          Refresh Download Address
        </DialogTitle>
        <DialogDescription>
          Replace an expired or rotated link while preserving your downloaded progress.
        </DialogDescription>
      </DialogHeader>

      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs space-y-1">
          <div className="font-medium text-foreground truncate" title={fileName}>
            {fileName}
          </div>
          <div className="flex items-center gap-2 text-muted-foreground">
            <span className="capitalize">Status: {download.status}</span>
            {currentHost && (
              <>
                <span className="opacity-40">•</span>
                <span className="font-mono truncate" title={currentHost}>
                  Host: {currentHost}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={urlInputId}>New Download URL</Label>
          <Input
            id={urlInputId}
            type="url"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              if (errorMessage) setErrorMessage(null);
            }}
            placeholder="https://example.com/file.zip"
            disabled={isSubmitting}
            autoFocus
            className="font-mono text-xs"
          />
          {initialUrl.includes("?") && initialUrl.length > 100 && (
            <p className="text-[11px] text-muted-foreground">
              Query parameters are preserved in the input; paste the full refreshed link.
            </p>
          )}
        </div>

        <div className="space-y-2">
          <button
            type="button"
            aria-expanded={showHeaders}
            aria-controls={headersPanelId}
            onClick={() => setShowHeaders((prev) => !prev)}
            className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            {showHeaders ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            Optional Headers / Cookies
          </button>

          {showHeaders && (
            <div id={headersPanelId} className="space-y-1.5">
              <Label htmlFor={headersInputId} className="sr-only">
                Custom request headers
              </Label>
              <textarea
                id={headersInputId}
                value={headersText}
                onChange={(e) => {
                  setHeadersText(e.target.value);
                  if (errorMessage) setErrorMessage(null);
                }}
                disabled={isSubmitting}
                rows={3}
                placeholder={"Referer: https://example.com/\nCookie: session=abc"}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              />
              <p className="text-[11px] text-muted-foreground">
                One <span className="font-mono">Name: Value</span> header per line.
                Existing Cookie and Authorization headers are stripped on origin change
                unless you explicitly enter new ones here.
              </p>
            </div>
          )}

          {originChanged && (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>
                Origin changed. Existing Cookie and Authorization headers will be stripped
                unless you explicitly enter new headers in the optional section{" "}
                {showHeaders ? "above" : "here"}.
              </span>
            </div>
          )}
        </div>

        {errorMessage && (
          <p
            role="alert"
            className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5"
          >
            {errorMessage}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button type="submit" disabled={isSubmitting}>
            {isSubmitting ? "Updating..." : "Refresh & Resume"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

export function RefreshAddressDialog({
  open,
  onOpenChange,
  download,
}: RefreshAddressDialogProps) {
  const metadata = useAppStore((state) =>
    download ? state.downloadMetadata[download.gid] : undefined
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && download && (
        <RefreshAddressDialogBody
          key={download.gid}
          download={download}
          initialUrl={resolveInitialUrl(download, metadata?.downloadUrl)}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Dialog>
  );
}
