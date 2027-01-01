"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { useAppStore } from "@/store";
import type { AddDownloadOptions, StagedDownload, SubtitleMode } from "@/store/types";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { DriveQuickPicker } from "@/components/drive-quick-picker";
import { FolderOpen, AlertCircle, AlertTriangle, Check } from "lucide-react";
import { assessDownloadRisk, type DetectedChecksum, type SystemDrive, parseContentDispositionFilename, isPublicHttpUrl, isSafeHttpUrl, sanitizeHeaderLines } from "@/lib/utils";
import { formatBytes, revealDownloadInFolder } from "@/lib/downloadUiHelpers";
import { formatInvokeError } from "@/lib/diagnostics";
import { loadSystemDrives, pickDownloadDirectory } from "@/lib/drivePicker";
import { resolveTargetDownloadDir } from "@/lib/folderRouting";
import { applyFilenameTemplate } from "@/lib/filenameTemplate";
import { findDuplicateDownload } from "@/lib/duplicateDetection";
import { fetchPublicUrl, isTauri } from "@/lib/platform";
import { type YtDlpFormat } from "@/lib/ytdlpClient";
import {
  mergeFormatHeaders,
  getDefaultSelectedAudioUrls,
  computeFormatTotalBytes,
  isConfirmSubmitDisabled,
  reconcileSelectedAudioUrls,
  resolveInitialDownloadSelection,
  getInitialFilename,
  buildFormatAudioSelection,
  buildSelectedSubtitleInputs,
  canEmbedSubtitles,
  isManifestDownloadFormat,
  syncFilenameExtension,
} from "./confirm-download/confirmDownloadHelpers";
import { ConfirmDownloadMediaOptions } from "./confirm-download/confirm-download-media-options";

export {
  formatResolutionLabel,
  mergeFormatHeaders,
  getDefaultSelectedAudioUrls,
  computeFormatTotalBytes,
  isConfirmSubmitDisabled,
  reconcileSelectedAudioUrls,
  resolveInitialDownloadSelection,
  getInitialFilename,
  buildSelectedSubtitleInputs,
  canEmbedSubtitles,
  isManifestDownloadFormat,
  syncFilenameExtension,
} from "./confirm-download/confirmDownloadHelpers";

export function resolveEffectiveReplaceGid(
  stagedReplaceGid?: string,
  replaceTargetGid?: string | null,
  duplicateMatchGid?: string
): string | undefined {
  if (stagedReplaceGid) return stagedReplaceGid;
  if (replaceTargetGid && duplicateMatchGid && replaceTargetGid === duplicateMatchGid) {
    return replaceTargetGid;
  }
  return undefined;
}

interface ConfirmDownloadDialogContentProps {
  stagedDownload: StagedDownload;
  onClose: () => void;
}

