import type { Aria2Download, Aria2FileServers } from '@/lib/aria2Client';
import type { CompletionOptions } from '@/store/types';
import { LOOPBACK_RANGE_PROXY_RE } from '@/store/slices/rangeProxyHelpers';

export interface ProgressServerRow {
  index: number;
  uri: string;
  speedBytesPerSec: number;
  status: 'receiving' | 'connected';
}

export interface CompletionActionDeps {
  notify: (title: string, body: string) => Promise<void>;
  openFile: (filePath: string) => Promise<void>;
  revealInFolder: (filePath?: string, dir?: string) => Promise<void>;
}

const DEFAULT_SEGMENT_BUCKETS = 48;
const MIN_SPEED_LIMIT_KBPS = 1;
const MAX_SPEED_LIMIT_KBPS = 1_000_000;

/**
 * Decodes an aria2 hex bitfield string into per-piece completion booleans.
 */
export function decodeBitfield(bitfieldStr: string, numPieces: number): boolean[] {
  if (!bitfieldStr || numPieces <= 0) {
    return [];
  }
  const pieces: boolean[] = [];
  for (let i = 0; i < bitfieldStr.length; i++) {
    const val = parseInt(bitfieldStr[i], 16);
    if (Number.isNaN(val)) {
      pieces.push(false, false, false, false);
      continue;
    }
    pieces.push((val & 8) !== 0);
    pieces.push((val & 4) !== 0);
    pieces.push((val & 2) !== 0);
    pieces.push((val & 1) !== 0);
  }
  return pieces.slice(0, numPieces);
}

/**
 * Aggregates a piece bitfield into horizontal segment buckets (0..1 completion ratio each)
 * suitable for an IDM-style multi-segment progress bar.
 */
export function buildSegmentBuckets(
  bitfieldStr: string,
  numPieces: number,
  bucketCount: number = DEFAULT_SEGMENT_BUCKETS
): number[] {
  const safeBuckets = Math.max(1, Math.min(128, Math.round(bucketCount)));
  if (numPieces <= 0 || !bitfieldStr) {
    return [];
  }
  const pieces = decodeBitfield(bitfieldStr, numPieces);
  if (pieces.length === 0) {
    return [];
  }
  const effectiveBuckets = Math.min(safeBuckets, pieces.length);
  const result: number[] = [];
  for (let b = 0; b < effectiveBuckets; b++) {
    const start = Math.floor((b * pieces.length) / effectiveBuckets);
    const end = Math.max(start + 1, Math.floor(((b + 1) * pieces.length) / effectiveBuckets));
    let done = 0;
    for (let i = start; i < end && i < pieces.length; i++) {
      if (pieces[i]) done++;
    }
    const span = Math.max(1, Math.min(end, pieces.length) - start);
    result.push(done / span);
  }
  return result;
}

const STREAM_PROXY_PREFIX_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/stream\//i;

/**
 * Returns true when uri targets the local loopback range-proxy `/stream/` endpoint
 * (matching 127.0.0.1, localhost, or [::1], case-insensitively and ignoring query strings).
 */
export function isLoopbackProxyUri(uri: string): boolean {
  if (typeof uri !== 'string') return false;
  const trimmed = uri.trim();
  if (!trimmed) return false;
  return LOOPBACK_RANGE_PROXY_RE.test(trimmed) || STREAM_PROXY_PREFIX_RE.test(trimmed);
}

/**
 * Returns a clean, token-free upstream hostname label (or a neutral fallback)
 * for display in the progress server table.
 */
export function formatMaskedUpstreamLabel(displayUpstreamUrl?: string): string {
  const candidate = displayUpstreamUrl?.trim();
  if (candidate && !isLoopbackProxyUri(candidate)) {
    try {
      const host = new URL(candidate).hostname.replace(/^www\./i, '');
      if (host) {
        return host;
      }
    } catch {
      // Fall through to generic label
    }
  }
  return 'Download server';
}

/**
 * Returns an honest status label for the placeholder server row when aria2 reports 0 active sockets.
 */
export function resolveEmptyServerStatusLabel(status?: Aria2Download['status']): string {
  switch (status) {
    case 'paused':
      return 'Paused';
    case 'waiting':
      return 'Waiting...';
    case 'active':
      return 'Connecting...';
    case 'error':
    case 'removed':
      return 'Stopped';
    case 'complete':
      return 'Complete';
    default:
      return 'No active connections';
  }
}

/**
 * Replaces an internal loopback range-proxy URL (which contains a session token)
 * with a clean upstream host label.
 */
function formatServerDisplayUri(rawUri: string, displayUpstreamUrl?: string): string {
  if (!isLoopbackProxyUri(rawUri)) {
    return rawUri;
  }
  const host = formatMaskedUpstreamLabel(displayUpstreamUrl);
  return host === 'Download server' ? 'PDM Range Proxy' : `${host} (Range Proxy)`;
}

