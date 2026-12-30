import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getLanguageLabel, normalizeLanguageBase, toIso639_2 } from './audioLanguages';
import { isTauri, redactUrlForLog } from './platform';
import { decodeFilename, isManifestUrl, isPublicHttpUrl, isSafeHttpUrl, isYouTubePageUrl, sanitizeHeaderRecord } from './utils';

export type StreamProtocol = 'http' | 'hls' | 'dash';

export interface YtDlpAudioTrack {
  format_id: string;
  url: string;
  ext: string;
  acodec?: string;
  abr?: number;
  fileSize: number;
  language: string;           // Normalized base code (e.g., 'hi', 'en', 'und')
  iso639_2: string;           // 3-letter ISO-639-2/T code (e.g., 'hin', 'eng', 'und')
  label: string;              // Human-readable name (e.g., 'Hindi', 'English')
  isDefault: boolean;         // Winning primary/original track
  isDubbed?: boolean;
  formatNote?: string;
  languagePreference?: number;
}

export interface YtDlpFormat {
  format_id: string;
  ext: string;
  resolution: string;
  fileSize: number;
  videoFileSize?: number;     // Video-only byte size for dynamic track-toggle math
  url: string;
  audioUrl?: string;          // Backward-compatible primary audio URL
  audioTracks?: YtDlpAudioTrack[];
  width?: number;
  height?: number;
  httpHeaders?: Record<string, string>;
  streamProtocol?: StreamProtocol;
}

export interface YtDlpSubtitleTrack {
  lang: string;               // Safe language tag (e.g., 'en', 'en-US', 'es')
  iso639_2: string;           // 3-letter ISO-639-2/T code (e.g., 'eng', 'spa', 'und')
  label: string;              // Human-readable name (e.g., 'English', 'Unknown Language')
  isAuto: boolean;
  ext: 'vtt' | 'srt';
  url: string;
}

export interface YtDlpVideoInfo {
  title: string;
  thumbnail: string;
  url: string;      // Direct stream URL
  fileSize: number;
  duration: number;
  ext: string;
  formats: YtDlpFormat[];
  subtitles?: YtDlpSubtitleTrack[];
  hasChapters?: boolean;
}

export interface RawFormat {
  url?: string;
  protocol?: string;
  filesize?: number;
  filesize_approx?: number;
  ext?: string;
  acodec?: string;
  vcodec?: string;
  abr?: number;
  vbr?: number;
  tbr?: number;
  format_id?: string;
  resolution?: string;
  format_note?: string;
  language?: string;
  language_preference?: number;
  width?: number;
  height?: number;
  http_headers?: Record<string, string>;
}

export const isDirectHttp = (f: RawFormat): boolean => {
  const proto = (f.protocol || '').toLowerCase();
  const u = f.url || '';
  return (
    Boolean(u) &&
    isSafeHttpUrl(u) &&
    !proto.includes('m3u8') &&
    !proto.includes('dash') &&
    !proto.includes('mpd') &&
    !u.includes('.m3u8') &&
    !u.includes('/hls_playlist/') &&
    !isManifestUrl(u)
  );
};

export const getStreamProtocol = (f: RawFormat): StreamProtocol | null => {
  const u = f.url || '';
  if (!u || !isSafeHttpUrl(u)) return null;
  const proto = (f.protocol || '').toLowerCase();
  let pathname = '';
  try {
    pathname = new URL(u.trim()).pathname.toLowerCase();
  } catch {
    return null;
  }
  if (proto.includes('m3u8') || pathname.includes('/hls_playlist/') || pathname.endsWith('.m3u8')) {
    return 'hls';
  }
  if (proto.includes('dash') || proto.includes('mpd') || pathname.endsWith('.mpd')) {
    return 'dash';
  }
  return 'http';
};

const isDubbedAudioFormat = (f: RawFormat): boolean => {
  const note = f.format_note?.toLowerCase() || '';
  const id = f.format_id?.toLowerCase() || '';
  return note.includes('dubbed') || id.includes('dubbed');
};

const isMp4CompatibleAudio = (f: RawFormat): boolean =>
  f.ext?.toLowerCase() === 'm4a' || Boolean(f.acodec?.toLowerCase().startsWith('mp4a'));

const isExplicitOriginalOrDefault = (f: RawFormat): boolean => {
  const note = f.format_note?.toLowerCase() || '';
  const id = f.format_id?.toLowerCase() || '';
  return note.includes('original') || note.includes('default') || id.includes('original') || id.includes('default');
};

const isPositiveFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

