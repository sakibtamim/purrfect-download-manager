import { type Store, load } from '@tauri-apps/plugin-store';
import type { StoreApi } from 'zustand';
import type { Aria2Download } from '@/lib/aria2Client';
import { hasTauriIpc } from '@/lib/platform';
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
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ytdlp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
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

export function pruneYtdlpTrackedEntries(): void {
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

let metaStoreCache: Store | null = null;
let isInitialFetch = true;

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
      metaStoreCache = await load('download-meta.json');
    } else {
      metaStoreCache = {
        get: async <T>(key: string) => (mockMetaStore.get(key) ?? null) as T | null,
        set: async (key: string, value: unknown) => {
          mockMetaStore.set(key, value);
        },
        delete: async (key: string) => {
          mockMetaStore.delete(key);
        },
        save: async () => {},
        keys: async () => Array.from(mockMetaStore.keys()),
      } as unknown as Store;
    }
  }
  return metaStoreCache;
}

export function _resetMetaStoreForTesting(): void {
  metaStoreCache = null;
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
