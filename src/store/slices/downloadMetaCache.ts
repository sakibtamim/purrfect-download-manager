const SENSITIVE_HEADER_NAMES = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
]);

const MAX_ACTIVE_HEADERS_ENTRIES = 500;
const MAX_FILE_EXISTS_ENTRIES = 2000;
export const FILE_EXISTS_CHECK_TTL_MS = 30_000;

const activeHeadersByGid = new Map<string, string[]>();
const fileExistsCache = new Map<string, { exists: boolean; checkedAt: number }>();

/**
 * Removes sensitive credential/session headers before persisting metadata to disk.
 */
export function stripSensitiveHeaders(headers: string[] | undefined): string[] {
  if (!Array.isArray(headers) || headers.length === 0) return [];
  return headers.filter((line) => {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) return false;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    return !SENSITIVE_HEADER_NAMES.has(key);
  });
}

/**
 * Keeps full active request headers (including cookies/auth) in bounded process memory only.
 */
export function setActiveHeaders(gid: string, headers: string[]): void {
  if (!gid) return;
  if (activeHeadersByGid.has(gid)) {
    activeHeadersByGid.delete(gid);
  } else if (activeHeadersByGid.size >= MAX_ACTIVE_HEADERS_ENTRIES) {
    const oldest = activeHeadersByGid.keys().next().value;
    if (oldest !== undefined) {
      activeHeadersByGid.delete(oldest);
    }
  }
  activeHeadersByGid.set(gid, [...headers]);
}

export function getActiveHeaders(gid: string): string[] | undefined {
  const entry = activeHeadersByGid.get(gid);
  return entry ? [...entry] : undefined;
}

export function deleteActiveHeaders(gid: string): void {
  if (gid) {
    activeHeadersByGid.delete(gid);
  }
}

export function clearActiveHeaders(): void {
  activeHeadersByGid.clear();
}

/**
 * Returns the cached file-existence check result if it is still within `ttlMs`,
 * or `null` when a fresh disk check should be performed.
 */
export function getCachedFileExists(
  path: string,
  now = Date.now(),
  ttlMs = FILE_EXISTS_CHECK_TTL_MS
): boolean | null {
  const entry = fileExistsCache.get(path);
  if (!entry) return null;
  if (now - entry.checkedAt >= ttlMs) {
    return null;
  }
  return entry.exists;
}

export function recordFileExists(path: string, exists: boolean, now = Date.now()): void {
  if (!path) return;
  if (fileExistsCache.has(path)) {
    fileExistsCache.delete(path);
  } else if (fileExistsCache.size >= MAX_FILE_EXISTS_ENTRIES) {
    const oldest = fileExistsCache.keys().next().value;
    if (oldest !== undefined) {
      fileExistsCache.delete(oldest);
    }
  }
  fileExistsCache.set(path, { exists, checkedAt: now });
}

export function invalidateFileExists(path?: string): void {
  if (!path) {
    fileExistsCache.clear();
    return;
  }
  fileExistsCache.delete(path);
}

/**
 * Safely parses a base-10 integer string, returning `0` for missing or NaN values.
 */
export function parseSafeInt(value: string | number | undefined | null): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : 0;
  }
  if (typeof value !== 'string' || !value.trim()) {
    return 0;
  }
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}
