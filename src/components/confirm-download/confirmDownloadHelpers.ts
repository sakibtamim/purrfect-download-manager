import type { AudioDownloadInput, StagedDownload, SubtitleDownloadInput } from "@/store/types";
import { decodeFilename, isSafeHttpUrl, sanitizeHeaderLines, sanitizeHeaderRecord } from "@/lib/utils";
import type { YtDlpFormat, YtDlpSubtitleTrack } from "@/lib/ytdlpClient";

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

export function isConfirmSubmitDisabled(isSubmitting: boolean): boolean {
  return isSubmitting;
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

const KNOWN_MEDIA_EXTS = new Set([
  'mp4',
  'webm',
  'mkv',
  'mov',
  'avi',
  'flv',
  'm4v',
  '3gp',
  'm4a',
  'mp3',
  'opus',
  'ogg',
  'wav',
  'aac',
  'flac',
  'ts',
]);

const SAFE_EXTENSION_RE = /^[a-z0-9]{1,10}$/i;

/**
 * Ensures filename ends with targetExt (replacing a previous format or known media extension)
 * without clobbering dots in the base title.
 */
export function syncFilenameExtension(
  filename: string,
  targetExt: string,
  previousExt?: string
): string {
  const trimmed = filename.replace(/[\x00-\x1f\x7f/\\]/g, '').trim();
  const cleanTarget = targetExt.trim().replace(/^\.+/, '').toLowerCase();
  if (!cleanTarget || !SAFE_EXTENSION_RE.test(cleanTarget) || !trimmed) {
    return trimmed;
  }

  const cleanPrev = previousExt?.trim().replace(/^\.+/, '').toLowerCase();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot > 0) {
    const existingExt = trimmed.slice(lastDot + 1).toLowerCase();
    if (existingExt === cleanTarget) {
      return trimmed;
    }
    if ((cleanPrev && existingExt === cleanPrev) || KNOWN_MEDIA_EXTS.has(existingExt)) {
      return `${trimmed.slice(0, lastDot)}.${cleanTarget}`;
    }
  }
  return `${trimmed}.${cleanTarget}`;
}

export function getInitialFilename(stagedDownload: StagedDownload): string {
  let baseName = "Unknown";
  if (stagedDownload.filename) {
    baseName = decodeFilename(stagedDownload.filename);
  } else if (stagedDownload.url) {
    try {
      const raw = new URL(stagedDownload.url).pathname.split('/').pop() || "Unknown";
      baseName = decodeFilename(raw);
    } catch {
      baseName = "Unknown";
    }
  }

  const topFormatExt = stagedDownload.mediaFormats?.[0]?.ext;
  if (topFormatExt) {
    return syncFilenameExtension(baseName, topFormatExt);
  }
  return baseName;
}

export function buildFormatAudioSelection(
  currentFormat: YtDlpFormat,
  selectedAudioUrls: string[]
): {
  effectiveAudioUrl: string | undefined;
  audioInputs: AudioDownloadInput[] | undefined;
  computedBytes: number;
} {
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
  const effectiveAudioUrl = effectiveTracks[0]?.url ?? currentFormat.audioUrl;
  const computedBytes = computeFormatTotalBytes(currentFormat, effectiveTracks.map((t) => t.url));
  return { effectiveAudioUrl, audioInputs, computedBytes };
}

export function buildSelectedSubtitleInputs(
  availableSubtitles: YtDlpSubtitleTrack[] | undefined,
  selectedLangs: string[]
): SubtitleDownloadInput[] {
  if (!availableSubtitles || availableSubtitles.length === 0 || selectedLangs.length === 0) {
    return [];
  }
  const selectedSet = new Set(selectedLangs);
  return availableSubtitles
    .filter((sub) => selectedSet.has(sub.lang) && isSafeHttpUrl(sub.url))
    .map((sub) => ({
      url: sub.url,
      lang: sub.lang,
      iso639_2: sub.iso639_2,
      label: sub.label,
      ext: sub.ext,
      isAuto: sub.isAuto,
    }));
}

export function isManifestDownloadFormat(format?: YtDlpFormat): boolean {
  return format?.streamProtocol === 'hls' || format?.streamProtocol === 'dash';
}

export function canEmbedSubtitles(format?: YtDlpFormat): boolean {
  if (!format) return false;
  return (
    isManifestDownloadFormat(format) ||
    Boolean(format.audioUrl) ||
    Boolean(format.audioTracks && format.audioTracks.length > 0)
  );
}