const getRawFormatBitrate = (f: RawFormat): number => {
  if (isPositiveFinite(f.tbr)) return f.tbr;
  const vbr = isPositiveFinite(f.vbr) ? f.vbr : 0;
  const abr = isPositiveFinite(f.abr) ? f.abr : 0;
  return vbr + abr;
};

const getRawFormatSize = (f: RawFormat, durationSec?: number): number => {
  if (isPositiveFinite(f.filesize)) return f.filesize;
  if (isPositiveFinite(f.filesize_approx)) return f.filesize_approx;
  if (isPositiveFinite(durationSec)) {
    const bitrateKbps = getRawFormatBitrate(f);
    if (bitrateKbps > 0) {
      const est = Math.round((bitrateKbps * 1000 * durationSec) / 8);
      return Number.isFinite(est) && est > 0 ? est : 0;
    }
  }
  return 0;
};

/**
 * Discovers audio-only direct HTTP streams, selects the best candidate per normalized language,
 * and orders tracks with the primary/original track at index 0 (`isDefault: true`).
 */
export function groupAudioTracksByLanguage(formats: RawFormat[], durationSec?: number): YtDlpAudioTrack[] {
  const audioCandidates = formats.filter(
    (f) => f.acodec !== 'none' && f.vcodec === 'none' && Boolean(f.url) && isDirectHttp(f)
  );

  if (audioCandidates.length === 0) {
    return [];
  }

  const buckets = new Map<string, RawFormat[]>();
  for (const candidate of audioCandidates) {
    const langKey = normalizeLanguageBase(candidate.language);
    const list = buckets.get(langKey);
    if (list) {
      list.push(candidate);
    } else {
      buckets.set(langKey, [candidate]);
    }
  }

  const winners: RawFormat[] = [];
  for (const candidates of buckets.values()) {
    candidates.sort((a, b) => {
      // 1. Prefer MP4-compatible container/codec (m4a / mp4a) over opus/webm
      const mp4Diff = (isMp4CompatibleAudio(b) ? 1 : 0) - (isMp4CompatibleAudio(a) ? 1 : 0);
      if (mp4Diff !== 0) return mp4Diff;

      // 2. Prefer non-negative language preference (original over auto-dubbed)
      const prefA = (a.language_preference ?? 0) >= 0 ? 1 : 0;
      const prefB = (b.language_preference ?? 0) >= 0 ? 1 : 0;
      if (prefB !== prefA) return prefB - prefA;

      // 3. Avoid dubbed tracks when non-dubbed exists
      const dubbedDiff = (isDubbedAudioFormat(a) ? 1 : 0) - (isDubbedAudioFormat(b) ? 1 : 0);
      if (dubbedDiff !== 0) return dubbedDiff;

      // 4. Highest audio bitrate, then largest file size
      const abrDiff = (b.abr || 0) - (a.abr || 0);
      if (abrDiff !== 0) return abrDiff;

      return getRawFormatSize(b, durationSec) - getRawFormatSize(a, durationSec);
    });
    winners.push(candidates[0]);
  }

  winners.sort((a, b) => {
    const prefNonNegA = (a.language_preference ?? 0) >= 0 ? 1 : 0;
    const prefNonNegB = (b.language_preference ?? 0) >= 0 ? 1 : 0;
    if (prefNonNegB !== prefNonNegA) return prefNonNegB - prefNonNegA;

    const prefDiff = (b.language_preference ?? 0) - (a.language_preference ?? 0);
    if (prefDiff !== 0) return prefDiff;

    const dubbedDiff = (isDubbedAudioFormat(a) ? 1 : 0) - (isDubbedAudioFormat(b) ? 1 : 0);
    if (dubbedDiff !== 0) return dubbedDiff;

    const origDiff = (isExplicitOriginalOrDefault(b) ? 1 : 0) - (isExplicitOriginalOrDefault(a) ? 1 : 0);
    if (origDiff !== 0) return origDiff;

    const abrDiff = (b.abr || 0) - (a.abr || 0);
    if (abrDiff !== 0) return abrDiff;

    return (a.format_id || '').localeCompare(b.format_id || '');
  });

  return winners.map((f, index) => {
    const language = normalizeLanguageBase(f.language);
    const iso639_2 = toIso639_2(f.language);
    const label = getLanguageLabel(f.language, f.format_note);
    const isDubbed = isDubbedAudioFormat(f);
    const ext = f.ext || (f.acodec?.toLowerCase().startsWith('mp4a') ? 'm4a' : 'webm');

    return {
      format_id: f.format_id || 'unknown',
      url: f.url!,
      ext,
      ...(f.acodec ? { acodec: f.acodec } : {}),
      ...(f.abr !== undefined ? { abr: f.abr } : {}),
      fileSize: getRawFormatSize(f, durationSec),
      language,
      iso639_2,
      label,
      isDefault: index === 0,
      ...(isDubbed ? { isDubbed: true } : {}),
      ...(f.format_note ? { formatNote: f.format_note } : {}),
      ...(f.language_preference !== undefined ? { languagePreference: f.language_preference } : {}),
    };
  });
}

