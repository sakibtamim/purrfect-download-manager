import { type Store, load } from '@tauri-apps/plugin-store';
import type { StoreApi } from 'zustand';
import type { Aria2Download } from '@/lib/aria2Client';
import { hasTauriIpc } from '@/lib/platform';
import { createId } from '@/lib/utils';
import type { DownloadState } from '../../types';
import type { CachedMeta } from '../muxRunner';
import { clearReboundProxyGids } from '../rangeProxyHelpers';
import { clearActiveHeaders, invalidateFileExists } from '../downloadMetaCache';

export const MAX_UNIQUE_FILENAME_ATTEMPTS = 10_000;
export const HEAD_REQUEST_TIMEOUT_MS = 8_000;
export const STARTUP_ENGINE_ERROR_RE =
  /port|collision|occupied|bind|spawn|sidecar|failed to start|failed to find available/i;
export const BINARY_MEDIA_EXTENSIONS =
  /\.(mkv|mp4|avi|mov|webm|flv|wmv|m4v|mpg|mpeg|zip|rar|7z|tar|gz|bz2|xz|exe|iso|dmg|bin|apk|msi)$/i;

const MAX_CANCELLED_COMPANION_GIDS = 500;

const BENIGN_ARIA2_TRANSITION_RE =
  /cannot be (?:paused|unpaused) now|is not (?:active|paused)|not found|download result .* not found|active download .* not found/i;

export const YTDLP_GID_PREFIX = 'ytdlp:';

export function isYtdlpGid(gid: string): boolean {
  return typeof gid === 'string' && gid.startsWith(YTDLP_GID_PREFIX);
}

export function extractYtdlpTaskId(gid: string): string {
  return isYtdlpGid(gid) ? gid.slice(YTDLP_GID_PREFIX.length) : gid;
}

export function createYtdlpTaskId(): string {
  return createId('ytdlp');
}

const mockMetaStore = new Map<string, unknown>();
export const MAX_YTDLP_TRACKED_ENTRIES = 500;
export const activeMuxLocks = new Set<string>();
export const cancelledCompanionAudioGids = new Set<string>();
export const activeYtdlpDownloads = new Map<string, Aria2Download>();
const ytdlpRunTokens = new Map<string, number>();
let nextYtdlpRunToken = 1;

function isLiveYtdlpEntry(dl: Aria2Download | undefined): boolean {
  return Boolean(dl && (dl.status === 'active' || dl.status === 'waiting'));
}

function pruneYtdlpTrackedEntries(): void {
  if (activeYtdlpDownloads.size > MAX_YTDLP_TRACKED_ENTRIES) {
    for (const [gid, dl] of activeYtdlpDownloads) {
      if (activeYtdlpDownloads.size <= MAX_YTDLP_TRACKED_ENTRIES) {
        break;
      }
      if (!isLiveYtdlpEntry(dl)) {
        activeYtdlpDownloads.delete(gid);
        ytdlpRunTokens.delete(gid);
      }
    }
  }

  if (ytdlpRunTokens.size > MAX_YTDLP_TRACKED_ENTRIES) {
    for (const gid of ytdlpRunTokens.keys()) {
      if (ytdlpRunTokens.size <= MAX_YTDLP_TRACKED_ENTRIES) {
        break;
      }
      if (!isLiveYtdlpEntry(activeYtdlpDownloads.get(gid))) {
        ytdlpRunTokens.delete(gid);
      }
    }
  }
}

export function setActiveYtdlpDownload(gid: string, dl: Aria2Download): void {
  activeYtdlpDownloads.set(gid, dl);
  pruneYtdlpTrackedEntries();
}

export function bumpYtdlpRunToken(gid: string): number {
  const token = nextYtdlpRunToken++;
  ytdlpRunTokens.set(gid, token);
  pruneYtdlpTrackedEntries();
  return token;
}

export function invalidateYtdlpRunToken(gid: string): void {
  ytdlpRunTokens.delete(gid);
}

export function isCurrentYtdlpRunToken(gid: string, token: number): boolean {
  return ytdlpRunTokens.get(gid) === token;
}

export function hasYtdlpRunToken(gid: string): boolean {
  return ytdlpRunTokens.has(gid);
}

export function getYtdlpRunTokenCount(): number {
  return ytdlpRunTokens.size;
}

export const MAX_META_CACHE_ENTRIES = 2000;
let metaStoreCache: Store | null = null;
let cachedMetaKeys: string[] | null = null;
let metaKeysGeneration = 0;
const cachedMetaKeySet = new Set<string>();
const metaCacheEntries = new Map<string, CachedMeta | null>();
let isInitialFetch = true;

export function getMetaKeysGeneration(): number {
  return metaKeysGeneration;
}

export function getCachedMetaKeys(): string[] | null {
  return cachedMetaKeys;
}

export function setCachedMetaKeys(keys: string[]): void {
  if (keys.length > MAX_META_CACHE_ENTRIES) {
    cachedMetaKeys = null;
    cachedMetaKeySet.clear();
    return;
  }
  const deduped: string[] = [];
  const nextSet = new Set<string>();
  for (const key of keys) {
    if (!nextSet.has(key)) {
      nextSet.add(key);
      deduped.push(key);
    }
  }
  cachedMetaKeys = deduped;
  cachedMetaKeySet.clear();
  for (const key of deduped) {
    cachedMetaKeySet.add(key);
  }
}

export function getCachedMetaEntry(gid: string): CachedMeta | null | undefined {
  if (!metaCacheEntries.has(gid)) return undefined;
  const entry = metaCacheEntries.get(gid);
  return entry ? { ...entry } : null;
}

