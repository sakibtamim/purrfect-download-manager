"use client";

import type { ChangeEvent } from "react";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/downloadUiHelpers";
import type { YtDlpFormat } from "@/lib/ytdlpClient";
import { formatResolutionLabel } from "./confirmDownloadHelpers";

type AudioTrack = NonNullable<YtDlpFormat["audioTracks"]>[number];

interface ConfirmDownloadMediaOptionsProps {
  mediaFormats?: YtDlpFormat[];
  selectedFormatId: string;
  availableAudioTracks: AudioTrack[];
  selectedAudioUrls: string[];
  allAudioSelected: boolean;
  onFormatChange: (e: ChangeEvent<HTMLSelectElement>) => void;
  onToggleAudioTrack: (trackUrl: string) => void;
  onToggleAllAudioTracks: () => void;
}

export function ConfirmDownloadMediaOptions({
  mediaFormats,
  selectedFormatId,
  availableAudioTracks,
  selectedAudioUrls,
  allAudioSelected,
  onFormatChange,
  onToggleAudioTrack,
  onToggleAllAudioTracks,
}: ConfirmDownloadMediaOptionsProps) {
  return (
    <>
      {/* Quality / Resolution (for video/audio streams) */}
      {mediaFormats && mediaFormats.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="staged-quality" className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
              Quality / Resolution
            </Label>
            {availableAudioTracks.length === 1 && availableAudioTracks[0].language !== 'und' && (
              <Badge variant="outline" className="text-[10px] py-0 px-1.5 font-normal text-muted-foreground">
                Audio: {availableAudioTracks[0].label}
              </Badge>
            )}
          </div>
          <div className="relative">
            <select
              id="staged-quality"
              value={selectedFormatId}
              onChange={onFormatChange}
              className="w-full appearance-none bg-background border border-border text-foreground rounded-md px-3 py-1.5 pr-8 text-sm focus:ring-1 focus:ring-primary outline-none cursor-pointer h-9"
            >
              {mediaFormats.map(format => (
                <option key={format.format_id} value={format.format_id} className="bg-card text-foreground py-1">
                  {formatResolutionLabel(format)}
                </option>
              ))}
            </select>
            <ChevronDown className="w-4 h-4 text-muted-foreground absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        </div>
      )}

      {/* Audio Tracks (when multiple languages are available) */}
      {availableAudioTracks.length >= 2 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Label className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
                Audio Tracks
              </Label>
              <Badge variant="secondary" className="text-[10px] py-0 px-1.5 font-normal">
                {selectedAudioUrls.length} of {availableAudioTracks.length} selected
              </Badge>
            </div>
            <button
              type="button"
              onClick={onToggleAllAudioTracks}
              className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
            >
              {allAudioSelected ? "Default Only" : "All Languages"}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {availableAudioTracks.map((track) => {
              const isSelected = selectedAudioUrls.includes(track.url);
              const isLastSelected = isSelected && selectedAudioUrls.length <= 1;
              const sizeLabel = track.fileSize > 0 ? formatBytes(track.fileSize, 1) : null;
              return (
                <button
                  key={track.format_id || track.url}
                  type="button"
                  onClick={() => onToggleAudioTrack(track.url)}
                  aria-pressed={isSelected}
                  aria-disabled={isLastSelected || undefined}
                  title={isLastSelected ? "At least one audio track is required" : `${track.label} (${track.iso639_2})`}
                  className={cn(
                    "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors",
                    isLastSelected ? "cursor-not-allowed" : "cursor-pointer",
                    isSelected
                      ? "bg-primary/15 border-primary/40 text-primary font-semibold"
                      : "bg-muted/50 hover:bg-muted border-border/60 text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span
                    className={cn(
                      "inline-flex items-center justify-center w-3.5 h-3.5 rounded-sm border",
                      isSelected
                        ? "bg-primary border-primary text-primary-foreground"
                        : "border-muted-foreground/40"
                    )}
                  >
                    {isSelected && <Check className="w-2.5 h-2.5" />}
                  </span>
                  <span>{track.label}</span>
                  {track.isDefault && !track.isDubbed && (
                    <span className="text-[9px] uppercase tracking-wider px-1 py-0 rounded bg-primary/15 text-primary font-semibold">
                      Original
                    </span>
                  )}
                  {track.isDubbed && (
                    <span className="text-[9px] uppercase tracking-wider px-1 py-0 rounded bg-muted text-muted-foreground font-medium">
                      Dubbed
                    </span>
                  )}
                  {sizeLabel && (
                    <span className="text-[10px] opacity-75 font-normal">
                      • {sizeLabel}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