function assertTauriRuntime(): void {
  if (typeof window !== 'undefined' && !isTauri()) {
    throw new Error('yt-dlp sidecar commands require the Tauri desktop runtime.');
  }
}

function formatResolutionFromDimensions(f: RawFormat): string {
  if (f.resolution && f.resolution.trim()) {
    return f.resolution.trim();
  }
  if (f.format_note && f.format_note.trim()) {
    return f.format_note.trim();
  }
  if (typeof f.width === 'number' && f.width > 0 && typeof f.height === 'number' && f.height > 0) {
    return `${f.width}x${f.height}`;
  }
  if (typeof f.height === 'number' && f.height > 0) {
    return `${f.height}p`;
  }
  const formatId = f.format_id?.trim() || '';
  if (/^sd(?:$|[_\-.])/i.test(formatId)) {
    return 'SD';
  }
  const hdMatch = formatId.match(/^(hd|fhd|uhd)(?:$|[_\-.])/i);
  if (hdMatch) {
    return hdMatch[1].toUpperCase();
  }
  return 'Unknown';
}

export function parseResolutionHeight(resolution: string, width?: number, height?: number): number {
  if (typeof height === 'number' && height > 0) return height;
  if (resolution) {
    const dimMatch = resolution.match(/(\d+)\s*[xX×]\s*(\d+)/);
    if (dimMatch) {
      return parseInt(dimMatch[2], 10) || 0;
    }
    const pMatch = resolution.match(/\b(\d{3,4})p\b/i);
    if (pMatch) {
      return parseInt(pMatch[1], 10) || 0;
    }
    if (/\b(?:4k|uhd)\b/i.test(resolution)) return 2160;
    if (/\b(?:2k|qhd)\b/i.test(resolution)) return 1440;
    if (/\bfhd\b/i.test(resolution)) return 1080;
    if (/\bhd\b/i.test(resolution)) return 720;
  }
  if (typeof width === 'number' && width > 0) {
    return Math.round((width * 9) / 16);
  }
  return 0;
}

function createSidecarTaskId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface ParsedYtdlpProgress {
  downloadedBytes?: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
  percent?: number;
}

const PDM_PROGRESS_PREFIX = 'PDM_PROGRESS:';

function parseOptionalNonNegNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/%$/, '').trim();
  if (!cleaned || cleaned === 'NA' || cleaned === 'None' || cleaned === 'N/A' || cleaned === 'unknown') {
    return undefined;
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return num;
}

/**
 * Parses structured yt-dlp `--progress-template` output:
 * `PDM_PROGRESS:<downloaded>|<total>|<total_estimate>|<speed>|<percent_str>`
 */
export function parseYtdlpProgressLine(line: string): ParsedYtdlpProgress | null {
  if (typeof line !== 'string') return null;
  const idx = line.indexOf(PDM_PROGRESS_PREFIX);
  if (idx === -1) return null;
  const payload = line.slice(idx + PDM_PROGRESS_PREFIX.length).trim();
  const parts = payload.split('|');
  if (parts.length < 5) return null;

  const downloadedBytes = parseOptionalNonNegNumber(parts[0]);
  const totalExact = parseOptionalNonNegNumber(parts[1]);
  const totalEstimate = parseOptionalNonNegNumber(parts[2]);
  const totalBytes = totalExact && totalExact > 0 ? totalExact : totalEstimate;
  const speedBytesPerSec = parseOptionalNonNegNumber(parts[3]);
  const percent = parseOptionalNonNegNumber(parts[4]);

  if (
    downloadedBytes === undefined &&
    totalBytes === undefined &&
    speedBytesPerSec === undefined &&
    percent === undefined
  ) {
    return null;
  }

  return {
    ...(downloadedBytes !== undefined ? { downloadedBytes: Math.round(downloadedBytes) } : {}),
    ...(totalBytes !== undefined ? { totalBytes: Math.round(totalBytes) } : {}),
    ...(speedBytesPerSec !== undefined ? { speedBytesPerSec: Math.round(speedBytesPerSec) } : {}),
    ...(percent !== undefined ? { percent: Math.min(100, Math.max(0, percent)) } : {}),
  };
}