/**
 * Maps raw aria2.getServers(gid) file server lists into honest display rows
 * without fabricating per-socket byte counts or leaking loopback proxy tokens.
 */
export function mapServerRows(
  fileServers: Aria2FileServers[] | null | undefined,
  displayUpstreamUrl?: string
): ProgressServerRow[] {
  if (!Array.isArray(fileServers) || fileServers.length === 0) {
    return [];
  }
  const rows: ProgressServerRow[] = [];
  let rowIndex = 1;
  for (const fileEntry of fileServers) {
    if (!fileEntry || !Array.isArray(fileEntry.servers)) continue;
    for (const srv of fileEntry.servers) {
      if (!srv) continue;
      const rawUri = (srv.currentUri || srv.uri || '').trim();
      if (!rawUri) continue;
      const uri = formatServerDisplayUri(rawUri, displayUpstreamUrl);
      const parsedSpeed = parseInt(srv.downloadSpeed, 10);
      const speedBytesPerSec = Number.isFinite(parsedSpeed) && parsedSpeed > 0 ? parsedSpeed : 0;
      rows.push({
        index: rowIndex++,
        uri,
        speedBytesPerSec,
        status: speedBytesPerSec > 0 ? 'receiving' : 'connected',
      });
    }
  }
  return rows;
}

/**
 * Formats the compact OS window title shown for a standalone progress window.
 */
export function formatProgressTitle(pct: number, filename: string): string {
  const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0;
  const safeName = filename.trim() || 'Download';
  return `${clamped}% ${safeName}`;
}

/**
 * Clamps a user-entered speed limit in KB/s to the supported aria2 per-download range.
 */
export function clampSpeedLimitKbps(raw: number, fallback = 512): number {
  if (!Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(MIN_SPEED_LIMIT_KBPS, Math.min(MAX_SPEED_LIMIT_KBPS, Math.round(raw)));
}

/**
 * Parses an aria2 max-download-limit value (e.g. "0", "512K", "2M", "1048576") into KB/s.
 * Returns null when unlimited ("0" or empty).
 */
export function parseAria2LimitToKbps(raw?: string): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed || trimmed === '0') return null;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)([KMG]?)$/);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = match[2];
  let kbps = num;
  if (unit === '') {
    kbps = num / 1024;
  } else if (unit === 'M') {
    kbps = num * 1024;
  } else if (unit === 'G') {
    kbps = num * 1024 * 1024;
  }
  return clampSpeedLimitKbps(kbps);
}

/**
 * Returns the concise IDM-style status label for the standalone progress window.
 */
export function resolveProgressStatusLabel(
  status: Aria2Download['status'],
  speedBytesPerSec: number,
  completedLength: number
): string {
  switch (status) {
    case 'active':
      if (speedBytesPerSec > 0) return 'Receiving data...';
      if (completedLength > 0) return 'Buffering / Flushing disk...';
      return 'Connecting...';
    case 'waiting':
      return 'Waiting...';
    case 'paused':
      return 'Paused';
    case 'complete':
      return 'Complete';
    case 'muxing':
      return 'Merging audio & video...';
    case 'removed':
      return 'Cancelled';
    case 'error':
      return 'Error';
    default:
      return 'Connecting...';
  }
}

export const MAX_EXECUTED_COMPLETION_GIDS = 500;
const executedCompletionGids = new Set<string>();

export function _resetCompletionGuardForTesting(): void {
  executedCompletionGids.clear();
}

/**
 * Executes per-download completion actions at most once per GID.
 */
export async function runCompletionActionsOnce(
  gid: string,
  filename: string,
  filePath: string | undefined,
  dir: string | undefined,
  options: CompletionOptions | undefined,
  deps: CompletionActionDeps,
  guardSet: Set<string> = executedCompletionGids
): Promise<boolean> {
  if (!gid || !options || guardSet.has(gid)) {
    return false;
  }
  const shouldNotify = Boolean(options.notifyOnComplete);
  const shouldOpen = Boolean(options.openFileOnComplete);
  const shouldReveal = Boolean(options.revealInFolderOnComplete);
  if (!shouldNotify && !shouldOpen && !shouldReveal) {
    return false;
  }

  while (guardSet.size >= MAX_EXECUTED_COMPLETION_GIDS) {
    const oldest = guardSet.values().next().value;
    if (oldest === undefined) break;
    guardSet.delete(oldest);
  }
  guardSet.add(gid);

  if (shouldNotify) {
    try {
      await deps.notify('Download Complete', filename || 'Your download has finished.');
    } catch (err) {
      console.warn('Completion notification failed:', err);
    }
  }
  if (shouldOpen && filePath) {
    try {
      await deps.openFile(filePath);
    } catch (err) {
      console.warn('Completion open file failed:', err);
    }
  }
  if (shouldReveal && (filePath || dir)) {
    try {
      await deps.revealInFolder(filePath, dir);
    } catch (err) {
      console.warn('Completion reveal in folder failed:', err);
    }
  }

  return true;
}
