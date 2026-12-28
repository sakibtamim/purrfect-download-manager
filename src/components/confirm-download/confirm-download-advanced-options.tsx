"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";
import type { ChecksumAlgorithm } from "@/lib/utils";

interface ConfirmDownloadAdvancedOptionsProps {
  isOpen: boolean;
  onToggle: () => void;
  sourceUrlLabel: "Source Page" | "Direct Stream";
  displayUrl: string;
  checksumAlgorithm: ChecksumAlgorithm;
  checksumDigest: string;
  checksumSource: string;
  onChecksumAlgorithmChange: (algorithm: ChecksumAlgorithm) => void;
  onChecksumDigestChange: (digest: string) => void;
}

export function ConfirmDownloadAdvancedOptions({
  isOpen,
  onToggle,
  sourceUrlLabel,
  displayUrl,
  checksumAlgorithm,
  checksumDigest,
  checksumSource,
  onChecksumAlgorithmChange,
  onChecksumDigestChange,
}: ConfirmDownloadAdvancedOptionsProps) {
  return (
    <div className="border-t border-border/60 pt-2">
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors w-full text-left py-1"
        aria-expanded={isOpen}
      >
        {isOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
        <span>Advanced Options (Checksum, Source URL)</span>
        {checksumDigest && (
          <Badge variant="outline" className="ml-auto text-[10px] py-0 h-4 text-emerald-500 bg-emerald-500/10 border-emerald-500/20 font-normal">
            Checksum set
          </Badge>
        )}
      </button>

      {isOpen && (
        <div className="space-y-3 pt-2.5 pl-5">
          {/* Source URL */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label htmlFor="staged-source-url" className="text-muted-foreground text-[11px] uppercase tracking-wide">
                Source URL
              </Label>
              <Badge variant="outline" className="text-[10px] py-0 h-4 font-normal text-muted-foreground">
                {sourceUrlLabel}
              </Badge>
            </div>
            <div
              id="staged-source-url"
              className="text-xs font-mono break-all bg-background/80 p-2 rounded border border-border max-h-16 overflow-y-auto select-all text-muted-foreground"
              title={displayUrl}
            >
              {displayUrl}
            </div>
          </div>

          {/* Checksum */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label htmlFor="staged-checksum" className="text-muted-foreground text-[11px] uppercase tracking-wide">
                Checksum (Hash)
              </Label>
              {checksumSource && checksumSource !== "manual" && (
                <Badge variant="outline" className="text-emerald-500 bg-emerald-500/10 border-emerald-500/20 text-[10px] py-0 h-4">
                  <CheckCircle2 className="w-3 h-3 mr-1" /> Auto-Detected
                </Badge>
              )}
            </div>
            <div className="flex gap-2">
              <div className="relative shrink-0">
                <select
                  value={checksumAlgorithm}
                  onChange={e => onChecksumAlgorithmChange(e.target.value as ChecksumAlgorithm)}
                  aria-label="Checksum algorithm"
                  className="appearance-none bg-background border border-border text-foreground text-xs rounded-md pl-2.5 pr-7 py-1.5 h-8 focus:outline-none focus:ring-1 focus:ring-primary cursor-pointer"
                >
                  <option value="md5">MD5</option>
                  <option value="sha1">SHA-1</option>
                  <option value="sha224">SHA-224</option>
                  <option value="sha256">SHA-256</option>
                  <option value="sha384">SHA-384</option>
                  <option value="sha512">SHA-512</option>
                </select>
                <ChevronDown className="w-3 h-3 text-muted-foreground absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
              <Input
                id="staged-checksum"
                value={checksumDigest}
                onChange={(e) => onChecksumDigestChange(e.target.value)}
                placeholder="Expected hash digest..."
                className="bg-background border-border text-foreground font-mono text-xs flex-1 h-8"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