export interface DownloadMediaStreamProgress {
  taskId?: string;
  line?: string;
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
}

const SAFE_SUBTITLE_LANG_RE = /^(?!-)[a-zA-Z0-9_-]{1,20}$/;

interface RawSubtitleEntry {
  ext?: string;
  url?: string;
}

function pickPreferredSubtitleEntry(entries: unknown): { ext: 'srt' | 'vtt'; url: string } | null {
  if (!Array.isArray(entries)) return null;
  let vttFallback: { ext: 'vtt'; url: string } | null = null;
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as RawSubtitleEntry;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    const ext = typeof entry.ext === 'string' ? entry.ext.trim().toLowerCase() : '';
    if (!url || !isSafeHttpUrl(url)) continue;
    if (ext === 'srt') {
      return { ext: 'srt', url };
    }
    if (ext === 'vtt' && !vttFallback) {
      vttFallback = { ext: 'vtt', url };
    }
  }
  return vttFallback;
}

export function parseSubtitleTracks(
  manualSubtitles: unknown,
  automaticCaptions: unknown
): YtDlpSubtitleTrack[] {
  const byBase = new Map<string, YtDlpSubtitleTrack>();

  const ingest = (source: unknown, isAuto: boolean) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    for (const [rawLang, entries] of Object.entries(source as Record<string, unknown>)) {
      const lang = rawLang.trim();
      if (!SAFE_SUBTITLE_LANG_RE.test(lang)) continue;
      const picked = pickPreferredSubtitleEntry(entries);
      if (!picked) continue;
      const base = normalizeLanguageBase(lang);
      const dedupeKey = base !== 'und' ? base : lang.toLowerCase();
      const existing = byBase.get(dedupeKey);
      // Manual always wins over auto; first match within same tier wins
      if (existing && (!existing.isAuto || isAuto)) continue;
      byBase.set(dedupeKey, {
        lang,
        iso639_2: toIso639_2(lang),
        label: getLanguageLabel(lang, undefined, 'Unknown Language'),
        isAuto,
        ext: picked.ext,
        url: picked.url,
      });
    }
  };

  ingest(manualSubtitles, false);
  ingest(automaticCaptions, true);

  return Array.from(byBase.values()).sort((a, b) => {
    if (a.isAuto !== b.isAuto) return a.isAuto ? 1 : -1;
    const labelDiff = a.label.localeCompare(b.label);
    if (labelDiff !== 0) return labelDiff;
    return a.lang.localeCompare(b.lang);
  });
}

export interface DownloadMediaStreamOptions {
  taskId?: string;
  url: string;
  outputDir?: string;
  filename?: string;
  formatId?: string;
  rangeProxyTarget?: string;
  headers?: string[] | Record<string, string>;
  cookies?: string;
  userAgent?: string;
  referrer?: string;
  subtitleLangs?: string[];
  includeAutoSubs?: boolean;
  embedSubs?: boolean;
  embedChapters?: boolean;
  embedThumbnail?: boolean;
  onProgress?: (payload: DownloadMediaStreamProgress) => void;
}

