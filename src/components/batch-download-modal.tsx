"use client";

import { useState, useEffect, useMemo } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, AlertCircle, CheckSquare, Square } from "lucide-react";
import { useAppStore } from "@/store";
import { formatInvokeError } from "@/lib/diagnostics";
import type { BatchDownloadPayload } from "@/store/types";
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
import {
  decodeFilename,
  isSafeHttpUrl,
  sanitizeHeaderLines,
  type SystemDrive,
} from "@/lib/utils";

function deriveBatchFilename(url: string, explicitFilename?: string): string {
  if (explicitFilename && explicitFilename.trim()) {
    return decodeFilename(explicitFilename.trim());
  }
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    if (segment) {
      return decodeFilename(segment);
    }
  } catch {
    // Fall back to hostname/default label below
  }
  return "download";
}

function getHttpOrigin(rawUrl?: string): string | undefined {
  if (!rawUrl || !isSafeHttpUrl(rawUrl)) return undefined;
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return undefined;
  }
}

export function buildBatchItemHeaders(
  payload: BatchDownloadPayload,
  item: { url: string; cookies?: string }
): string[] {
  const raw: string[] = [];
  const safeReferrer =
    payload.referrer && isSafeHttpUrl(payload.referrer) ? payload.referrer.trim() : undefined;
  const itemCookies =
    typeof item.cookies === "string" ? item.cookies.replace(/[\x00-\x1f\x7f]/g, "").trim() : "";
  if (itemCookies) {
    raw.push(`Cookie: ${itemCookies}`);
  } else if (typeof payload.cookies === "string") {
    const pageCookies = payload.cookies.replace(/[\x00-\x1f\x7f]/g, "").trim();
    const pageOrigin = getHttpOrigin(payload.pageUrl);
    const itemOrigin = getHttpOrigin(item.url);
    if (pageCookies && pageOrigin && itemOrigin && itemOrigin === pageOrigin) {
      raw.push(`Cookie: ${pageCookies}`);
    }
  }
  if (safeReferrer) raw.push(`Referer: ${safeReferrer}`);
  if (payload.userAgent) raw.push(`User-Agent: ${payload.userAgent}`);
  return sanitizeHeaderLines(raw);
}

interface BatchDownloadDialogContentProps {
  payload: BatchDownloadPayload;
  onClose: () => void;
}

