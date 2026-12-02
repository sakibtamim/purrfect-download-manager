"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useAppStore } from "@/store";
import type { AudioDownloadInput, StagedDownload } from "@/store/types";
import { open } from "@tauri-apps/plugin-dialog";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { FolderOpen, Folder, HardDrive, CheckCircle2, ChevronDown, ChevronRight, ShieldCheck, ShieldAlert, Shield, Check } from "lucide-react";
import { type ChecksumAlgorithm, type DetectedChecksum, type SystemDrive, validateChecksum, decodeFilename, parseContentDispositionFilename, formatDriveSpace, resolveSafeDriveDownloadPath, isPublicHttpUrl, sanitizeHeaderLines, sanitizeHeaderRecord, cn } from "@/lib/utils";
import { formatBytes } from "@/lib/downloadUiHelpers";
import { type YtDlpFormat } from "@/lib/ytdlpClient";

export function formatResolutionLabel(format: YtDlpFormat): string {
  let width = format.width;
  let height = format.height;

  if ((!width || !height) && format.resolution) {
    const dimMatch = format.resolution.match(/(\d+)\s*[xX×]\s*(\d+)/);
    if (dimMatch) {
      width = parseInt(dimMatch[1], 10);
      height = parseInt(dimMatch[2], 10);
    } else {
      const pMatch = format.resolution.match(/(\d+)p/i);
      if (pMatch) {
        height = parseInt(pMatch[1], 10);
      }
    }
  }

  let label: string;
  if ((width && width >= 3840) || (height && height >= 2160)) {
    label = '4K (2160p)';
  } else if ((width && width >= 2560) || (height && height >= 1440)) {
    label = '1440p (2K)';
  } else if ((width && width >= 1920) || (height && height >= 1000)) {
    label = '1080p (Full HD)';
  } else if ((width && width >= 1280) || (height && height >= 700)) {
    label = '720p (HD)';
  } else if ((width && width >= 800) || (height && height >= 450)) {
    label = '480p';
  } else if ((width && width >= 600) || (height && height >= 300)) {
    label = '360p';
  } else {
    label = format.resolution || 'Standard Quality';
  }

  const sizeStr = format.fileSize > 0 
    ? `${(format.fileSize / (1024 * 1024)).toFixed(1)} MB` 
    : 'Unknown Size';

  return `${label} • ${sizeStr} • ${format.ext.toUpperCase()}`;
}

export function mergeFormatHeaders(
  baseHeaders: string[] = [],
  formatHttpHeaders?: Record<string, string>
): string[] {
  const headers = sanitizeHeaderLines(baseHeaders);
  if (!formatHttpHeaders) {
    return headers;
  }
  const existingNames = new Set(
    headers
      .map(h => h.split(':')[0]?.trim().toLowerCase())
      .filter(Boolean)
  );
  const sanitizedFormatHeaders = sanitizeHeaderRecord(formatHttpHeaders);
  for (const [key, value] of Object.entries(sanitizedFormatHeaders)) {
    const normalizedKey = key.toLowerCase();
    if (!existingNames.has(normalizedKey)) {
      headers.push(`${key}: ${value}`);
      existingNames.add(normalizedKey);
    }
  }
  return headers;
}

export function getDefaultSelectedAudioUrls(format?: YtDlpFormat): string[] {
  if (!format?.audioTracks || format.audioTracks.length === 0) {
    return [];
  }
  return format.audioTracks.map((track) => track.url);
}

export function computeFormatTotalBytes(format?: YtDlpFormat, selectedAudioUrls?: string[]): number {
  if (!format) {
    return 0;
  }
  if (format.videoFileSize !== undefined && format.audioTracks && format.audioTracks.length > 0) {
    if (format.videoFileSize > 0) {
      const selectedSet = new Set(selectedAudioUrls ?? getDefaultSelectedAudioUrls(format));
      const audioBytes = format.audioTracks
        .filter((track) => selectedSet.has(track.url))
        .reduce((sum, track) => sum + (track.fileSize || 0), 0);
      return format.videoFileSize + audioBytes;
    }
    const totalAudioBytes = format.audioTracks.reduce((sum, track) => sum + (track.fileSize || 0), 0);
    return (format.fileSize || 0) > totalAudioBytes ? (format.fileSize || 0) : 0;
  }
  return format.fileSize || 0;
}