function normalizeRangeProxyTarget(rawTarget?: string): string | undefined {
  if (!rawTarget || typeof rawTarget !== 'string') return undefined;
  const trimmed = rawTarget.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const streamMatch = parsed.pathname.match(/\/stream\/([^/?#]+)/);
    if (streamMatch?.[1]) {
      return streamMatch[1];
    }
  } catch {
    // Already a bare token
  }
  return trimmed;
}

export async function cancelSidecarTask(taskId: string): Promise<boolean> {
  if (!taskId || typeof taskId !== 'string') return false;
  assertTauriRuntime();
  return invoke<boolean>('cancel_sidecar_task', { taskId: taskId.trim() });
}

export async function downloadMediaStream(options: DownloadMediaStreamOptions): Promise<{ code: number; stdout: string; stderr: string; path?: string }> {
  const {
    url,
    outputDir,
    filename,
    formatId,
    rangeProxyTarget,
    headers,
    cookies,
    userAgent,
    referrer,
    subtitleLangs,
    includeAutoSubs,
    embedSubs,
    embedChapters,
    embedThumbnail,
    onProgress,
  } = options;
  const hasRangeProxyTarget = typeof rangeProxyTarget === 'string' && rangeProxyTarget.trim().length > 0;
  const urlValid = hasRangeProxyTarget ? isSafeHttpUrl(url) : isPublicHttpUrl(url);
  if (!urlValid) {
    throw new Error(
      hasRangeProxyTarget
        ? 'Invalid stream URL: only HTTP/HTTPS URLs are supported.'
        : 'Invalid stream URL: only public HTTP/HTTPS URLs are supported.'
    );
  }
  assertTauriRuntime();

  const safeFilename = filename && filename.trim() ? decodeFilename(filename) : undefined;
  const normalizedProxyToken = normalizeRangeProxyTarget(rangeProxyTarget);
  const taskId = options.taskId && options.taskId.trim() ? options.taskId.trim() : createSidecarTaskId('ytdlp');
  const authFields = buildExtractInvokePayload(url, { headers, cookies, userAgent, referrer });

  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<DownloadMediaStreamProgress>('ytdlp-download-progress', (event) => {
      if (event.payload?.taskId !== taskId) return;
      const parsed = event.payload.line ? parseYtdlpProgressLine(event.payload.line) : null;
      if (parsed) {
        onProgress?.({
          ...event.payload,
          ...(parsed.percent !== undefined ? { progress: parsed.percent } : {}),
          ...(parsed.downloadedBytes !== undefined ? { downloadedBytes: parsed.downloadedBytes } : {}),
          ...(parsed.totalBytes !== undefined ? { totalBytes: parsed.totalBytes } : {}),
          ...(parsed.speedBytesPerSec !== undefined ? { speedBytesPerSec: parsed.speedBytesPerSec } : {}),
        });
      } else {
        onProgress?.(event.payload);
      }
    });

    const output = await invoke<{ code: number; stdout: string; stderr: string; path?: string }>('ytdlp_download_media_stream', {
      taskId,
      streamUrl: url.trim(),
      outputDir,
      filename: safeFilename,
      formatId,
      rangeProxyTarget: normalizedProxyToken,
      ...(authFields.cookies ? { cookies: authFields.cookies } : {}),
      ...(authFields.userAgent ? { userAgent: authFields.userAgent } : {}),
      ...(authFields.referrer ? { referrer: authFields.referrer } : {}),
      ...(subtitleLangs && subtitleLangs.length > 0 ? { subtitleLangs } : {}),
      ...(includeAutoSubs ? { includeAutoSubs: true } : {}),
      ...(embedSubs ? { embedSubs: true } : {}),
      ...(embedChapters ? { embedChapters: true } : {}),
      ...(embedThumbnail ? { embedThumbnail: true } : {}),
    });

    if (output.code !== 0) {
      throw new Error(`yt-dlp download failed with code ${output.code}: ${output.stderr}`);
    }

    return {
      code: output.code ?? 0,
      stdout: output.stdout ?? '',
      stderr: output.stderr ?? '',
      ...(output.path ? { path: output.path } : {}),
    };
  } catch (error) {
    console.error("[yt-dlp] downloadMediaStream failed:", error);
    throw error;
  } finally {
    if (unlisten) {
      unlisten();
    }
  }
}

export interface ExtractVideoInfoOptions {
  headers?: string[] | Record<string, string>;
  cookies?: string;
  userAgent?: string;
  referrer?: string;
}

const MAX_COOKIES_LENGTH = 32 * 1024;
const MAX_HEADER_FIELD_LENGTH = 1024;
const stripControlChars = (value: string): string => value.replace(/[\x00-\x1f\x7f]/g, '').trim();

function buildExtractInvokePayload(
  videoUrl: string,
  options?: ExtractVideoInfoOptions
): { videoUrl: string; cookies?: string; userAgent?: string; referrer?: string } {
  const payload: { videoUrl: string; cookies?: string; userAgent?: string; referrer?: string } = {
    videoUrl: videoUrl.trim(),
  };
  if (!options) return payload;

  let cookies = typeof options.cookies === 'string' ? stripControlChars(options.cookies) : '';
  let userAgent = typeof options.userAgent === 'string' ? stripControlChars(options.userAgent) : '';
  let referrer = typeof options.referrer === 'string' ? stripControlChars(options.referrer) : '';

  const applyHeader = (rawKey: string, rawVal: string) => {
    const key = rawKey.trim().toLowerCase();
    const val = stripControlChars(rawVal);
    if (!val) return;
    if (key === 'cookie' && !cookies) cookies = val;
    else if (key === 'user-agent' && !userAgent) userAgent = val;
    else if (key === 'referer' && !referrer) referrer = val;
  };

  if (Array.isArray(options.headers)) {
    for (const line of options.headers) {
      if (typeof line !== 'string') continue;
      const cleaned = line.replace(/[\x00-\x1f\x7f]/g, '');
      const colonIdx = cleaned.indexOf(':');
      if (colonIdx <= 0) continue;
      applyHeader(cleaned.slice(0, colonIdx), cleaned.slice(colonIdx + 1));
    }
  } else if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (typeof v !== 'string') continue;
      applyHeader(k, v);
    }
  }

  if (cookies) payload.cookies = cookies.slice(0, MAX_COOKIES_LENGTH);
  if (userAgent) payload.userAgent = userAgent.slice(0, MAX_HEADER_FIELD_LENGTH);
  if (referrer) {
    const cappedReferrer = referrer.slice(0, MAX_HEADER_FIELD_LENGTH);
    if (isSafeHttpUrl(cappedReferrer)) payload.referrer = cappedReferrer;
  }
  return payload;
}

