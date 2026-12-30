import type { Aria2Download } from '@/lib/aria2Client';
import type { DownloadMetadata } from '@/store/types';

export type DuplicateMatchReason = 'url' | 'name_and_size';

export interface DuplicateCandidate {
  url: string;
  sourceUrl?: string;
  filename?: string;
  fileSize?: number;
  replaceGid?: string;
}

export interface DuplicateMetaEntry extends DownloadMetadata {
  isCompanionAudio?: boolean;
  isCompanionSubtitle?: boolean;
  companionVideoGid?: string;
}

export interface DuplicateDetectionState {
  active: Aria2Download[];
  completed: Aria2Download[];
  failed: Aria2Download[];
  downloadMetadata: Record<string, DuplicateMetaEntry | undefined>;
  pendingMuxes?: {
    audioGid?: string;
    audioTracks?: { gid: string }[];
    subtitleTracks?: { gid: string }[];
  }[];
}

export interface DuplicateMatch {
  download: Aria2Download;
  matchReason: DuplicateMatchReason;
  status: Aria2Download['status'];
  filePath?: string;
}

/**
 * Normalizes a URL for duplicate comparison: strips #hash, lowercases scheme/host,
 * and skips internal loopback range-proxy URIs.
 */
export function normalizeUrlForDuplicateCheck(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      (host === '127.0.0.1' || host === '::1' || host === '[::1]') &&
      parsed.pathname.startsWith('/stream/')
    ) {
      return null;
    }
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function getBasename(filePath: string | undefined): string {
  if (!filePath) return '';
  const parts = filePath.split(/[/\\]/);
  return (parts[parts.length - 1] || '').trim();
}

function collectCompanionGids(
  pendingMuxes: DuplicateDetectionState['pendingMuxes']
): Set<string> {
  const gids = new Set<string>();
  if (!pendingMuxes) return gids;
  for (const mux of pendingMuxes) {
    if (mux.audioGid) gids.add(mux.audioGid);
    if (mux.audioTracks) {
      for (const track of mux.audioTracks) {
        if (track.gid) gids.add(track.gid);
      }
    }
    if (mux.subtitleTracks) {
      for (const sub of mux.subtitleTracks) {
        if (sub.gid) gids.add(sub.gid);
      }
    }
  }
  return gids;
}

/**
 * Searches active, completed, and failed downloads for a duplicate matching either
 * an exact normalized URL or the same case-insensitive filename + positive file size.
 * Skips `replaceGid` and companion audio/subtitle rows.
 */
export function findDuplicateDownload(
  candidate: DuplicateCandidate,
  state: DuplicateDetectionState
): DuplicateMatch | null {
  const candidateUrls = new Set<string>();
  const normUrl = normalizeUrlForDuplicateCheck(candidate.url);
  if (normUrl) candidateUrls.add(normUrl);
  const normSource = normalizeUrlForDuplicateCheck(candidate.sourceUrl);
  if (normSource) candidateUrls.add(normSource);

  const candidateName = (candidate.filename || '').trim().toLowerCase();
  const candidateSize =
    typeof candidate.fileSize === 'number' && Number.isFinite(candidate.fileSize) && candidate.fileSize > 0
      ? Math.round(candidate.fileSize)
      : 0;

  if (candidateUrls.size === 0 && !(candidateName && candidateSize > 0)) {
    return null;
  }

  const companionGids = collectCompanionGids(state.pendingMuxes);
  const allDownloads = [...state.active, ...state.completed, ...state.failed];
  let nameSizeMatch: DuplicateMatch | null = null;

  for (const dl of allDownloads) {
    if (candidate.replaceGid && dl.gid === candidate.replaceGid) {
      continue;
    }
    if (companionGids.has(dl.gid)) {
      continue;
    }

    const meta = state.downloadMetadata[dl.gid];
    if (meta?.isCompanionAudio || meta?.isCompanionSubtitle || meta?.companionVideoGid) {
      continue;
    }

    const filePath = dl.files?.[0]?.path || undefined;

    if (candidateUrls.size > 0) {
      const existingUrls = [
        normalizeUrlForDuplicateCheck(meta?.downloadUrl),
        normalizeUrlForDuplicateCheck(meta?.sourceUrl),
        normalizeUrlForDuplicateCheck(dl.files?.[0]?.uris?.[0]?.uri),
      ];
      if (existingUrls.some((u) => u !== null && candidateUrls.has(u))) {
        return {
          download: dl,
          matchReason: 'url',
          status: dl.status,
          filePath,
        };
      }
    }

    if (!nameSizeMatch && candidateName && candidateSize > 0) {
      const dlSize = parseInt(dl.totalLength, 10) || 0;
      if (dlSize > 0 && dlSize === candidateSize) {
        const dlName = (getBasename(filePath) || meta?.title || '').trim().toLowerCase();
        if (dlName && dlName === candidateName) {
          nameSizeMatch = {
            download: dl,
            matchReason: 'name_and_size',
            status: dl.status,
            filePath,
          };
        }
      }
    }
  }

  return nameSizeMatch;
}