export function setCachedMetaEntry(gid: string, value: CachedMeta | null): void {
  if (!gid) return;
  if (metaCacheEntries.has(gid)) {
    metaCacheEntries.delete(gid);
  } else if (metaCacheEntries.size >= MAX_META_CACHE_ENTRIES) {
    const oldest = metaCacheEntries.keys().next().value;
    if (oldest !== undefined) {
      metaCacheEntries.delete(oldest);
    }
  }
  metaCacheEntries.set(gid, value ? { ...value } : null);
  if (value !== null && cachedMetaKeys !== null && !cachedMetaKeySet.has(gid)) {
    if (cachedMetaKeys.length < MAX_META_CACHE_ENTRIES) {
      cachedMetaKeys.push(gid);
      cachedMetaKeySet.add(gid);
    } else {
      cachedMetaKeys = null;
      cachedMetaKeySet.clear();
    }
  }
}

export function deleteCachedMetaEntry(gid: string): void {
  if (!gid) return;
  metaKeysGeneration += 1;
  metaCacheEntries.delete(gid);
  if (cachedMetaKeys !== null && cachedMetaKeySet.has(gid)) {
    cachedMetaKeySet.delete(gid);
    cachedMetaKeys = cachedMetaKeys.filter((k) => k !== gid);
  }
}

export function invalidateMetaCache(): void {
  metaKeysGeneration += 1;
  cachedMetaKeys = null;
  cachedMetaKeySet.clear();
  metaCacheEntries.clear();
}

function wrapMetaStoreWithCache(rawStore: Store): Store {
  const origSet = rawStore.set.bind(rawStore);
  const origDelete = rawStore.delete.bind(rawStore);
  const origClear = typeof rawStore.clear === 'function' ? rawStore.clear.bind(rawStore) : null;
  const origReload = typeof rawStore.reload === 'function' ? rawStore.reload.bind(rawStore) : null;

  rawStore.set = async (key: string, value: unknown) => {
    await origSet(key, value);
    metaKeysGeneration += 1;
    setCachedMetaEntry(key, value && typeof value === 'object' ? (value as CachedMeta) : null);
  };
  rawStore.delete = async (key: string) => {
    const result = await origDelete(key);
    deleteCachedMetaEntry(key);
    return result;
  };
  if (origClear) {
    rawStore.clear = async () => {
      await origClear();
      invalidateMetaCache();
    };
  }
  if (origReload) {
    rawStore.reload = async () => {
      await origReload();
      invalidateMetaCache();
    };
  }
  return rawStore;
}

export type DownloadSliceSet = StoreApi<DownloadState>['setState'];
export type DownloadSliceGet = StoreApi<DownloadState>['getState'];

export interface UniqueFilenameResolution {
  uniqueName: string;
  reservationKey?: string;
}

export interface DownloadSliceContext {
  set: DownloadSliceSet;
  get: DownloadSliceGet;
  bumpMutationGeneration: () => void;
  getFetchGeneration: () => number;
  reservedFilenames: Set<string>;
  resolveUniqueFilename: (
    name: string,
    dir?: string,
    reserve?: boolean
  ) => Promise<UniqueFilenameResolution>;
}

export function getIsInitialFetch(): boolean {
  return isInitialFetch;
}

export function setIsInitialFetch(value: boolean): void {
  isInitialFetch = value;
}

export function markCancelledCompanionAudioGids(gids: string[]): void {
  for (const gid of gids) {
    if (!gid) continue;
    if (cancelledCompanionAudioGids.size >= MAX_CANCELLED_COMPANION_GIDS) {
      const oldest = cancelledCompanionAudioGids.values().next().value;
      if (oldest !== undefined) {
        cancelledCompanionAudioGids.delete(oldest);
      }
    }
    cancelledCompanionAudioGids.add(gid);
  }
}

export function isBenignAria2TransitionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return BENIGN_ARIA2_TRANSITION_RE.test(msg);
}

export async function isCompanionAudioAlreadyFinished(
  aGid: string,
  completedDownloads: Aria2Download[],
  metaStore: Store
): Promise<boolean> {
  const completedEntry = completedDownloads.find((d) => d.gid === aGid);
  if (
    completedEntry &&
    (!completedEntry.status ||
      completedEntry.status === 'complete' ||
      completedEntry.status === 'removed')
  ) {
    return true;
  }
  const cached = await metaStore.get<CachedMeta>(aGid);
  return cached?.status === 'complete' || cached?.status === 'removed';
}

export async function getMetaStore(): Promise<Store> {
  if (!metaStoreCache) {
    if (hasTauriIpc()) {
      metaStoreCache = wrapMetaStoreWithCache(await load('download-meta.json'));
    } else {
      metaStoreCache = wrapMetaStoreWithCache({
        get: async <T>(key: string) => (mockMetaStore.get(key) ?? null) as T | null,
        set: async (key: string, value: unknown) => {
          mockMetaStore.set(key, value);
        },
        delete: async (key: string) => {
          mockMetaStore.delete(key);
        },
        save: async () => {},
        keys: async () => Array.from(mockMetaStore.keys()),
      } as unknown as Store);
    }
  }
  return metaStoreCache;
}

export function _resetMetaStoreForTesting(): void {
  metaStoreCache = null;
  invalidateMetaCache();
  mockMetaStore.clear();
  activeMuxLocks.clear();
  clearReboundProxyGids();
  clearActiveHeaders();
  invalidateFileExists();
  cancelledCompanionAudioGids.clear();
  activeYtdlpDownloads.clear();
  ytdlpRunTokens.clear();
  nextYtdlpRunToken = 1;
  isInitialFetch = false;
}