function BatchDownloadDialogContent({ payload, onClose }: BatchDownloadDialogContentProps) {
  const addDownload = useAppStore((state) => state.addDownload);
  const defaultDownloadDir = useAppStore((state) => state.defaultDownloadDir);

  const items = useMemo(
    () =>
      payload.urls
        .filter((entry) => entry && typeof entry.url === "string" && isSafeHttpUrl(entry.url))
        .map((entry, idx) => ({
          id: `${idx}-${entry.url}`,
          url: entry.url.trim(),
          filename: deriveBatchFilename(entry.url.trim(), entry.filename),
          cookies: typeof entry.cookies === "string" ? entry.cookies : undefined,
        })),
    [payload.urls]
  );

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(items.map((i) => i.id)));
  const [saveDir, setSaveDir] = useState<string>("");
  const [drives, setDrives] = useState<SystemDrive[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    loadSystemDrives()
      .then((res) => {
        if (active && res.length > 0) setDrives(res);
      })
      .catch((err) => {
        console.warn("Failed to load drives for batch modal:", err);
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

  const handleConfirm = async () => {
    const selectedItems = items.filter((item) => selectedIds.has(item.id));
    if (selectedItems.length === 0 || isSubmitting) return;

    setIsSubmitting(true);
    setErrors([]);
    const sourceUrl =
      payload.pageUrl && isSafeHttpUrl(payload.pageUrl)
        ? payload.pageUrl.trim()
        : payload.referrer && isSafeHttpUrl(payload.referrer)
          ? payload.referrer.trim()
          : undefined;
    const skipProgressWindow = selectedItems.length > 3;

    const results = await Promise.allSettled(
      selectedItems.map((item) =>
        addDownload(
          item.url,
          buildBatchItemHeaders(payload, item),
          saveDir || undefined,
          item.filename,
          undefined,
          undefined,
          sourceUrl,
          undefined,
          undefined,
          { skipProgressWindow }
        )
      )
    );

    const failureMessages: string[] = [];
    const failedIds = new Set<string>();
    results.forEach((res, idx) => {
      if (res.status === "rejected") {
        const failedItem = selectedItems[idx];
        failedIds.add(failedItem.id);
        const reason = formatInvokeError(res.reason, "Failed to queue download");
        failureMessages.push(`${failedItem.filename}: ${reason}`);
      }
    });

    setIsSubmitting(false);
    if (failureMessages.length === 0) {
      onClose();
      return;
    }

    setSelectedIds(failedIds);
    setErrors(failureMessages);
  };

  return (
    <DialogContent className="sm:max-w-[540px] max-h-[90vh] flex flex-col bg-card border-border text-foreground p-5 gap-3.5 overflow-hidden">
      <DialogHeader className="space-y-1 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-base font-semibold">Batch Download</DialogTitle>
          <Badge variant="secondary" className="text-xs font-mono">
            {selectedCount} / {items.length}
          </Badge>
        </div>
        <DialogDescription className="text-xs text-muted-foreground">
          Select the links to queue and choose a destination folder.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3 min-h-0 flex-1 flex flex-col">
        <div className="flex items-center justify-between shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={toggleAll}
            className="h-7 px-2 text-xs gap-1.5"
          >
            {allSelected ? (
              <CheckSquare className="w-3.5 h-3.5 text-primary" />
            ) : (
              <Square className="w-3.5 h-3.5 text-muted-foreground" />
            )}
            {allSelected ? "Select None" : "Select All"}
          </Button>
          {items.length > 3 && (
            <span className="text-[11px] text-muted-foreground">
              Progress popups suppressed for batches over 3 items
            </span>
          )}
        </div>

        <div className="rounded-lg border border-border bg-background/60 overflow-y-auto max-h-[240px] divide-y divide-border/50">
          {items.length > 0 ? (
            items.map((item) => {
              const checked = selectedIds.has(item.id);
              return (
                <label
                  key={item.id}
                  className="flex items-start gap-2.5 px-3 py-2 hover:bg-muted/40 cursor-pointer text-xs select-none"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleItem(item.id)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-foreground truncate" title={item.filename}>
                      {item.filename}
                    </p>
                    <p className="text-[10px] font-mono text-muted-foreground truncate" title={item.url}>
                      {item.url}
                    </p>
                  </div>
                </label>
              );
            })
          ) : (
            <p className="p-4 text-center text-xs text-muted-foreground">
              No valid HTTP/HTTPS download links in this batch.
            </p>
          )}
        </div>

        <div className="space-y-1 shrink-0">
          <Label htmlFor="batch-savedir" className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
            Save Location
          </Label>
          <div className="flex gap-2">
            <Input
              id="batch-savedir"
              value={saveDir}
              onChange={(e) => setSaveDir(e.target.value)}
              placeholder="Default Downloads Folder"
              className="bg-background border-border text-foreground text-sm h-9"
            />
            <Button variant="outline" size="sm" onClick={() => void handleBrowse()} className="shrink-0 h-9 px-3 text-xs">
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
        <Button variant="ghost" size="sm" onClick={onClose} disabled={isSubmitting} className="h-8 text-xs">
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={selectedCount === 0 || isSubmitting}
          onClick={() => void handleConfirm()}
          className="h-8 text-xs font-medium"
        >
          {isSubmitting ? "Queueing..." : `Download Selected (${selectedCount})`}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function BatchDownloadModal() {
  const stagedBatch = useAppStore((state) => state.stagedBatch);
  const clearStagedBatch = useAppStore((state) => state.clearStagedBatch);

  if (!stagedBatch) return null;

  return (
    <Dialog open={Boolean(stagedBatch)} onOpenChange={(open) => !open && clearStagedBatch()}>
      <BatchDownloadDialogContent
        key={`${stagedBatch.pageUrl || ""}-${stagedBatch.urls.length}`}
        payload={stagedBatch}
        onClose={clearStagedBatch}
      />
    </Dialog>
  );
}