function ConfirmDownloadDialogContent({ stagedDownload, onClose }: ConfirmDownloadDialogContentProps) {
  const router = useRouter();
  const addDownload = useAppStore((state) => state.addDownload);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
  const defaultDownloadDir = useAppStore((state) => state.defaultDownloadDir);
  const autoRouteByCategory = useAppStore((state) => state.autoRouteByCategory);
  const categoryFolders = useAppStore((state) => state.categoryFolders);
  const folderRules = useAppStore((state) => state.folderRules);
  const filenameTemplate = useAppStore((state) => state.filenameTemplate);
  const activeDownloads = useAppStore((state) => state.active);
  const completedDownloads = useAppStore((state) => state.completed);
  const failedDownloads = useAppStore((state) => state.failed);
  const downloadMetadata = useAppStore((state) => state.downloadMetadata);
  const pendingMuxes = useAppStore((state) => state.pendingMuxes);

  const { selectedFormatId: initialFormatId, displaySize: initialSize } = resolveInitialDownloadSelection(stagedDownload);
  const initialName = getInitialFilename(stagedDownload);
  const detectedChecksum: DetectedChecksum | undefined =
    stagedDownload.checksum && typeof stagedDownload.checksum === 'object'
      ? stagedDownload.checksum
      : undefined;

  const [manualSaveDir, setManualSaveDir] = useState<string | null>(null);
  const [drives, setDrives] = useState<SystemDrive[]>([]);
  const [rawFilename, setRawFilename] = useState<string>(initialName);
  const saveDir =
    manualSaveDir ??
    resolveTargetDownloadDir({
      url: stagedDownload.sourceUrl || stagedDownload.url,
      filename: rawFilename,
      autoRouteByCategory,
      categoryFolders,
      folderRules,
      defaultDownloadDir,
    });
  const [displayFilename, setDisplayFilename] = useState<string>(() => {
    const initialFormat = stagedDownload.mediaFormats?.[0];
    const initialResolution = initialFormat?.height ? `${initialFormat.height}p` : initialFormat?.resolution;
    return filenameTemplate && filenameTemplate.trim()
      ? applyFilenameTemplate(filenameTemplate, {
          filename: initialName,
          url: stagedDownload.url,
          sourceUrl: stagedDownload.sourceUrl,
          resolution: initialResolution,
        })
      : initialName;
  });
  const [isUserEditedFilename, setIsUserEditedFilename] = useState(false);
  const [duplicateDismissed, setDuplicateDismissed] = useState(false);
  const [replaceTargetGid, setReplaceTargetGid] = useState<string | null>(null);
  const [displaySize, setDisplaySize] = useState<string>(initialSize);
  const [selectedFormatId, setSelectedFormatId] = useState<string>(initialFormatId);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const isSubmittingRef = useRef(false);
  const [selectedAudioUrls, setSelectedAudioUrls] = useState<string[]>(() =>
    getDefaultSelectedAudioUrls(stagedDownload.mediaFormats?.[0])
  );
  const [selectedSubtitleLangs, setSelectedSubtitleLangs] = useState<string[]>([]);
  const [subtitleMode, setSubtitleMode] = useState<SubtitleMode>("sidecar");
  const [embedChapters, setEmbedChapters] = useState(false);
  const [embedThumbnail, setEmbedThumbnail] = useState(false);
  const [riskAcknowledged, setRiskAcknowledged] = useState(false);

  useEffect(() => {
    let active = true;
    loadSystemDrives()
      .then((result) => {
        if (active && result.length > 0) {
          setDrives(result);
        }
      })
      .catch((err) => {
        console.warn("Failed to load drives:", err);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    if (
      (!stagedDownload.fileSize || stagedDownload.fileSize <= 0) &&
      (!stagedDownload.mediaFormats || stagedDownload.mediaFormats.length === 0) &&
      isPublicHttpUrl(stagedDownload.url)
    ) {
      fetchPublicUrl({ url: stagedDownload.url, method: "HEAD", signal: controller.signal })
        .then(res => {
          if (!active || !res.ok) return;
          const sizeHeader = res.headers["content-length"];
          if (sizeHeader) {
            const bytes = parseInt(sizeHeader, 10);
            if (!isNaN(bytes) && bytes > 0) {
              setDisplaySize(formatBytes(bytes));
            }
          }

          const dispHeader = res.headers["content-disposition"];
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

    return () => {
      active = false;
      controller.abort();
    };
  }, [stagedDownload.url, stagedDownload.fileSize, stagedDownload.mediaFormats]);

  const selectedFormat = stagedDownload.mediaFormats?.find(f => f.format_id === selectedFormatId);
  const riskAssessment = useMemo(
    () =>
      assessDownloadRisk(
        selectedFormat?.url || stagedDownload.url,
        displayFilename,
        stagedDownload.riskReasons,
        stagedDownload.risky
      ),
    [selectedFormat?.url, stagedDownload.url, displayFilename, stagedDownload.riskReasons, stagedDownload.risky]
  );
  const selectedResolution = selectedFormat?.height
    ? `${selectedFormat.height}p`
    : selectedFormat?.resolution;
  const effectiveCandidateSize = selectedFormat
    ? computeFormatTotalBytes(selectedFormat, selectedAudioUrls) || selectedFormat.fileSize || stagedDownload.fileSize
    : stagedDownload.fileSize;

  const duplicateMatch = useMemo(() => {
    return findDuplicateDownload(
      {
        url: selectedFormat?.url || stagedDownload.url,
        sourceUrl: stagedDownload.sourceUrl,
        filename: displayFilename,
        fileSize: effectiveCandidateSize,
        replaceGid: stagedDownload.replaceGid,
      },
      {
        active: activeDownloads || [],
        completed: completedDownloads || [],
        failed: failedDownloads || [],
        downloadMetadata: downloadMetadata || {},
        pendingMuxes,
      }
    );
  }, [
    selectedFormat?.url,
    stagedDownload.url,
    stagedDownload.sourceUrl,
    stagedDownload.replaceGid,
    displayFilename,
    effectiveCandidateSize,
    activeDownloads,
    completedDownloads,
    failedDownloads,
    downloadMetadata,
    pendingMuxes,
  ]);
  const effectiveReplaceGid = resolveEffectiveReplaceGid(
    stagedDownload.replaceGid,
    replaceTargetGid,
    duplicateMatch?.download.gid
  );
  const isReplacingCurrent = Boolean(
    duplicateMatch && replaceTargetGid === duplicateMatch.download.gid
  );

  useEffect(() => {
    let active = true;
    const { getUniqueFilename } = useAppStore.getState();
    if (rawFilename && !isUserEditedFilename) {
      const candidateName =
        filenameTemplate && filenameTemplate.trim()
          ? applyFilenameTemplate(filenameTemplate, {
              filename: rawFilename,
              url: selectedFormat?.url || stagedDownload.url,
              sourceUrl: stagedDownload.sourceUrl,
              resolution: selectedResolution,
            })
          : rawFilename;
      getUniqueFilename(candidateName, saveDir || undefined).then((uniqueName: string) => {
        if (active) setDisplayFilename(uniqueName);
      }).catch(() => {
        if (active) setDisplayFilename(candidateName);
      });
    }
    return () => { active = false; };
  }, [
    rawFilename,
    saveDir,
    isUserEditedFilename,
    filenameTemplate,
    selectedFormat?.url,
    selectedResolution,
    stagedDownload.url,
    stagedDownload.sourceUrl,
  ]);
  const availableAudioTracks = selectedFormat?.audioTracks || [];
  const availableSubtitles = stagedDownload.subtitles || [];
  const isManifestFormat = isManifestDownloadFormat(selectedFormat);
  const subtitleEmbedAllowed = canEmbedSubtitles(selectedFormat);
  const effectiveSubtitleMode: SubtitleMode = subtitleEmbedAllowed ? subtitleMode : "sidecar";
  const showEmbedChapters = isManifestFormat && Boolean(stagedDownload.hasChapters);
  const showEmbedThumbnail =
    isManifestFormat &&
    Boolean(stagedDownload.thumbnail && isSafeHttpUrl(stagedDownload.thumbnail));
  const allAudioSelected =
    availableAudioTracks.length > 0 &&
    availableAudioTracks.every((track) => selectedAudioUrls.includes(track.url));

  const handleToggleSubtitle = (lang: string) => {
    setSelectedSubtitleLangs((prev) =>
      prev.includes(lang) ? prev.filter((item) => item !== lang) : [...prev, lang]
    );
  };

  const updateAudioSelection = (nextUrls: string[], formatOverride?: YtDlpFormat) => {
    setSelectedAudioUrls(nextUrls);
    const activeFormat = formatOverride ?? selectedFormat;
    if (activeFormat) {
      const totalBytes = computeFormatTotalBytes(activeFormat, nextUrls);
      setDisplaySize(totalBytes > 0 ? formatBytes(totalBytes, 2) : "Unknown size");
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
        setRawFilename((prevName) => syncFilenameExtension(prevName, format.ext, prevFormat?.ext));
        if (isUserEditedFilename) {
          setDisplayFilename((prevName) => syncFilenameExtension(prevName, format.ext, prevFormat?.ext));
        }

        const nextAudioUrls = reconcileSelectedAudioUrls(selectedAudioUrls, prevFormat, format);
        updateAudioSelection(nextAudioUrls, format);
      }
    }
  };

  const handleBrowse = async () => {
    const selectedPath = await pickDownloadDirectory({
      title: "Select Save Location",
      currentPath: saveDir,
      defaultDownloadDir,
      fallbackPath: drives[0]?.mount_point,
    });
    if (selectedPath) {
      setManualSaveDir(selectedPath);
    }
  };

  const handleConfirm = async () => {
    if (
      isSubmittingRef.current ||
      isConfirmSubmitDisabled(isSubmitting) ||
      (riskAssessment.risky && !riskAcknowledged)
    ) {
      return;
    }

    const currentFormat = stagedDownload.mediaFormats?.find(f => f.format_id === selectedFormatId);
    const urlToDownload = currentFormat?.url || stagedDownload.url;
    const clearedExplicitly = manualSaveDir !== null && manualSaveDir.trim() === "";
    const finalDir = clearedExplicitly ? "" : saveDir || "";

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError("");
    try {
      if (currentFormat) {
        const headers = mergeFormatHeaders(stagedDownload.headers || [], currentFormat.httpHeaders);
        const { effectiveAudioUrl, audioInputs, computedBytes } = buildFormatAudioSelection(
          currentFormat,
          selectedAudioUrls
        );
        const selectedSubtitles = buildSelectedSubtitleInputs(
          availableSubtitles,
          selectedSubtitleLangs
        );
        const addOptions: AddDownloadOptions = {
          ...(currentFormat.format_id ? { formatId: currentFormat.format_id } : {}),
          ...(currentFormat.streamProtocol
            ? { streamProtocol: currentFormat.streamProtocol }
            : {}),
          ...(selectedSubtitles.length > 0
            ? { subtitles: selectedSubtitles, subtitleMode: effectiveSubtitleMode }
            : {}),
          ...(showEmbedChapters && embedChapters ? { embedChapters: true } : {}),
          ...(showEmbedThumbnail && embedThumbnail ? { embedThumbnail: true } : {}),
          ...(clearedExplicitly ? { skipAutoRoute: true } : {}),
          skipFilenameTemplate: true,
        };
        await addDownload(
          urlToDownload,
          headers,
          finalDir,
          displayFilename,
          effectiveAudioUrl,
          detectedChecksum,
          stagedDownload.sourceUrl,
          computedBytes || currentFormat.fileSize || stagedDownload.fileSize,
          audioInputs,
          addOptions
        );
      } else {
        const plainOptions: AddDownloadOptions = {
          ...(clearedExplicitly ? { skipAutoRoute: true } : {}),
          skipFilenameTemplate: true,
        };
        await addDownload(
          urlToDownload,
          sanitizeHeaderLines(stagedDownload.headers || []),
          finalDir,
          displayFilename,
          undefined,
          detectedChecksum,
          stagedDownload.sourceUrl,
          stagedDownload.fileSize,
          undefined,
          plainOptions
        );
      }
      if (effectiveReplaceGid) {
        try {
          await deleteDownload(effectiveReplaceGid, false);
        } catch (delErr) {
          console.warn("Failed to remove replaced download entry:", delErr);
        }
      }
      onClose();
      if (stagedDownload.sourceUrl) {
        try {
          router.push('/');
        } catch (err) {
          console.warn("Navigation to / failed:", err);
        }
      }
    } catch (err) {
      setSubmitError(formatInvokeError(err, "Failed to start download."));
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <DialogContent className="sm:max-w-[460px] max-h-[90vh] overflow-y-auto bg-card border-border text-foreground p-5 gap-3.5">
      <DialogHeader className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-base font-semibold">Confirm Download</DialogTitle>
          {detectedChecksum && (
            <Badge
              variant="outline"
              className="text-xs py-0.5 px-2 font-normal text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/20"
            >
              <Check className="w-3 h-3 mr-1" />
              {detectedChecksum.algorithm.toUpperCase()} detected
            </Badge>
          )}
        </div>
        <DialogDescription className="text-xs text-muted-foreground">
          Review filename and destination before starting.
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-3 min-w-0">
        {riskAssessment.risky && (
          <div
            role="alert"
            className="rounded-lg border border-destructive/50 bg-destructive/10 p-2.5 space-y-2 text-xs"
          >
            <div className="flex items-start gap-2 text-destructive">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">Potentially Dangerous Download</p>
                <p className="text-[11px] opacity-90">
                  Flagged for: {riskAssessment.reasons.join(", ") || "high-risk file"}.
                  {riskAssessment.reasons.includes("double-extension") &&
                    " This file uses a disguised double extension."}
                  {riskAssessment.reasons.includes("punycode-domain") &&
                    " The domain uses punycode (xn--) characters that may spoof another site."}
                </p>
              </div>
            </div>
            <label className="flex items-center gap-2 text-[11px] font-medium cursor-pointer select-none">
              <input
                type="checkbox"
                checked={riskAcknowledged}
                onChange={(e) => setRiskAcknowledged(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-destructive accent-destructive cursor-pointer"
              />
              <span>I trust this source and understand the risk of downloading this file.</span>
            </label>
          </div>
        )}
        {duplicateMatch && !duplicateDismissed && (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 space-y-2 text-xs"
          >
            <div className="flex items-start gap-2 text-amber-700 dark:text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <div className="space-y-0.5 min-w-0">
                <p className="font-semibold">Duplicate Detected</p>
                <p className="text-[11px] opacity-90">
                  Matches an existing {duplicateMatch.status} download by{" "}
                  {duplicateMatch.matchReason === "url" ? "URL" : "name and size"}.
                  {isReplacingCurrent
                    ? " Will remove the previous list entry on confirm (the previous file stays on disk)."
                    : " Replace List Entry removes only the old entry; the previous file stays on disk."}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setReplaceTargetGid(null);
                  setDuplicateDismissed(true);
                }}
                className="h-6 px-2 text-[11px]"
              >
                Download Anyway (Rename)
              </Button>
              <Button
                type="button"
                variant={isReplacingCurrent ? "default" : "outline"}
                size="sm"
                onClick={() =>
                  setReplaceTargetGid((prev) =>
                    prev === duplicateMatch.download.gid ? null : duplicateMatch.download.gid
                  )
                }
                className="h-6 px-2 text-[11px]"
              >
                Replace List Entry
              </Button>
              {duplicateMatch.filePath && isTauri() && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void revealDownloadInFolder(
                      duplicateMatch.filePath,
                      duplicateMatch.download.dir
                    )
                  }
                  className="h-6 px-2 text-[11px]"
                >
                  Show in Folder
                </Button>
              )}
            </div>
          </div>
        )}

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

        <ConfirmDownloadMediaOptions
          mediaFormats={stagedDownload.mediaFormats}
          selectedFormatId={selectedFormatId}
          availableAudioTracks={availableAudioTracks}
          selectedAudioUrls={selectedAudioUrls}
          allAudioSelected={allAudioSelected}
          onFormatChange={handleFormatChange}
          onToggleAudioTrack={handleToggleAudioTrack}
          onToggleAllAudioTracks={handleToggleAllAudioTracks}
          availableSubtitles={availableSubtitles}
          selectedSubtitleLangs={selectedSubtitleLangs}
          subtitleMode={effectiveSubtitleMode}
          canEmbedSubtitles={subtitleEmbedAllowed}
          onToggleSubtitle={handleToggleSubtitle}
          onSubtitleModeChange={setSubtitleMode}
          showEmbedChapters={showEmbedChapters}
          embedChapters={embedChapters}
          onToggleEmbedChapters={setEmbedChapters}
          showEmbedThumbnail={showEmbedThumbnail}
          embedThumbnail={embedThumbnail}
          onToggleEmbedThumbnail={setEmbedThumbnail}
        />

        <div className="space-y-1">
          <Label htmlFor="staged-savedir" className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
            Save Location
          </Label>
          <div className="flex gap-2">
            <Input
              id="staged-savedir"
              value={saveDir}
              onChange={(e) => {
                setManualSaveDir(e.target.value);
              }}
              placeholder="Default Downloads Folder"
              className="bg-background border-border text-foreground text-sm h-9"
            />
            <Button variant="outline" size="sm" onClick={handleBrowse} className="shrink-0 h-9 px-3 text-xs">
              <FolderOpen className="w-3.5 h-3.5 mr-1.5" />
              Browse
            </Button>
          </div>
          <DriveQuickPicker
            drives={drives}
            selectedPath={saveDir}
            fallbackDefaultDir={defaultDownloadDir}
            onSelect={(targetPath) => {
              setManualSaveDir(targetPath);
            }}
          />
        </div>
      </div>

      {submitError && (
        <p role="alert" className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-md p-2.5 flex items-start gap-2">
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{submitError}</span>
        </p>
      )}

      <DialogFooter className="flex items-center justify-between sm:justify-between border-t border-border pt-3 mt-1">
        <Button variant="ghost" size="sm" onClick={onClose} className="text-muted-foreground hover:text-foreground h-8 text-xs">
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={() => void handleConfirm()}
          disabled={isConfirmSubmitDisabled(isSubmitting) || (riskAssessment.risky && !riskAcknowledged)}
          className="h-8 text-xs font-medium"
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