export interface YtDlpPlaylistEntry {
  id: string;
  title: string;
  url: string;
  duration?: number;
  thumbnail?: string;
}

export interface YtDlpPlaylistInfo {
  title: string;
  entries: YtDlpPlaylistEntry[];
  truncated: boolean;
}

export interface ExtractPlaylistInfoOptions {
  maxItems?: number;
  cookies?: string;
  userAgent?: string;
  referer?: string;
}

const DEFAULT_PLAYLIST_MAX_ITEMS = 50;
const MAX_PLAYLIST_MAX_ITEMS = 200;
const YOUTUBE_VIDEO_ID_RE = /^[\w-]{11}$/;

function resolvePlaylistEntryUrl(rawEntry: Record<string, unknown>, playlistUrl: string): string | null {
  const rawUrl = typeof rawEntry.url === 'string' ? rawEntry.url.trim() : '';
  if (rawUrl && isSafeHttpUrl(rawUrl) && isPublicHttpUrl(rawUrl)) {
    return rawUrl;
  }
  const rawWebpageUrl = typeof rawEntry.webpage_url === 'string' ? rawEntry.webpage_url.trim() : '';
  if (rawWebpageUrl && isSafeHttpUrl(rawWebpageUrl) && isPublicHttpUrl(rawWebpageUrl)) {
    return rawWebpageUrl;
  }
  if (isYouTubePageUrl(playlistUrl)) {
    const candidateId =
      (rawUrl && YOUTUBE_VIDEO_ID_RE.test(rawUrl) ? rawUrl : '') ||
      (typeof rawEntry.id === 'string' && YOUTUBE_VIDEO_ID_RE.test(rawEntry.id.trim())
        ? rawEntry.id.trim()
        : '');
    if (candidateId) {
      return `https://www.youtube.com/watch?v=${candidateId}`;
    }
  }
  return null;
}

export async function extractPlaylistInfo(
  playlistUrl: string,
  options?: ExtractPlaylistInfoOptions
): Promise<YtDlpPlaylistInfo> {
  if (!isPublicHttpUrl(playlistUrl)) {
    throw new Error('Invalid playlist URL: only public HTTP/HTTPS URLs are supported.');
  }
  assertTauriRuntime();

  const rawMaxItems = options?.maxItems;
  if (rawMaxItems !== undefined) {
    if (typeof rawMaxItems !== 'number' || !Number.isInteger(rawMaxItems)) {
      throw new Error(`Invalid maxItems: must be an integer between 1 and ${MAX_PLAYLIST_MAX_ITEMS}.`);
    }
  }
  const maxItems = rawMaxItems ?? DEFAULT_PLAYLIST_MAX_ITEMS;
  if (maxItems < 1 || maxItems > MAX_PLAYLIST_MAX_ITEMS) {
    throw new Error(`Invalid maxItems: must be an integer between 1 and ${MAX_PLAYLIST_MAX_ITEMS}.`);
  }

  const payload: {
    url: string;
    maxItems: number;
    cookies?: string;
    userAgent?: string;
    referer?: string;
  } = {
    url: playlistUrl.trim(),
    maxItems,
  };

  if (options?.cookies) {
    const cleaned = stripControlChars(options.cookies);
    if (cleaned) payload.cookies = cleaned.slice(0, MAX_COOKIES_LENGTH);
  }
  if (options?.userAgent) {
    const cleaned = stripControlChars(options.userAgent);
    if (cleaned) payload.userAgent = cleaned.slice(0, MAX_HEADER_FIELD_LENGTH);
  }
  if (options?.referer) {
    const cleaned = stripControlChars(options.referer).slice(0, MAX_HEADER_FIELD_LENGTH);
    if (cleaned && isSafeHttpUrl(cleaned)) payload.referer = cleaned;
  }

  const stdout = await invoke<string>('ytdlp_extract_playlist', payload);
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Unexpected playlist JSON payload');
    }
    data = parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Failed to parse yt-dlp playlist output: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const rawEntries = Array.isArray(data.entries) ? data.entries : [];
  const entries: YtDlpPlaylistEntry[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawEntries.length; i++) {
    const item = rawEntries[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawEntry = item as Record<string, unknown>;
    const resolvedUrl = resolvePlaylistEntryUrl(rawEntry, playlistUrl);
    if (!resolvedUrl) continue;
    const baseId =
      typeof rawEntry.id === 'string' && rawEntry.id.trim()
        ? rawEntry.id.trim()
        : `${i}-${resolvedUrl}`;
    const id = seenIds.has(baseId) ? `${baseId}-${i}` : baseId;
    seenIds.add(id);
    const title =
      typeof rawEntry.title === 'string' && rawEntry.title.trim()
        ? rawEntry.title.trim()
        : `Item ${i + 1}`;
    const duration =
      typeof rawEntry.duration === 'number' && Number.isFinite(rawEntry.duration) && rawEntry.duration > 0
        ? rawEntry.duration
        : undefined;
    const rawThumb = typeof rawEntry.thumbnail === 'string' ? rawEntry.thumbnail.trim() : '';
    const thumbnail = rawThumb && isSafeHttpUrl(rawThumb) ? rawThumb : undefined;
    entries.push({
      id,
      title,
      url: resolvedUrl,
      ...(duration !== undefined ? { duration } : {}),
      ...(thumbnail !== undefined ? { thumbnail } : {}),
    });
  }

  const title =
    typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'Playlist';
  const truncated = rawEntries.length >= maxItems;

  return {
    title,
    entries,
    truncated,
  };
}

