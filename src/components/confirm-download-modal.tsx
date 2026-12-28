"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useAppStore } from "@/store";
import type { StagedDownload } from "@/store/types";
import { open } from "@tauri-apps/plugin-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { DriveQuickPicker } from "@/components/drive-quick-picker";
import { FolderOpen, ShieldCheck, ShieldAlert, Shield, AlertCircle } from "lucide-react";
import { type ChecksumAlgorithm, type DetectedChecksum, type SystemDrive, validateChecksum, parseContentDispositionFilename, isPublicHttpUrl, sanitizeHeaderLines } from "@/lib/utils";
import { formatBytes } from "@/lib/downloadUiHelpers";
import { loadSystemDrives } from "@/lib/drivePicker";
import { fetchPublicUrl } from "@/lib/platform";
import { checkUrlSafety } from "@/lib/safeBrowsing";
import { type YtDlpFormat } from "@/lib/ytdlpClient";
import {
  type SecurityStatus,
  mergeFormatHeaders,
  getDefaultSelectedAudioUrls,
  computeFormatTotalBytes,
  isConfirmSubmitDisabled,
  reconcileSelectedAudioUrls,
  resolveInitialDownloadSelection,
  getInitialFilename,
  buildFormatAudioSelection,
} from "./confirm-download/confirmDownloadHelpers";
import { ConfirmDownloadMediaOptions } from "./confirm-download/confirm-download-media-options";
import { ConfirmDownloadAdvancedOptions } from "./confirm-download/confirm-download-advanced-options";

export {
  formatResolutionLabel,
  mergeFormatHeaders,
  getDefaultSelectedAudioUrls,
  computeFormatTotalBytes,
  isConfirmSubmitDisabled,
  reconcileSelectedAudioUrls,
  resolveInitialDownloadSelection,
} from "./confirm-download/confirmDownloadHelpers";

interface ConfirmDownloadDialogContentProps {
  stagedDownload: StagedDownload;
  onClose: () => void;
}

function ConfirmDownloadDialogContent({ stagedDownload, onClose }: ConfirmDownloadDialogContentProps) {
  const router = useRouter();
  const pathname = usePathname();
  const addDownload = useAppStore((state) => state.addDownload);
  const deleteDownload = useAppStore((state) => state.deleteDownload);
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
  const [securityStatus, setSecurityStatus] = useState<SecurityStatus>(() => {
    return useAppStore.getState().safeBrowsingApiKey ? 'scanning' : 'no-key';
  });
  const [threatDetails, setThreatDetails] = useState<string>('');
  const [selectedFormatId, setSelectedFormatId] = useState<string>(initialFormatId);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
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

    const apiKey = useAppStore.getState().safeBrowsingApiKey;
    if (apiKey) {
      checkUrlSafety(stagedDownload.url, apiKey, { signal: controller.signal })
        .then(result => {
          if (!active) return;
          if (!result.safe) {
            setSecurityStatus('unsafe');
            setThreatDetails(result.threatType || 'UNKNOWN_THREAT');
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

    if (checksumDigest.trim()) {
      const c: DetectedChecksum = {
        algorithm: checksumAlgorithm,
        digest: checksumDigest.trim(),
        source: (checksumSource || "manual") as "manual"
      };
      if (!validateChecksum(c)) {
        setSubmitError(`Invalid ${checksumAlgorithm.toUpperCase()} checksum. Please check the length and hex format of your hash.`);
        setIsAdvancedOpen(true);
        return;
      }
    }

    const finalChecksum = checksumDigest.trim()
      ? ({ algorithm: checksumAlgorithm, digest: checksumDigest.trim(), source: checksumSource || "manual" } as DetectedChecksum)
      : undefined;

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
      if (stagedDownload.replaceGid) {
        try {
          await deleteDownload(stagedDownload.replaceGid, false);
        } catch (delErr) {
          console.warn("Failed to remove replaced download entry:", delErr);
        }
      }
      onClose();
      if (pathname === '/grabber' || stagedDownload.sourceUrl) {
        try {
          router.push('/');
        } catch (err) {
          console.warn("Navigation to / failed:", err);
        }
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Failed to start download.");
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

          <ConfirmDownloadMediaOptions
            mediaFormats={stagedDownload.mediaFormats}
            selectedFormatId={selectedFormatId}
            availableAudioTracks={availableAudioTracks}
            selectedAudioUrls={selectedAudioUrls}
            allAudioSelected={allAudioSelected}
            onFormatChange={handleFormatChange}
            onToggleAudioTrack={handleToggleAudioTrack}
            onToggleAllAudioTracks={handleToggleAllAudioTracks}
          />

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
            <DriveQuickPicker
              drives={drives}
              selectedPath={saveDir}
              fallbackDefaultDir={defaultDownloadDir}
              onSelect={(targetPath) => setSaveDir(targetPath)}
            />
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

          <ConfirmDownloadAdvancedOptions
            isOpen={isAdvancedOpen}
            onToggle={() => setIsAdvancedOpen(!isAdvancedOpen)}
            sourceUrlLabel={stagedDownload.sourceUrl ? "Source Page" : "Direct Stream"}
            displayUrl={stagedDownload.sourceUrl || selectedFormatUrl || stagedDownload.url}
            checksumAlgorithm={checksumAlgorithm}
            checksumDigest={checksumDigest}
            checksumSource={checksumSource}
            onChecksumAlgorithmChange={(algorithm) => {
              setChecksumAlgorithm(algorithm);
              setChecksumSource("manual");
              setSubmitError("");
            }}
            onChecksumDigestChange={(digest) => {
              setChecksumDigest(digest);
              setChecksumSource("manual");
            }}
          />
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
