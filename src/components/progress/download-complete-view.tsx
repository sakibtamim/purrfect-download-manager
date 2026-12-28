"use client";

import { useState, useEffect, useRef } from "react";
import { CheckCircle2, Copy, Check, ExternalLink, FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  copyTextToClipboard,
  formatBytes,
  openDownloadFile,
  revealDownloadInFolder,
} from "@/lib/downloadUiHelpers";

export interface DownloadCompleteViewProps {
  address: string;
  savedPath: string;
  dir: string;
  totalBytes: number;
  dontShowAgain: boolean;
  onToggleDontShowAgain: (checked: boolean) => void;
  onClose: () => void;
}

export function DownloadCompleteView({
  address,
  savedPath,
  dir,
  totalBytes,
  dontShowAgain,
  onToggleDontShowAgain,
  onClose,
}: DownloadCompleteViewProps) {
  const [copiedAddress, setCopiedAddress] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const addressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (addressTimerRef.current) clearTimeout(addressTimerRef.current);
      if (pathTimerRef.current) clearTimeout(pathTimerRef.current);
    };
  }, []);

  const handleCopyAddress = () => {
    if (!address || address === "Unknown URL") return;
    void copyTextToClipboard(address).then((ok) => {
      if (!ok) return;
      if (addressTimerRef.current) clearTimeout(addressTimerRef.current);
      setCopiedAddress(true);
      addressTimerRef.current = setTimeout(() => setCopiedAddress(false), 1800);
    });
  };

  const handleCopyPath = () => {
    if (!savedPath) return;
    void copyTextToClipboard(savedPath).then((ok) => {
      if (!ok) return;
      if (pathTimerRef.current) clearTimeout(pathTimerRef.current);
      setCopiedPath(true);
      pathTimerRef.current = setTimeout(() => setCopiedPath(false), 1800);
    });
  };

  const exactBytes = Math.max(0, Math.round(totalBytes));
  const sizeLabel =
    exactBytes > 0
      ? `Downloaded ${formatBytes(exactBytes)} (${exactBytes.toLocaleString()} Bytes)`
      : "Download finished";

  return (
    <div className="h-screen flex flex-col justify-between bg-background text-foreground px-4 py-3.5 select-none overflow-hidden">
      <div className="space-y-3 min-w-0">
        {/* Heading */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-primary/15 border border-primary/30 flex items-center justify-center text-primary shrink-0">
            <CheckCircle2 className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-foreground leading-tight">
              Download complete
            </h1>
            <p className="text-[11px] font-mono text-muted-foreground mt-0.5 truncate" title={sizeLabel}>
              {sizeLabel}
            </p>
          </div>
        </div>

        {/* Read-only Address */}
        <div className="space-y-1">
          <Label htmlFor="complete-address" className="text-[11px] text-muted-foreground">
            Address
          </Label>
          <div className="flex items-center gap-1.5">
            <Input
              id="complete-address"
              readOnly
              value={address}
              className="h-8 text-xs font-mono bg-card/70 border-border text-foreground/90 flex-1 select-all"
            />
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              onClick={handleCopyAddress}
              disabled={!address || address === "Unknown URL"}
              aria-label="Copy address"
              title="Copy address"
              className="h-8 w-8 shrink-0"
            >
              {copiedAddress ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            </Button>
          </div>
        </div>

        {/* Read-only Saved As */}
        <div className="space-y-1">
          <Label htmlFor="complete-saved-as" className="text-[11px] text-muted-foreground">
            The file saved as
          </Label>
          <div className="flex items-center gap-1.5">
            <Input
              id="complete-saved-as"
              readOnly
              value={savedPath || dir || "Unknown path"}
              className="h-8 text-xs font-mono bg-card/70 border-border text-foreground/90 flex-1 select-all"
            />
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              onClick={handleCopyPath}
              disabled={!savedPath}
              aria-label="Copy file path"
              title="Copy file path"
              className="h-8 w-8 shrink-0"
            >
              {copiedPath ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            </Button>
          </div>
        </div>
      </div>

      {/* Footer Actions + Don't show again */}
      <div className="pt-3 border-t border-border/60 flex items-center justify-between gap-2 shrink-0">
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer select-none min-w-0">
          <input
            type="checkbox"
            checked={dontShowAgain}
            onChange={(e) => onToggleDontShowAgain(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer shrink-0"
          />
          <span className="truncate">Don&apos;t show this dialog again</span>
        </label>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            type="button"
            size="sm"
            disabled={!savedPath}
            onClick={() => savedPath && void openDownloadFile(savedPath)}
            className="h-8 px-3 text-xs gap-1"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            Open
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void revealDownloadInFolder(savedPath || undefined, dir)}
            className="h-8 px-3 text-xs gap-1"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            Open folder
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="h-8 px-3 text-xs"
          >
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
