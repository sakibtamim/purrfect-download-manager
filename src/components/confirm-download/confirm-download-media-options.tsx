"use client";

import { useState, type ChangeEvent } from "react";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/downloadUiHelpers";
import type { YtDlpFormat, YtDlpSubtitleTrack } from "@/lib/ytdlpClient";
import type { SubtitleMode } from "@/store/types";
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
  availableSubtitles?: YtDlpSubtitleTrack[];
  selectedSubtitleLangs?: string[];
  subtitleMode?: SubtitleMode;
  canEmbedSubtitles?: boolean;
  onToggleSubtitle?: (lang: string) => void;
  onSubtitleModeChange?: (mode: SubtitleMode) => void;
  showEmbedChapters?: boolean;
  embedChapters?: boolean;
  onToggleEmbedChapters?: (checked: boolean) => void;
  showEmbedThumbnail?: boolean;
  embedThumbnail?: boolean;
  onToggleEmbedThumbnail?: (checked: boolean) => void;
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
  availableSubtitles = [],
  selectedSubtitleLangs = [],
  subtitleMode = "sidecar",
  canEmbedSubtitles = true,
  onToggleSubtitle,
  onSubtitleModeChange,
  showEmbedChapters = false,
  embedChapters = false,
  onToggleEmbedChapters,
  showEmbedThumbnail = false,
  embedThumbnail = false,
  onToggleEmbedThumbnail,
}: ConfirmDownloadMediaOptionsProps) {
  const [subsExpanded, setSubsExpanded] = useState(false);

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

      {/* Subtitles (collapsible) */}
      {availableSubtitles.length > 0 && (
        <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
          <button
            type="button"
            onClick={() => setSubsExpanded((prev) => !prev)}
            aria-expanded={subsExpanded}
            className="w-full flex items-center justify-between gap-2 cursor-pointer text-left"
          >
            <div className="flex items-center gap-1.5">
              {subsExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
              )}
              <span className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
                Subtitles
              </span>
              <Badge variant="secondary" className="text-[10px] py-0 px-1.5 font-normal">
                {selectedSubtitleLangs.length > 0
                  ? `${selectedSubtitleLangs.length} selected`
                  : `${availableSubtitles.length} available`}
              </Badge>
            </div>
            {selectedSubtitleLangs.length > 0 && (
              <span className="text-[10px] text-primary font-medium">
                {subtitleMode === "embed" ? "Embed" : "Separate file"}
              </span>
            )}
          </button>

          {subsExpanded && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center gap-1 rounded-md bg-muted/60 border border-border/60 p-0.5 w-fit">
                <button
                  type="button"
                  onClick={() => onSubtitleModeChange?.("sidecar")}
                  aria-pressed={subtitleMode === "sidecar"}
                  className={cn(
                    "text-[10px] px-2 py-0.5 rounded font-medium cursor-pointer transition-colors",
                    subtitleMode === "sidecar"
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Separate .srt/.vtt file
                </button>
                <button
                  type="button"
                  onClick={() => canEmbedSubtitles && onSubtitleModeChange?.("embed")}
                  disabled={!canEmbedSubtitles}
                  aria-pressed={canEmbedSubtitles && subtitleMode === "embed"}
                  title={!canEmbedSubtitles ? "Embed is available for multi-track video downloads" : undefined}
                  className={cn(
                    "text-[10px] px-2 py-0.5 rounded font-medium transition-colors",
                    !canEmbedSubtitles
                      ? "text-muted-foreground/50 cursor-not-allowed"
                      : subtitleMode === "embed"
                        ? "bg-background text-foreground shadow-sm cursor-pointer"
                        : "text-muted-foreground hover:text-foreground cursor-pointer"
                  )}
                >
                  Embed in video
                </button>
              </div>
              {!canEmbedSubtitles && (
                <p className="text-[10px] text-muted-foreground">
                  Embed is available for adaptive/muxed streams.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-1.5 max-h-28 overflow-y-auto pr-1">
                {availableSubtitles.map((sub) => {
                  const isSelected = selectedSubtitleLangs.includes(sub.lang);
                  return (
                    <button
                      key={`${sub.lang}-${sub.isAuto ? "auto" : "manual"}`}
                      type="button"
                      onClick={() => onToggleSubtitle?.(sub.lang)}
                      aria-pressed={isSelected}
                      title={`${sub.label} (${sub.lang} • ${sub.ext.toUpperCase()})`}
                      className={cn(
                        "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer",
                        isSelected
                          ? "bg-primary/15 border-primary/40 text-primary font-semibold"
                          : "bg-muted/50 hover:bg-muted border-border/60 text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span
                        className={cn(
                          "inline-flex items-center justify-center w-3 h-3 rounded-sm border",
                          isSelected
                            ? "bg-primary border-primary text-primary-foreground"
                            : "border-muted-foreground/40"
                        )}
                      >
                        {isSelected && <Check className="w-2 h-2" />}
                      </span>
                      <span>{sub.label}</span>
                      {sub.isAuto && (
                        <span className="text-[9px] uppercase tracking-wider px-1 py-0 rounded bg-muted text-muted-foreground font-medium">
                          Auto
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Metadata Embedding (Chapters / Thumbnail) for yt-dlp/HLS/DASH streams */}
      {(showEmbedChapters || showEmbedThumbnail) && (
        <div className="flex flex-wrap items-center gap-3 pt-0.5">
          {showEmbedChapters && (
            <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={embedChapters}
                onChange={(e) => onToggleEmbedChapters?.(e.target.checked)}
                className="rounded border-border accent-primary h-3.5 w-3.5"
              />
              <span>Embed Chapters</span>
            </label>
          )}
          {showEmbedThumbnail && (
            <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={embedThumbnail}
                onChange={(e) => onToggleEmbedThumbnail?.(e.target.checked)}
                className="rounded border-border accent-primary h-3.5 w-3.5"
              />
              <span>Embed Thumbnail</span>
            </label>
          )}
        </div>
      )}
    </>
  );
}
