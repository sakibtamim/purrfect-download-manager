import type { Aria2Download } from '@/lib/aria2Client';
import { decodeFilename, isSafeHttpUrl } from '@/lib/utils';
import type { BatchDownloadItem, DownloadMetadata } from '@/store/types';

export const MAX_QUEUE_FILE_BYTES = 2 * 1024 * 1024;
export const QUEUE_EXPORT_VERSION = 1;

export interface ParsedQueueResult {
  items: BatchDownloadItem[];
  rejectedCount: number;
}

export interface SerializedQueueItem {
  url: string;
  filename?: string;
}

export interface SerializedQueuePayload {
  version: typeof QUEUE_EXPORT_VERSION;
  exportedAt: string;
  items: SerializedQueueItem[];
}

export interface QueueFileContent {
  name: string;
  content: string;
}

function isLoopbackRangeProxyUrl(trimmed: string): boolean {
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return (host === '127.0.0.1' || host === '[::1]') && parsed.pathname.startsWith('/stream/');
  } catch {
    return false;
  }
}

function isExportableSafeUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!isSafeHttpUrl(trimmed)) return false;
  if (isLoopbackRangeProxyUrl(trimmed)) return false;
  return true;
}

function sanitizeOptionalFilename(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const sanitized = decodeFilename(trimmed);
  if (!sanitized || sanitized === '.' || sanitized === '..' || sanitized === 'Unknown') {
    return undefined;
  }
  return sanitized;
}

function getUtf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Parses newline-delimited plain-text URLs.
 * Trims lines, skips blanks and `#` comments, validates HTTP(S) URLs while excluding
 * loopback range-proxy URIs, and preserves first-seen order while deduplicating.
 */
export function parsePlainTextUrls(text: string): ParsedQueueResult {
  if (typeof text !== 'string' || getUtf8ByteLength(text) > MAX_QUEUE_FILE_BYTES) {
    return { items: [], rejectedCount: 1 };
  }

  const items: BatchDownloadItem[] = [];
  const seen = new Set<string>();
  let rejectedCount = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (!isExportableSafeUrl(line)) {
      rejectedCount += 1;
      continue;
    }
    if (seen.has(line)) {
      continue;
    }
    seen.add(line);
    items.push({ url: line });
  }

  return { items, rejectedCount };
}

/**
 * Parses a versioned queue JSON payload (`{ version: 1, items: [{ url, filename?, headers? }] }`).
 * Explicitly ignores untrusted `dir` fields and strips/ignores all headers/cookies/auth fields.
 */
export function parseQueueJson(raw: string): ParsedQueueResult {
  if (typeof raw !== 'string' || getUtf8ByteLength(raw) > MAX_QUEUE_FILE_BYTES) {
    return { items: [], rejectedCount: 1 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { items: [], rejectedCount: 1 };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { items: [], rejectedCount: 1 };
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== QUEUE_EXPORT_VERSION || !Array.isArray(record.items)) {
    return { items: [], rejectedCount: 1 };
  }

  const items: BatchDownloadItem[] = [];
  const seen = new Set<string>();
  let rejectedCount = 0;

  for (const entry of record.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      rejectedCount += 1;
      continue;
    }
    const itemRecord = entry as Record<string, unknown>;
    if (!isExportableSafeUrl(itemRecord.url)) {
      rejectedCount += 1;
      continue;
    }
    const url = itemRecord.url.trim();
    if (seen.has(url)) {
      continue;
    }
    seen.add(url);

    // Intentionally ignore `dir`, `headers`, `cookies`, Authorization, and Proxy-Authorization.
    const filename = sanitizeOptionalFilename(itemRecord.filename);
    if (filename) {
      items.push({ url, filename });
    } else {
      items.push({ url });
    }
  }

  return { items, rejectedCount };
}

/**
 * Parses a picked queue file based on its extension (`.json` vs `.txt`).
 */
export function parseQueueFileContent(name: string, content: string): ParsedQueueResult {
  const lower = (name || '').trim().toLowerCase();
  if (lower.endsWith('.json')) {
    return parseQueueJson(content);
  }
  return parsePlainTextUrls(content);
}

function extractExportableUrl(dl: Aria2Download, meta?: DownloadMetadata): string | undefined {
  const candidates = [
    meta?.downloadUrl,
    dl.files?.[0]?.uris?.[0]?.uri,
    meta?.sourceUrl,
  ];
  for (const candidate of candidates) {
    if (isExportableSafeUrl(candidate)) {
      return candidate.trim();
    }
  }
  return undefined;
}

function extractExportableFilename(dl: Aria2Download, meta?: DownloadMetadata): string | undefined {
  const fromTitle = sanitizeOptionalFilename(meta?.title);
  if (fromTitle) return fromTitle;
  const rawPath = dl.files?.[0]?.path;
  if (typeof rawPath === 'string' && rawPath.trim()) {
    return sanitizeOptionalFilename(rawPath);
  }
  return undefined;
}

/**
 * Serializes downloads as newline-separated safe HTTP(S) URLs, deduped and excluding
 * loopback range-proxy URIs.
 */
export function serializeQueueTxt(
  downloads: Aria2Download[],
  metadata?: Record<string, DownloadMetadata>
): string {
  const urls: string[] = [];
  const seen = new Set<string>();

  for (const dl of downloads) {
    const url = extractExportableUrl(dl, metadata?.[dl.gid]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }

  return urls.join('\n');
}

/**
 * Serializes downloads into a versioned JSON queue object containing only safe HTTP(S)
 * URLs and sanitized optional filenames (no loopback proxy URIs, dirs, or sensitive headers).
 */
export function serializeQueueJson(
  downloads: Aria2Download[],
  metadata?: Record<string, DownloadMetadata>
): string {
  const items: SerializedQueueItem[] = [];
  const seen = new Set<string>();

  for (const dl of downloads) {
    const meta = metadata?.[dl.gid];
    const url = extractExportableUrl(dl, meta);
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const filename = extractExportableFilename(dl, meta);
    if (filename) {
      items.push({ url, filename });
    } else {
      items.push({ url });
    }
  }

  const payload: SerializedQueuePayload = {
    version: QUEUE_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    items,
  };

  return JSON.stringify(payload, null, 2);
}