export function isConfirmSubmitDisabled(
  securityStatus: 'scanning' | 'safe' | 'unsafe' | 'no-key' | 'error',
  isSubmitting: boolean
): boolean {
  return securityStatus === 'unsafe' || securityStatus === 'scanning' || isSubmitting;
}

export function reconcileSelectedAudioUrls(
  prevSelectedUrls: string[],
  prevFormat?: YtDlpFormat,
  nextFormat?: YtDlpFormat
): string[] {
  if (!nextFormat?.audioTracks || nextFormat.audioTracks.length === 0) {
    return [];
  }
  if (!prevFormat?.audioTracks || prevFormat.audioTracks.length === 0 || prevSelectedUrls.length === 0) {
    return getDefaultSelectedAudioUrls(nextFormat);
  }
  const prevUrlSet = new Set(prevSelectedUrls);
  const selectedLanguages = new Set(
    prevFormat.audioTracks
      .filter((track) => prevUrlSet.has(track.url))
      .map((track) => track.language)
  );
  const matchedUrls = nextFormat.audioTracks
    .filter((track) => selectedLanguages.has(track.language))
    .map((track) => track.url);
  return matchedUrls.length > 0 ? matchedUrls : getDefaultSelectedAudioUrls(nextFormat);
}

export function resolveInitialDownloadSelection(staged: {
  url: string;
  fileSize?: number;
  mediaFormats?: YtDlpFormat[];
}): { selectedUrl: string; selectedFormatId: string; displaySize: string } {
  const topFormat = staged.mediaFormats && staged.mediaFormats.length > 0 ? staged.mediaFormats[0] : null;
  const selectedUrl = topFormat ? topFormat.url : staged.url;
  const selectedFormatId = topFormat ? topFormat.format_id : "";
  const topFormatBytes = topFormat
    ? computeFormatTotalBytes(topFormat, getDefaultSelectedAudioUrls(topFormat))
    : 0;
  let displaySize: string;
  if (topFormat && topFormatBytes > 0) {
    displaySize = `${(topFormatBytes / (1024 * 1024)).toFixed(2)} MB`;
  } else if (staged.fileSize && staged.fileSize > 0) {
    displaySize = `${(staged.fileSize / (1024 * 1024)).toFixed(2)} MB`;
  } else {
    displaySize = "Unknown size";
  }
  return { selectedUrl, selectedFormatId, displaySize };
}

function getInitialFilename(stagedDownload: StagedDownload): string {
  if (stagedDownload.filename) {
    return decodeFilename(stagedDownload.filename);
  }
  if (stagedDownload.url) {
    try {
      const raw = new URL(stagedDownload.url).pathname.split('/').pop() || "Unknown";
      return decodeFilename(raw);
    } catch {
      return "Unknown";
    }
  }
  return "Unknown";
}

interface ConfirmDownloadDialogContentProps {
  stagedDownload: StagedDownload;
  onClose: () => void;
}