export const ytdlpClient = {
  /**
   * Extracts direct video stream URLs and metadata from a given URL using yt-dlp.
   */
  async extractVideoInfo(videoUrl: string, options?: ExtractVideoInfoOptions): Promise<YtDlpVideoInfo> {
    if (!isPublicHttpUrl(videoUrl)) {
      throw new Error('Invalid video URL: only public HTTP/HTTPS URLs are supported.');
    }
    assertTauriRuntime();

    console.log(`[yt-dlp] Extracting info for ${redactUrlForLog(videoUrl)}...`);

    try {
      const stdout = await invoke<string>(
        'ytdlp_extract_info',
        buildExtractInvokePayload(videoUrl, options)
      );

      const data = JSON.parse(stdout);

      const durationSec = isPositiveFinite(data.duration) ? data.duration : 0;
      let availableFormats: YtDlpFormat[] = [];
      if (data.formats && Array.isArray(data.formats)) {
        const groupedAudioTracks = groupAudioTracksByLanguage(data.formats as RawFormat[], durationSec);
        const primaryAudioTrack = groupedAudioTracks[0];
        const totalAudioFileSize = groupedAudioTracks.reduce((sum, t) => sum + (t.fileSize || 0), 0);

        const directHttpRaw = (data.formats as RawFormat[]).filter(
          (f: RawFormat) => f.vcodec !== 'none' && f.url && isDirectHttp(f)
        );
        const manifestRaw =
          directHttpRaw.length === 0
            ? (data.formats as RawFormat[]).filter((f: RawFormat) => {
                if (f.vcodec === 'none' || !f.url) return false;
                const proto = getStreamProtocol(f);
                return proto === 'hls' || proto === 'dash';
              })
            : [];
        const selectedRawFormats = directHttpRaw.length > 0 ? directHttpRaw : manifestRaw;

        const formatCandidates: Array<{ format: YtDlpFormat; tbr: number }> = selectedRawFormats.map(
          (f: RawFormat) => {
            const hasAudio = f.acodec !== 'none';
            const streamProtocol = getStreamProtocol(f) || 'http';
            // We force mp4 container for muxed results
            const finalExt = !hasAudio || streamProtocol !== 'http' ? 'mp4' : (f.ext || 'mp4');
            const rawHttpHeaders = f.http_headers || data.http_headers;
            const sanitizedHeaders =
              rawHttpHeaders && typeof rawHttpHeaders === 'object'
                ? sanitizeHeaderRecord(rawHttpHeaders as Record<string, unknown>)
                : undefined;
            const httpHeaders =
              sanitizedHeaders && Object.keys(sanitizedHeaders).length > 0
                ? sanitizedHeaders
                : undefined;
            const videoFileSize = getRawFormatSize(f, durationSec);
            const combinedFileSize =
              videoFileSize + (!hasAudio && streamProtocol === 'http' ? totalAudioFileSize : 0);

            const format: YtDlpFormat = {
              format_id: f.format_id || 'unknown',
              ext: finalExt,
              resolution: formatResolutionFromDimensions(f),
              width: f.width,
              height: f.height,
              fileSize: combinedFileSize,
              ...(!hasAudio ? { videoFileSize } : {}),
              url: f.url!,
              streamProtocol,
              audioUrl:
                !hasAudio && streamProtocol === 'http' && primaryAudioTrack
                  ? primaryAudioTrack.url
                  : undefined,
              ...(!hasAudio && streamProtocol === 'http' && groupedAudioTracks.length > 0
                ? { audioTracks: groupedAudioTracks }
                : {}),
              ...(httpHeaders ? { httpHeaders } : {}),
            };
            return { format, tbr: getRawFormatBitrate(f) };
          }
        );

        // Deduplicate formats with the same resolution (keep highest fileSize, then highest tbr)
        const uniqueFormats = new Map<string, { format: YtDlpFormat; tbr: number }>();
        for (const candidate of formatCandidates) {
          const existing = uniqueFormats.get(candidate.format.resolution);
          if (
            !existing ||
            candidate.format.fileSize > existing.format.fileSize ||
            (candidate.format.fileSize === existing.format.fileSize && candidate.tbr > existing.tbr)
          ) {
            uniqueFormats.set(candidate.format.resolution, candidate);
          }
        }
        availableFormats = Array.from(uniqueFormats.values(), (entry) => entry.format);

        // Sort by resolution descending
        availableFormats.sort((a, b) => {
          const heightA = parseResolutionHeight(a.resolution, a.width, a.height);
          const heightB = parseResolutionHeight(b.resolution, b.width, b.height);
          return heightB - heightA;
        });
      }

      // Determine the best direct URL.
      // yt-dlp JSON has 'url' or 'requested_downloads' array depending on format requested.
      let directUrl = (data.url && isDirectHttp({ url: data.url, protocol: data.protocol })) ? data.url : undefined;
      let fileSize = getRawFormatSize(data as RawFormat, durationSec);
      let ext = data.ext || 'mp4';

      if (!directUrl && data.requested_downloads && data.requested_downloads.length > 0) {
        const reqDownload = data.requested_downloads[0];
        if (reqDownload.requested_formats && reqDownload.requested_formats.length > 0) {
          const firstDirect = reqDownload.requested_formats.find((f: RawFormat) => isDirectHttp(f));
          if (firstDirect) {
            directUrl = firstDirect.url;
            fileSize = reqDownload.requested_formats.reduce(
              (acc: number, f: RawFormat) => acc + getRawFormatSize(f, durationSec),
              0
            );
            ext = reqDownload.ext || ext;
          }
        } else if (isDirectHttp(reqDownload)) {
          directUrl = reqDownload.url;
          fileSize = getRawFormatSize(reqDownload as RawFormat, durationSec) || fileSize;
          ext = reqDownload.ext || ext;
        }
      }

      // Fallback: If directUrl is missing or not direct http, fallback to availableFormats[0]?.url
      if (!directUrl && availableFormats.length > 0) {
        directUrl = availableFormats[0].url;
        fileSize = availableFormats[0].fileSize || fileSize;
        ext = availableFormats[0].ext || ext;
      }
      // Last-resort fallback: accept top-level manifest URL if yt-dlp returned no formats array
      if (!directUrl && data.url && getStreamProtocol({ url: data.url, protocol: data.protocol })) {
        directUrl = data.url;
        ext = data.ext || 'mp4';
      }

      if (!fileSize && availableFormats.length > 0) {
        fileSize = availableFormats.find((f) => f.url === directUrl)?.fileSize || availableFormats[0].fileSize || 0;
      }

      if (!directUrl) {
        throw new Error('Could not find a direct stream URL in the yt-dlp response.');
      }

      const safeThumbnail = typeof data.thumbnail === 'string' && isSafeHttpUrl(data.thumbnail)
        ? data.thumbnail.trim()
        : '';
      const subtitles = parseSubtitleTracks(data.subtitles, data.automatic_captions);
      const hasChapters = Array.isArray(data.chapters) && data.chapters.length > 0;

      return {
        title: data.title || 'Unknown Video',
        thumbnail: safeThumbnail,
        url: directUrl,
        fileSize,
        duration: data.duration || 0,
        ext,
        formats: availableFormats,
        ...(subtitles.length > 0 ? { subtitles } : {}),
        ...(hasChapters ? { hasChapters: true } : {}),
      };

    } catch (error) {
      console.error("[yt-dlp] Extraction failed:", error);
      throw error;
    }
  },
  extractPlaylistInfo,
  downloadMediaStream,
  cancelSidecarTask
};