function ConfirmDownloadDialogContent({ stagedDownload, onClose }: ConfirmDownloadDialogContentProps) {
  const router = useRouter();
  const pathname = usePathname();
  const addDownload = useAppStore((state) => state.addDownload);
  const defaultDownloadDir = useAppStore((state) => state.defaultDownloadDir);

  const { selectedFormatId: initialFormatId, displaySize: initialSize } = resolveInitialDownloadSelection(stagedDownload);
  const initialName = getInitialFilename(stagedDownload);
  const initialChecksum = stagedDownload.checksum && typeof stagedDownload.checksum === 'object'
    ? (stagedDownload.checksum as DetectedChecksum)
    : undefined;

  const [saveDir, setSaveDir] = useState<string>("");
  const [drives, setDrives] = useState<SystemDrive[]>([]);
  const [rawFilename, setRawFilename] = useState<string>(initialName);
  const [displayFilename, setDisplayFilename] = useState<string>(initialName);
  const [isUserEditedFilename, setIsUserEditedFilename] = useState(false);
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(Boolean(stagedDownload.checksum));
  const [displaySize, setDisplaySize] = useState<string>(initialSize);
  const [securityStatus, setSecurityStatus] = useState<'scanning' | 'safe' | 'unsafe' | 'no-key' | 'error'>(() => {
    return useAppStore.getState().safeBrowsingApiKey ? 'scanning' : 'no-key';
  });
  const [threatDetails, setThreatDetails] = useState<string>('');
  const [selectedFormatId, setSelectedFormatId] = useState<string>(initialFormatId);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);
  const [selectedAudioUrls, setSelectedAudioUrls] = useState<string[]>(() =>
    getDefaultSelectedAudioUrls(stagedDownload.mediaFormats?.[0])
  );
  const [checksumDigest, setChecksumDigest] = useState<string>(
    typeof stagedDownload.checksum === 'string'
      ? stagedDownload.checksum
      : (initialChecksum?.digest || "")
  );
  const [checksumAlgorithm, setChecksumAlgorithm] = useState<ChecksumAlgorithm>(
    initialChecksum?.algorithm || "sha256"
  );
  const [checksumSource, setChecksumSource] = useState<string>(
    initialChecksum?.source || ""
  );

  useEffect(() => {
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      import("@tauri-apps/api/core").then(({ invoke }) => {
        invoke<SystemDrive[]>("get_system_drives")
          .then((result) => {
            if (Array.isArray(result) && result.length > 0) {
              setDrives(result);
            }
          })
          .catch((err) => {
            console.warn("Failed to query system drives:", err);
          });
      });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    if (
      (!stagedDownload.fileSize || stagedDownload.fileSize <= 0) &&
      (!stagedDownload.mediaFormats || stagedDownload.mediaFormats.length === 0) &&
      isPublicHttpUrl(stagedDownload.url)
    ) {
      tauriFetch(stagedDownload.url, { method: "HEAD", signal: controller.signal })
        .then(res => {
          if (!active || !res.ok) return;
          const sizeHeader = res.headers.get("content-length");
          if (sizeHeader) {
            const bytes = parseInt(sizeHeader, 10);
            if (!isNaN(bytes) && bytes > 0) {
              setDisplaySize(formatBytes(bytes));
            }
          }

          const dispHeader = res.headers.get("content-disposition");
          if (dispHeader) {
            const parsedName = parseContentDispositionFilename(dispHeader);
            if (parsedName) {
              setRawFilename(parsedName);
            }
          }
        })
        .catch(e => {
          if (!active || controller.signal.aborted) return;
          console.warn("Failed to fetch HEAD metadata:", e);
        });
    }

    const apiKey = useAppStore.getState().safeBrowsingApiKey;
    if (apiKey) {
      tauriFetch("https://safebrowsing.googleapis.com/v4/threatMatches:find", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
        },
        body: JSON.stringify({
          client: { clientId: "purrfect-download-manager", clientVersion: "1.0.0" },
          threatInfo: {
            threatTypes: ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"],
            platformTypes: ["ANY_PLATFORM"],
            threatEntryTypes: ["URL"],
            threatEntries: [{ url: stagedDownload.url }]
          }
        })
      })
      .then(async res => {
        const data = await res.json();
        if (!active) return null;
        if (!res.ok || data.error) {
          throw new Error(data.error?.message || `API Error ${res.status}`);
        }
        return data;
      })
      .then(data => {
        if (!active || !data) return;
        if (data.matches && data.matches.length > 0) {
          setSecurityStatus('unsafe');
          setThreatDetails(data.matches[0].threatType);
        } else {
          setSecurityStatus('safe');
        }
      })
      .catch(e => {
        if (!active || controller.signal.aborted) return;
        console.warn("Security scan failed:", e);
        setSecurityStatus('error');
        setThreatDetails(e instanceof Error ? e.message : 'Scan failed');
      });
    }

    return () => {
      active = false;
      controller.abort();
    };
  }, [stagedDownload.url, stagedDownload.fileSize, stagedDownload.mediaFormats]);

  useEffect(() => {
    let active = true;
    const { getUniqueFilename } = useAppStore.getState();
    if (rawFilename && !isUserEditedFilename) {
      getUniqueFilename(rawFilename, saveDir || undefined).then((uniqueName: string) => {
        if (active) setDisplayFilename(uniqueName);
      }).catch(() => {
        if (active) setDisplayFilename(rawFilename);
      });
    }
    return () => { active = false; };
  }, [rawFilename, saveDir, isUserEditedFilename]);

  const selectedFormat = stagedDownload.mediaFormats?.find(f => f.format_id === selectedFormatId);
  const selectedFormatUrl = selectedFormat?.url || stagedDownload.url;
  const availableAudioTracks = selectedFormat?.audioTracks || [];
  const allAudioSelected =
    availableAudioTracks.length > 0 &&
    availableAudioTracks.every((track) => selectedAudioUrls.includes(track.url));

  const updateAudioSelection = (nextUrls: string[], formatOverride?: YtDlpFormat) => {
    setSelectedAudioUrls(nextUrls);
    const activeFormat = formatOverride ?? selectedFormat;
    if (activeFormat) {
      const totalBytes = computeFormatTotalBytes(activeFormat, nextUrls);
      setDisplaySize(totalBytes > 0 ? `${(totalBytes / (1024 * 1024)).toFixed(2)} MB` : "Unknown size");
    }
  };

  const handleToggleAudioTrack = (trackUrl: string) => {
    const isCurrentlySelected = selectedAudioUrls.includes(trackUrl);
    if (isCurrentlySelected) {
      if (selectedAudioUrls.length <= 1) {
        return;
      }
      updateAudioSelection(selectedAudioUrls.filter((u) => u !== trackUrl));
      return;
    }
    const nextSet = new Set([...selectedAudioUrls, trackUrl]);
    const orderedUrls = availableAudioTracks
      .filter((track) => nextSet.has(track.url))
      .map((track) => track.url);
    updateAudioSelection(orderedUrls);
  };

  const handleToggleAllAudioTracks = () => {
    if (!selectedFormat || availableAudioTracks.length === 0) {
      return;
    }
    if (allAudioSelected) {
      const defaultTrack = availableAudioTracks.find((track) => track.isDefault) || availableAudioTracks[0];
      updateAudioSelection([defaultTrack.url]);
    } else {
      updateAudioSelection(getDefaultSelectedAudioUrls(selectedFormat));
    }
  };

  const handleFormatChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const formatId = e.target.value;
    const prevFormat = stagedDownload.mediaFormats?.find(f => f.format_id === selectedFormatId);
    setSelectedFormatId(formatId);
    if (stagedDownload.mediaFormats) {
      const format = stagedDownload.mediaFormats.find(f => f.format_id === formatId);
      if (format) {
        let baseName = rawFilename;
        const lastDot = baseName.lastIndexOf('.');
        if (lastDot !== -1) {
          baseName = baseName.substring(0, lastDot);
        }
        setRawFilename(`${baseName}.${format.ext}`);

        const nextAudioUrls = reconcileSelectedAudioUrls(selectedAudioUrls, prevFormat, format);
        updateAudioSelection(nextAudioUrls, format);
      }
    }
  };

  const handleBrowse = async () => {
    try {
      const defaultPath = saveDir || defaultDownloadDir || drives[0]?.mount_point || '/mnt';
      const selectedPath = await open({
        directory: true,
        multiple: false,
        title: "Select Save Location",
        defaultPath,
      });
      if (selectedPath && typeof selectedPath === 'string') {
        setSaveDir(selectedPath);
      }
    } catch (e) {
      console.error("Failed to open dialog", e);
    }
  };

  const handleConfirm = async () => {
    if (isSubmittingRef.current || isConfirmSubmitDisabled(securityStatus, isSubmitting)) {
      return;
    }

    const currentFormat = stagedDownload.mediaFormats?.find(f => f.format_id === selectedFormatId);
    const urlToDownload = currentFormat?.url || stagedDownload.url;
    const finalDir = saveDir || "";
    const audioUrl = currentFormat?.audioUrl;

    if (checksumDigest) {
      const c: DetectedChecksum = {
        algorithm: checksumAlgorithm,
        digest: checksumDigest,
        source: (checksumSource || "manual") as "manual"
      };
      if (!validateChecksum(c)) {
        window.alert(`Invalid ${checksumAlgorithm.toUpperCase()} checksum\nPlease check the length and format of your hash.`);
        return;
      }
    }

    const finalChecksum = checksumDigest ? { algorithm: checksumAlgorithm, digest: checksumDigest, source: checksumSource || "manual" } as DetectedChecksum : undefined;

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      if (currentFormat) {
        const headers = mergeFormatHeaders(stagedDownload.headers || [], currentFormat.httpHeaders);
        const selectedSet = new Set(selectedAudioUrls);
        const selectedTracks = currentFormat.audioTracks?.length
          ? currentFormat.audioTracks.filter((track) => selectedSet.has(track.url))
          : [];
        const effectiveTracks = selectedTracks.length > 0
          ? selectedTracks
          : currentFormat.audioTracks?.length
            ? [currentFormat.audioTracks[0]]
            : [];
        const audioInputs: AudioDownloadInput[] | undefined = effectiveTracks.length > 0
          ? effectiveTracks.map((track, idx) => ({
              url: track.url,
              ext: track.ext,
              language: track.iso639_2,
              label: track.label,
              isDefault: effectiveTracks.length === 1
                ? true
                : track.isDefault || (idx === 0 && !effectiveTracks.some((t) => t.isDefault)),
            }))
          : undefined;
        const effectiveAudioUrl = effectiveTracks[0]?.url ?? audioUrl;
        const computedBytes = computeFormatTotalBytes(currentFormat, effectiveTracks.map((t) => t.url));
        await addDownload(
          urlToDownload,
          headers,
          finalDir,
          displayFilename,
          effectiveAudioUrl,
          finalChecksum,
          stagedDownload.sourceUrl,
          computedBytes || currentFormat.fileSize || stagedDownload.fileSize,
          audioInputs
        );
      } else {
        await addDownload(
          urlToDownload,
          sanitizeHeaderLines(stagedDownload.headers || []),
          finalDir,
          displayFilename,
          undefined,
          finalChecksum,
          stagedDownload.sourceUrl,
          stagedDownload.fileSize
        );
      }
      onClose();
      if (pathname === '/grabber' || stagedDownload.sourceUrl) {
        try {
          router.push('/');
        } catch (err) {
          console.warn("Navigation to / failed:", err);
        }
      }
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-[480px] max-h-[90vh] overflow-y-auto bg-card border-border text-foreground p-5 gap-3.5">
        <DialogHeader className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="text-base font-semibold">Confirm Download</DialogTitle>
            {securityStatus === 'scanning' && (
              <Badge variant="outline" className="text-xs py-0.5 px-2 font-normal text-muted-foreground animate-pulse border-border">
                <Shield className="w-3 h-3 mr-1 text-primary animate-spin" /> Scanning...
              </Badge>
            )}
            {securityStatus === 'safe' && (
              <Badge variant="outline" className="text-xs py-0.5 px-2 font-normal text-emerald-500 bg-emerald-500/10 border-emerald-500/20">
                <ShieldCheck className="w-3 h-3 mr-1 text-emerald-500" /> Safe
              </Badge>
            )}
            {securityStatus === 'unsafe' && (
              <Badge variant="destructive" className="text-xs py-0.5 px-2 font-medium">
                <ShieldAlert className="w-3 h-3 mr-1" /> Threat Detected
              </Badge>
            )}
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            Review filename and destination before starting.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 min-w-0">
          {/* File Name & Size */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label htmlFor="staged-filename" className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
                File Name
              </Label>
              <Badge variant="secondary" className="text-xs py-0 px-2 font-medium">
                {displaySize}
              </Badge>
            </div>
            <Input 
              id="staged-filename"
              value={displayFilename}
              onChange={(e) => {
                setDisplayFilename(e.target.value);
                setIsUserEditedFilename(true);
              }}
              placeholder="Filename"
              className="bg-background border-border text-foreground text-sm font-medium h-9"
            />
          </div>

          {/* Quality / Resolution (for video/audio streams) */}
          {stagedDownload.mediaFormats && stagedDownload.mediaFormats.length > 0 && (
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
                  onChange={handleFormatChange}
                  style={{ colorScheme: 'dark' }}
                  className="w-full appearance-none bg-background border border-border text-foreground rounded-md px-3 py-1.5 pr-8 text-sm focus:ring-1 focus:ring-primary outline-none cursor-pointer h-9"
                >
                  {stagedDownload.mediaFormats.map(format => (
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
                  onClick={handleToggleAllAudioTracks}
                  className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                >
                  {allAudioSelected ? "Default Only" : "All Languages"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {availableAudioTracks.map((track) => {
                  const isSelected = selectedAudioUrls.includes(track.url);
                  const isLastSelected = isSelected && selectedAudioUrls.length <= 1;
                  const sizeLabel = track.fileSize > 0 ? `${(track.fileSize / (1024 * 1024)).toFixed(1)} MB` : null;
                  return (
                    <button
                      key={track.format_id || track.url}
                      type="button"
                      onClick={() => handleToggleAudioTrack(track.url)}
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

          {/* Save Location */}
          <div className="space-y-1">
            <Label htmlFor="staged-savedir" className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
              Save Location
            </Label>
            <div className="flex gap-2">
              <Input 
                id="staged-savedir"
                value={saveDir} 
                onChange={(e) => setSaveDir(e.target.value)}
                placeholder="Default Downloads Folder" 
                className="bg-background border-border text-foreground text-sm h-9"
              />
              <Button variant="outline" size="sm" onClick={handleBrowse} className="shrink-0 h-9 px-3 text-xs">
                <FolderOpen className="w-3.5 h-3.5 mr-1.5" />
                Browse
              </Button>
            </div>
            {/* Quick-Select Drive Pills */}
            {drives.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {drives.map((drive) => {
                  const targetPath = resolveSafeDriveDownloadPath(drive.mount_point, defaultDownloadDir);
                  const isSelected = Boolean(targetPath && (saveDir === targetPath || (!saveDir && defaultDownloadDir === targetPath))); // agyis: no-mutant
                  const isHome = drive.mount_point === "/home" || drive.label.toLowerCase().includes("home");
                  return (
                    <button
                      key={drive.id || drive.mount_point}
                      type="button"
                      onClick={() => {
                        if (targetPath) {
                          setSaveDir(targetPath); // agyis: no-mutant
                        }
                      }}
                      className={cn(
                        "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer",
                        isSelected
                          ? "bg-primary/15 border-primary/40 text-primary font-semibold"
                          : "bg-muted/50 hover:bg-muted border-border/60 text-muted-foreground hover:text-foreground"
                      )}
                      title={`${drive.label} (${targetPath || drive.mount_point})`} // agyis: no-mutant
                    >
                      {isHome ? (
                        <Folder className="w-3 h-3 shrink-0" />
                      ) : (
                        <HardDrive className="w-3 h-3 shrink-0" />
                      )}
                      <span>{drive.label}</span>
                      {drive.free_space > 0 && (
                        <span className="text-[10px] opacity-75 font-normal">
                          • {formatDriveSpace(drive.free_space)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Security Alert if unsafe */}
          {securityStatus === 'unsafe' && (
            <div className="p-2.5 rounded-md bg-destructive/10 border border-destructive/20 text-xs text-destructive flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">Malicious URL Blocked</p>
                <p className="text-[11px] opacity-90 mt-0.5">This URL is flagged as dangerous ({threatDetails}). Downloading has been blocked to protect your system.</p>
              </div>
            </div>
          )}

          {/* Advanced Disclosure (Checksum & Source URL) */}
          <div className="border-t border-border/60 pt-2">
            <button
              type="button"
              onClick={() => setIsAdvancedOpen(!isAdvancedOpen)}
              className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors w-full text-left py-1"
              aria-expanded={isAdvancedOpen}
            >
              {isAdvancedOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
              <span>Advanced Options (Checksum, Source URL)</span>
              {checksumDigest && (
                <Badge variant="outline" className="ml-auto text-[10px] py-0 h-4 text-emerald-500 bg-emerald-500/10 border-emerald-500/20 font-normal">
                  Checksum set
                </Badge>
              )}
            </button>

            {isAdvancedOpen && (
              <div className="space-y-3 pt-2.5 pl-5">
                {/* Source URL */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="staged-source-url" className="text-muted-foreground text-[11px] uppercase tracking-wide">
                      Source URL
                    </Label>
                    <Badge variant="outline" className="text-[10px] py-0 h-4 font-normal text-muted-foreground">
                      {stagedDownload.sourceUrl ? "Source Page" : "Direct Stream"}
                    </Badge>
                  </div>
                  <div 
                    id="staged-source-url"
                    className="text-xs font-mono break-all bg-background/80 p-2 rounded border border-border max-h-16 overflow-y-auto select-all text-muted-foreground" 
                    title={stagedDownload.sourceUrl || selectedFormatUrl || stagedDownload.url}
                  >
                    {stagedDownload.sourceUrl || selectedFormatUrl || stagedDownload.url}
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
                        onChange={e => {
                          setChecksumAlgorithm(e.target.value as ChecksumAlgorithm);
                          setChecksumSource("manual");
                        }}
                        aria-label="Checksum algorithm"
                        style={{ colorScheme: 'dark' }}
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
                      onChange={(e) => {
                        setChecksumDigest(e.target.value);
                        setChecksumSource("manual");
                      }}
                      placeholder="Expected hash digest..." 
                      className="bg-background border-border text-foreground font-mono text-xs flex-1 h-8"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="flex items-center justify-between sm:justify-between border-t border-border pt-3 mt-1">
          <Button variant="ghost" size="sm" onClick={onClose} className="text-muted-foreground hover:text-foreground h-8 text-xs">
            Cancel
          </Button>
          <Button 
            size="sm"
            onClick={() => void handleConfirm()} 
            disabled={isConfirmSubmitDisabled(securityStatus, isSubmitting)}
            className={securityStatus === 'unsafe' 
              ? "bg-red-900/50 text-red-500 cursor-not-allowed h-8 text-xs" 
              : "h-8 text-xs font-medium"
            }
          >
            {isSubmitting ? "Starting..." : "Start Download"}
          </Button>
        </DialogFooter>
      </DialogContent>
  );
}

export function ConfirmDownloadModal() {
  const stagedDownload = useAppStore((state) => state.stagedDownload);
  const clearStagedDownload = useAppStore((state) => state.clearStagedDownload);

  if (!stagedDownload) return null;

  return (
    <Dialog open={!!stagedDownload} onOpenChange={(open) => !open && clearStagedDownload()}>
      <ConfirmDownloadDialogContent
        key={`${stagedDownload.url}-${stagedDownload.filename || ''}-${stagedDownload.fileSize || 0}-${typeof stagedDownload.checksum === 'object' ? stagedDownload.checksum?.digest : (stagedDownload.checksum || '')}`}
        stagedDownload={stagedDownload}
        onClose={clearStagedDownload}
      />
    </Dialog>
  );
}
