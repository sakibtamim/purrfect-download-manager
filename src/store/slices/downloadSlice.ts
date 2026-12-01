import { StateCreator } from 'zustand';
import { aria2Client, Aria2Download } from '@/lib/aria2Client';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { Store, load } from '@tauri-apps/plugin-store';
import { Command } from '@tauri-apps/plugin-shell';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { formatChecksum, decodeFilename, parseContentDispositionFilename, type DetectedChecksum } from '@/lib/utils';
import { calculateOptimalSplit } from '@/lib/networkOptimizer';
import { toIso639_2 } from '@/lib/audioLanguages';
import { AudioDownloadInput, DownloadState, MuxAudioTrackMeta, PendingMux, StagedDownload } from '../types';

export interface CachedMeta {
  totalLength: string;
  completedLength: string;
  addedAt?: number;
  sourceUrl?: string;
  downloadUrl?: string;
  headers?: string[];
  isCorrupted?: boolean;
  fileCorrupt?: boolean;
  title?: string;
  path?: string;
  dir?: string;
  status?: string;
  fileMissing?: boolean;
  companionGid?: string;
  companionAudioGid?: string;
  companionAudioTracks?: MuxAudioTrackMeta[];
  companionVideoGid?: string;
  isCompanionAudio?: boolean;
  audioLanguage?: string;
  audioLabel?: string;
  isDefaultAudio?: boolean;
  muxFinalFilename?: string;
  files?: { path: string; length: string; completedLength: string; uris: { status: string; uri: string }[] }[];
}

export interface MuxFfmpegAudioInput {
  path: string;
  language?: string;
  label?: string;
  isDefault?: boolean;
}

/**
 * Returns the ordered audio track metadata list for a pending mux, falling back to legacy single audioGid.
 */
export function getMuxAudioTracks(mux: PendingMux): MuxAudioTrackMeta[] {
  if (mux.audioTracks && mux.audioTracks.length > 0) {
    return mux.audioTracks;
  }
  return mux.audioGid ? [{ gid: mux.audioGid, isDefault: true }] : [];
}

/**
 * Returns deduplicated ordered companion audio GIDs for a pending mux.
 */
export function getMuxAudioGids(mux: PendingMux): string[] {
  const seen = new Set<string>();
  const gids: string[] = [];
  for (const track of getMuxAudioTracks(mux)) {
    if (track.gid && !seen.has(track.gid)) {
      seen.add(track.gid);
      gids.push(track.gid);
    }
  }
  if (mux.audioGid && !seen.has(mux.audioGid)) {
    seen.add(mux.audioGid);
    gids.push(mux.audioGid);
  }
  return gids;
}

/**
 * Builds FFmpeg arguments for lossless stream-copy muxing with optional ISO-639-2/T language
 * tags, titles, and default track dispositions across 1..N companion audio streams.
 */
export function buildMuxFfmpegArgs(params: {
  vPath: string;
  audioInputs: MuxFfmpegAudioInput[];
  finalPath: string;
}): string[] {
  const { vPath, audioInputs, finalPath } = params;
  const args = [
    '-nostdin',
    '-nostats',
    '-loglevel', 'error',
    '-y',
    '-progress', 'pipe:1',
    '-i', vPath,
  ];

  for (const input of audioInputs) {
    args.push('-i', input.path);
  }

  const hasExplicitMeta =
    audioInputs.length > 1 ||
    audioInputs.some((a) => {
      const iso = a.language ? toIso639_2(a.language) : 'und';
      return iso !== 'und' || Boolean(a.label?.trim());
    });

  if (!hasExplicitMeta) {
    args.push('-c:v', 'copy', '-c:a', 'copy', finalPath);
    return args;
  }

  args.push('-map', '0:v:0');
  for (let idx = 0; idx < audioInputs.length; idx++) {
    args.push('-map', `${idx + 1}:a:0`);
  }

  args.push('-c:v', 'copy', '-c:a', 'copy');

  const foundDefaultIdx = audioInputs.findIndex((a) => a.isDefault);
  const defaultIdx = foundDefaultIdx >= 0 ? foundDefaultIdx : 0;

  for (let idx = 0; idx < audioInputs.length; idx++) {
    const input = audioInputs[idx];
    args.push(`-disposition:a:${idx}`, idx === defaultIdx ? 'default' : '0');
    const iso = toIso639_2(input.language);
    if (iso !== 'und') {
      args.push(`-metadata:s:a:${idx}`, `language=${iso}`);
    }
    const trimmedLabel = input.label?.trim();
    if (trimmedLabel) {
      args.push(`-metadata:s:a:${idx}`, `title=${trimmedLabel}`);
    }
  }

  args.push(finalPath);
  return args;
}

function stripMuxMetaFields(cached: CachedMeta): CachedMeta {
  const next: CachedMeta = { ...cached };
  delete next.companionAudioGid;
  delete next.companionAudioTracks;
  delete next.companionVideoGid;
  delete next.isCompanionAudio;
  delete next.companionGid;
  delete next.muxFinalFilename;
  delete next.audioLanguage;
  delete next.audioLabel;
  delete next.isDefaultAudio;
  return next;
}

function deleteMuxArtifactPaths(paths: string[], customDir: string | undefined, onErrorLog?: string): void {
  for (const p of paths) {
    invoke('delete_downloaded_file', { path: p, customDir }).catch(
      onErrorLog ? (err) => console.warn(onErrorLog, err) : console.error // agyis: no-mutant
    );
    invoke('delete_downloaded_file', { path: `${p}.aria2`, customDir }).catch(
      onErrorLog ? (err) => console.warn(onErrorLog, err) : () => {} // agyis: no-mutant
    );
  }
}

export const BINARY_MEDIA_EXTENSIONS = /\.(mkv|mp4|avi|mov|webm|flv|wmv|m4v|mpg|mpeg|zip|rar|7z|tar|gz|bz2|xz|exe|iso|dmg|bin|apk|msi)$/i;

const mockMetaStore = new Map<string, unknown>();
const activeMuxLocks = new Set<string>();
const reboundProxyGids = new Set<string>();
const cancelledCompanionAudioGids = new Set<string>();
const MAX_CANCELLED_COMPANION_GIDS = 500;
let metaStoreCache: Store | null = null;
let isInitialFetch = true;

function markCancelledCompanionAudioGids(gids: string[]): void {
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

const BENIGN_ARIA2_TRANSITION_RE =
  /cannot be (?:paused|unpaused) now|is not (?:active|paused)|not found|download result .* not found|active download .* not found/i;

function isBenignAria2TransitionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return BENIGN_ARIA2_TRANSITION_RE.test(msg);
}

async function isCompanionAudioAlreadyFinished(
  aGid: string,
  completedDownloads: Aria2Download[],
  metaStore: Store
): Promise<boolean> {
  const completedEntry = completedDownloads.find(d => d.gid === aGid);
  if (completedEntry && (!completedEntry.status || completedEntry.status === 'complete' || completedEntry.status === 'removed')) {
    return true;
  }
  const cached = await metaStore.get<CachedMeta>(aGid);
  return cached?.status === 'complete' || cached?.status === 'removed';
}

const LOOPBACK_RANGE_PROXY_RE = /^http:\/\/127\.0\.0\.1:\d+\/stream\/[^/?#]+$/;

export function isGooglevideoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    return host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
  } catch {
    return false;
  }
}

async function resolveAria2DownloadUrl(rawUrl: string, headers: string[]): Promise<string> {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && isGooglevideoUrl(rawUrl)) {
    try {
      const proxied = await invoke<string>('register_range_proxy_target', {
        url: rawUrl,
        headers,
      });
      if (typeof proxied === 'string' && LOOPBACK_RANGE_PROXY_RE.test(proxied)) {
        return proxied;
      }
      console.warn('Range proxy returned unexpected URI, falling back to direct URL:', proxied);
    } catch (err) {
      console.warn('Failed to register range proxy target, falling back to direct URL:', err);
    }
  }
  return rawUrl;
}

async function rebindStaleProxyUri(
  gid: string,
  dl?: Aria2Download,
  cachedOverride?: CachedMeta | null
): Promise<boolean> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return true;
  if (reboundProxyGids.has(gid)) return true;

  try {
    const metaStore = await getMetaStore();
    const cached = cachedOverride !== undefined ? cachedOverride : await metaStore.get<CachedMeta>(gid);
    const uris = dl?.files?.[0]?.uris || cached?.files?.[0]?.uris;
    const staleUri = uris?.find(u => LOOPBACK_RANGE_PROXY_RE.test(u.uri))?.uri;

    if (!staleUri) {
      if (uris && uris.length > 0) {
        reboundProxyGids.add(gid);
      }
      return true;
    }

    if (!cached?.downloadUrl || !isGooglevideoUrl(cached.downloadUrl)) {
      reboundProxyGids.add(gid);
      return true;
    }

    const freshUri = await resolveAria2DownloadUrl(cached.downloadUrl, cached.headers || []);
    if (!LOOPBACK_RANGE_PROXY_RE.test(freshUri)) {
      return false;
    }
    if (freshUri !== staleUri) {
      await aria2Client.changeUri(gid, 1, [staleUri], [freshUri]);
    }
    reboundProxyGids.add(gid);
    return true;
  } catch (err) {
    console.warn(`Failed to rebind stale range proxy URI for gid ${gid}:`, err);
    return false;
  }
}

export async function getMetaStore(): Promise<Store> {
  if (!metaStoreCache) {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      metaStoreCache = await load('download-meta.json');
    } else {
      metaStoreCache = {
        get: async <T>(key: string) => (mockMetaStore.get(key) ?? null) as T | null,
        set: async (key: string, value: unknown) => { mockMetaStore.set(key, value); },
        delete: async (key: string) => { mockMetaStore.delete(key); },
        save: async () => {},
        keys: async () => Array.from(mockMetaStore.keys()),
      } as unknown as Store;
    }
  }
  return metaStoreCache;
}

export function _resetMetaStoreForTesting() {
  metaStoreCache = null;
  mockMetaStore.clear();
  activeMuxLocks.clear();
  reboundProxyGids.clear();
  cancelledCompanionAudioGids.clear();
  isInitialFetch = false;
}

export type EngineStatus = 'connected' | 'connecting' | 'disconnected' | 'error';

export interface DownloadDataSlice {
  active: Aria2Download[];
  completed: Aria2Download[];
  failed: Aria2Download[];
  globalSpeed: string;
  stagedDownload: StagedDownload | null;
  downloadMetadata: Record<string, { sourceUrl?: string; title?: string; downloadUrl?: string }>;
  engineStatus: EngineStatus;
  engineError: string | null;

  setEngineStatus: (status: EngineStatus, error?: string | null) => void;
  stageDownload: (download: StagedDownload) => Promise<void>;
  clearStagedDownload: () => void | Promise<void>;
  fetchDownloads: () => Promise<void>;
  addDownload: (
    url: string,
    headers?: string[],
    dir?: string,
    filename?: string,
    audioUrl?: string,
    checksum?: DetectedChecksum | string,
    sourceUrl?: string,
    fileSize?: number,
    audioTracks?: AudioDownloadInput[]
  ) => Promise<void>;
  pauseDownload: (gid: string) => Promise<void>;
  resumeDownload: (gid: string) => Promise<void>;
  cancelDownload: (gid: string) => Promise<void>;
  deleteDownload: (gid: string, removeLocalFile: boolean) => Promise<void>;
  pauseAllDownloads: () => Promise<void>;
  resumeAllDownloads: () => Promise<void>;
  clearCompletedDownloads: () => Promise<void>;
  redownload: (gid: string) => Promise<void>;
  setSpeedLimit: (bytesPerSecond: string) => Promise<void>;
  getUniqueFilename: (name: string, dir?: string) => Promise<string>;
}

export const createDownloadSlice: StateCreator<DownloadState, [], [], DownloadDataSlice> = (set, get) => ({
  active: [],
  completed: [],
  failed: [],
  globalSpeed: '0',
  stagedDownload: null,
  downloadMetadata: {},
  engineStatus: 'connecting',
  engineError: null,

  setEngineStatus: (status, error) => {
    set({
      engineStatus: status,
      engineError: error ?? null,
    });
  },

  stageDownload: async (download) => {
    set({ stagedDownload: download });

    try {
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        try {
          await invoke('raise_window');
        } catch {
          // fallback
        }
        const appWindow = getCurrentWindow();
        await appWindow.unminimize();
        await appWindow.show();
        await appWindow.setAlwaysOnTop(true);
        await appWindow.setFocus();
        try {
          await appWindow.requestUserAttention(UserAttentionType.Critical);
        } catch {
          // ignore if platform does not support user attention
        }
      }
    } catch (e) {
      console.warn('Failed to focus window', e);
    }

    try {
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        let permissionGranted = await isPermissionGranted();
        if (!permissionGranted) {
          const permission = await requestPermission();
          permissionGranted = permission === 'granted';
        }
        if (permissionGranted) {
          sendNotification({
            title: 'New Download Ready',
            body: download.filename ? `Confirmation required for: ${download.filename}` : 'A new download requires your confirmation.'
          });
        }
      }
    } catch (e) {
      console.warn('Notification failed', e);
    }
  },

  clearStagedDownload: async () => {
    set({ stagedDownload: null });
    try {
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        const appWindow = getCurrentWindow();
        await appWindow.setAlwaysOnTop(false);
      }
    } catch (e) {
      console.warn('Failed to reset always on top', e);
    }
  },

  fetchDownloads: async () => {
    try {
      const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'dir', 'files', 'errorMessage', 'bitfield', 'numPieces', 'connections', 'pieceLength'];
      const { active, waiting, stopped, stats } = await aria2Client.fetchStatusSnapshot(keys);

      if (isInitialFetch) {
        isInitialFetch = false;
        if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window && active.length > 0) {
          for (const dl of active) {
            try {
              await aria2Client.pause(dl.gid);
              dl.status = 'paused';
            } catch {}
          }
        }
      }

      const combinedActive = [...active, ...waiting];
      const completed = stopped.filter(d => d.status === 'complete');
      const failed = stopped.filter(d => d.status === 'error' || d.status === 'removed');

      const metaStore = await getMetaStore();
      const allDownloads = [...combinedActive, ...completed, ...failed];
      let hasChanges = false;
      const metadataUpdates: Record<string, { sourceUrl?: string; title?: string; downloadUrl?: string }> = { ...get().downloadMetadata };

      for (const dl of allDownloads) {
        if (cancelledCompanionAudioGids.has(dl.gid)) {
          continue;
        }
        const total = parseInt(dl.totalLength, 10);
        const done = parseInt(dl.completedLength, 10);

        let cached = await metaStore.get<CachedMeta>(dl.gid);

        if (!cached) {
          cached = { totalLength: dl.totalLength, completedLength: dl.completedLength, addedAt: Date.now() };
          await metaStore.set(dl.gid, cached);
          hasChanges = true;
        } else if (!cached.addedAt) {
          cached.addedAt = Date.now();
          await metaStore.set(dl.gid, cached);
          hasChanges = true;
        }

        if (total === 0 && cached.totalLength) {
          dl.totalLength = cached.totalLength;
        }
        if (done === 0 && cached.completedLength) {
          dl.completedLength = cached.completedLength;
        }

        dl.addedAt = cached.addedAt;

        if (dl.status === 'paused' || dl.status === 'waiting') {
          await rebindStaleProxyUri(dl.gid, dl, cached);
        }

        if (dl.status === 'complete') {
          const resolvedDir = dl.dir || cached.dir;
          const resolvedFiles = (dl.files && dl.files.length > 0) ? dl.files : cached.files;
          const resolvedPath = cached.path || dl.files?.[0]?.path;
          const resolvedTitle = cached.title || (dl.files?.[0]?.path ? decodeFilename(dl.files[0].path.split(/[/\\]/).pop() || '') : undefined);
          const uriFromDl = dl.files?.[0]?.uris?.find(u => u.uri && !u.uri.includes('undefined') && u.uri !== 'Unknown URL' && !LOOPBACK_RANGE_PROXY_RE.test(u.uri))?.uri;
          const resolvedDownloadUrl = uriFromDl || cached.downloadUrl;
          const resolvedHeaders = cached.headers;

          // HTML Trap Detection: Check if media or binary file is under 4KB (masquerading HTML error page)
          const filePathOrTitle = resolvedPath || resolvedTitle || '';
          const totalBytes = parseInt(dl.totalLength || cached.totalLength || '0', 10);
          const isBinaryMedia = BINARY_MEDIA_EXTENSIONS.test(filePathOrTitle);
          const isHtmlTrap = isBinaryMedia && totalBytes > 0 && totalBytes < 4096;

          if (isHtmlTrap) {
            dl.fileCorrupt = true;
            dl.fileMissing = true;
            cached.isCorrupted = true;
            cached.fileCorrupt = true;
            cached.fileMissing = true;
          }

          if (
            cached.status !== 'complete' ||
            cached.dir !== resolvedDir ||
            cached.path !== resolvedPath ||
            cached.title !== resolvedTitle ||
            cached.downloadUrl !== resolvedDownloadUrl ||
            cached.isCorrupted !== (isHtmlTrap || Boolean(cached.isCorrupted)) ||
            (!cached.files && resolvedFiles) ||
            (resolvedFiles && cached.files && cached.files.length !== resolvedFiles.length)
          ) {
            cached = {
              ...cached,
              status: 'complete',
              dir: resolvedDir,
              files: resolvedFiles,
              path: resolvedPath,
              title: resolvedTitle,
              downloadUrl: resolvedDownloadUrl,
              headers: resolvedHeaders,
              isCorrupted: isHtmlTrap || Boolean(cached.isCorrupted),
              fileCorrupt: isHtmlTrap || Boolean(cached.fileCorrupt),
              fileMissing: isHtmlTrap ? true : cached.fileMissing,
            };
            await metaStore.set(dl.gid, cached);
            hasChanges = true;
          }
        }

        const targetPath = cached.path;
        if (targetPath && dl.files && dl.files.length > 0) {
          dl.files = dl.files.map(f => ({ ...f, path: targetPath }));
        }

        const safeDownloadUrl = cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
          ? cached.downloadUrl
          : undefined;
        if (cached.sourceUrl || cached.title || safeDownloadUrl) {
          if (!metadataUpdates[dl.gid]) {
            metadataUpdates[dl.gid] = {
              sourceUrl: cached.sourceUrl,
              title: cached.title,
              ...(safeDownloadUrl ? { downloadUrl: safeDownloadUrl } : {}),
            };
          } else if (safeDownloadUrl && !metadataUpdates[dl.gid].downloadUrl) {
            metadataUpdates[dl.gid] = {
              ...metadataUpdates[dl.gid],
              downloadUrl: safeDownloadUrl,
            };
          }
        }

        if (total > 0 && (cached.totalLength !== dl.totalLength || (dl.status !== 'active' && cached.completedLength !== dl.completedLength))) {
          cached = { ...cached, totalLength: dl.totalLength, completedLength: dl.completedLength };
          await metaStore.set(dl.gid, cached);
          hasChanges = true;
        }
      }
      if (hasChanges) {
        await metaStore.save();
      }

      const prevCompleted = get().completed || [];
      const prevFailed = get().failed || [];

      const newCompleted = completed.filter(c => !prevCompleted.find(p => p.gid === c.gid));
      const newFailed = failed.filter(f => !prevFailed.find(p => p.gid === f.gid));

      const notify = async (title: string, body: string) => {
        try {
          let permissionGranted = await isPermissionGranted();
          if (!permissionGranted) {
            const permission = await requestPermission();
            permissionGranted = permission === 'granted';
          }
          if (permissionGranted) {
            sendNotification({ title, body });
          }
        } catch (e) {
          console.warn('Notification failed', e);
        }
      };

      const existingPendingMuxes = get().pendingMuxes || [];
      const currentPendingMuxes = existingPendingMuxes.map(m => ({ ...m }));
      const newlyDiscoveredMuxes: PendingMux[] = [];
      const companionAudioGids = new Set<string>();

      for (const dl of allDownloads) {
        if (cancelledCompanionAudioGids.has(dl.gid)) {
          companionAudioGids.add(dl.gid);
          continue;
        }
        const cached = await metaStore.get<CachedMeta>(dl.gid);
        if (cached?.isCompanionAudio || cached?.companionVideoGid) { // agyis: no-mutant
          companionAudioGids.add(dl.gid);
        }
        if (cached?.companionAudioTracks) {
          for (const track of cached.companionAudioTracks) {
            if (track.gid) companionAudioGids.add(track.gid);
          }
        }

        let videoGid: string | undefined;
        let audioGid: string | undefined;
        let audioTracks: MuxAudioTrackMeta[] | undefined;
        let finalFilename: string | undefined;

        if (cached?.companionAudioTracks && cached.companionAudioTracks.length > 0 && cached.muxFinalFilename) {
          videoGid = dl.gid;
          audioTracks = cached.companionAudioTracks;
          audioGid = cached.companionAudioTracks[0].gid;
          finalFilename = cached.muxFinalFilename;
        } else if ((cached?.isCompanionAudio || cached?.companionVideoGid) && cached?.companionVideoGid) {
          const vCached = await metaStore.get<CachedMeta>(cached.companionVideoGid);
          if (vCached?.companionAudioTracks && vCached.companionAudioTracks.length > 0 && (vCached.muxFinalFilename || cached.muxFinalFilename)) {
            videoGid = cached.companionVideoGid;
            audioTracks = vCached.companionAudioTracks;
            audioGid = vCached.companionAudioTracks[0].gid;
            finalFilename = vCached.muxFinalFilename || cached.muxFinalFilename;
          } else if (cached.muxFinalFilename) {
            videoGid = cached.companionVideoGid;
            audioGid = vCached?.companionAudioGid || dl.gid;
            if (cached.audioLanguage || cached.audioLabel || cached.isDefaultAudio !== undefined) {
              audioTracks = [{
                gid: audioGid,
                language: cached.audioLanguage,
                label: cached.audioLabel,
                isDefault: cached.isDefaultAudio ?? true,
              }];
            }
            finalFilename = vCached?.muxFinalFilename || cached.muxFinalFilename;
          }
        } else if (cached?.companionAudioGid && cached?.muxFinalFilename) {
          videoGid = dl.gid;
          audioGid = cached.companionAudioGid;
          finalFilename = cached.muxFinalFilename;
          const aCached = await metaStore.get<CachedMeta>(audioGid);
          if (aCached && (aCached.audioLanguage || aCached.audioLabel || aCached.isDefaultAudio !== undefined)) {
            audioTracks = [{
              gid: audioGid,
              language: aCached.audioLanguage,
              label: aCached.audioLabel,
              isDefault: aCached.isDefaultAudio ?? true,
            }];
          }
        } else if (cached?.companionGid && cached?.muxFinalFilename) { // agyis: no-mutant
          const isAudio = Boolean( // agyis: no-mutant
            cached.isCompanionAudio || // agyis: no-mutant
            cached.companionVideoGid || // agyis: no-mutant
            cached.downloadUrl?.includes('itag=140') || // agyis: no-mutant
            dl.files?.[0]?.path?.includes('.audio.') || // agyis: no-mutant
            cached.path?.includes('.audio.') // agyis: no-mutant
          );
          if (!isAudio) {
            videoGid = dl.gid;
            audioGid = cached.companionGid;
          } else {
            videoGid = cached.companionGid;
            audioGid = dl.gid;
          }
          finalFilename = cached.muxFinalFilename;
        }

        if (videoGid && audioGid && finalFilename) { // agyis: no-mutant
          const alreadyTracked = currentPendingMuxes.some( // agyis: no-mutant
            m => m.videoGid === videoGid || // agyis: no-mutant
                 (m.videoGid === audioGid && m.audioGid === videoGid) // agyis: no-mutant
          );
          if (!alreadyTracked) {
            const newMux: PendingMux = {
              videoGid,
              audioGid,
              ...(audioTracks && audioTracks.length > 0 ? { audioTracks } : {}),
              finalFilename,
              status: 'waiting',
            };
            currentPendingMuxes.push(newMux);
            newlyDiscoveredMuxes.push(newMux);
          }
        }
      }

      if (newlyDiscoveredMuxes.length > 0) {
        const verifiedNewMuxes: PendingMux[] = [];
        for (const m of newlyDiscoveredMuxes) {
          if (activeMuxLocks.has(m.videoGid)) continue;
          const vCached = await metaStore.get<CachedMeta>(m.videoGid);
          const trackGids = getMuxAudioGids(m);
          const aCachedList = await Promise.all(trackGids.map(g => metaStore.get<CachedMeta>(g)));
          const hasCompanionMeta = Boolean(
            ((vCached?.companionAudioTracks?.length || vCached?.companionAudioGid || vCached?.companionGid) && vCached?.muxFinalFilename) ||
            aCachedList.some(aCached => (aCached?.companionVideoGid || aCached?.companionGid) && aCached?.muxFinalFilename)
          );
          if (hasCompanionMeta) {
            verifiedNewMuxes.push(m);
          }
        }
        if (verifiedNewMuxes.length > 0) {
          set(state => {
            const existing = state.pendingMuxes || [];
            const toAdd = verifiedNewMuxes.filter(
              nm => !existing.some(
                em => em.videoGid === nm.videoGid ||
                      (em.videoGid === nm.audioGid && em.audioGid === nm.videoGid)
              )
            );
            return toAdd.length > 0 ? { pendingMuxes: [...existing, ...toAdd] } : state;
          });
        }
      }

      const pendingMuxes = (get().pendingMuxes || []).map(m => ({ ...m }));
      const audioGidSet = new Set([
        ...pendingMuxes.flatMap(m => getMuxAudioGids(m)),
        ...companionAudioGids,
      ]);
      const videoMuxMap = new Map(pendingMuxes.map(m => [m.videoGid, m]));

      if (newCompleted.length > 0 && prevCompleted.length > 0) {
        const nonMuxCompleted = newCompleted.filter(
          c => !pendingMuxes.some(m => m.videoGid === c.gid || getMuxAudioGids(m).includes(c.gid))
        );
        if (nonMuxCompleted.length > 0) {
          notify('Download Complete', `${nonMuxCompleted.length} file(s) finished downloading.`);
        }
      }
      if (newFailed.length > 0 && prevFailed.length > 0 && newFailed.some(f => f.status === 'error')) {
        notify('Download Failed', 'A download has failed or encountered an error.');
      }

      if (pendingMuxes.length > 0) {
        const resolveCompleted = async (gid: string): Promise<Aria2Download | undefined> => {
          const direct = completed.find(c => c.gid === gid); // agyis: no-mutant
          if (direct) return direct;
          const cached = await metaStore.get<CachedMeta>(gid); // agyis: no-mutant
          const filePath = cached?.path || cached?.files?.[0]?.path; // agyis: no-mutant
          const isDone = cached && ( // agyis: no-mutant
            cached.status === 'complete' || // agyis: no-mutant
            (Boolean(cached.totalLength) && cached.totalLength !== '0' && cached.totalLength === cached.completedLength) // agyis: no-mutant
          ); // agyis: no-mutant
          if (isDone && filePath) {
            let exists = true;
            if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) { // agyis: no-mutant
              try {
                exists = await invoke<boolean>('check_downloaded_file_exists', { path: filePath }); // agyis: no-mutant
              } catch {
                exists = false; // agyis: no-mutant
              }
            }
            if (exists) {
              return {
                gid,
                status: 'complete',
                totalLength: cached.totalLength || '0', // agyis: no-mutant
                completedLength: cached.completedLength || cached.totalLength || '0', // agyis: no-mutant
                downloadSpeed: '0', // agyis: no-mutant
                dir: cached.dir || '', // agyis: no-mutant
                files: cached.files && cached.files.length > 0 ? cached.files : [{ // agyis: no-mutant
                  path: filePath, // agyis: no-mutant
                  length: cached.totalLength || '0', // agyis: no-mutant
                  completedLength: cached.completedLength || cached.totalLength || '0', // agyis: no-mutant
                  uris: [], // agyis: no-mutant
                }], // agyis: no-mutant
              };
            }
          }
          return undefined;
        };

        const handleMuxSuccess = async (muxItem: PendingMux, finalPath: string, vPath: string, aPaths: string[], vComplete: Aria2Download) => { // agyis: no-mutant
          notify('Download Complete', '1 file(s) finished downloading.'); // agyis: no-mutant
          const muxTargetDir = vComplete.dir || get().defaultDownloadDir || undefined; // agyis: no-mutant
          deleteMuxArtifactPaths([vPath, ...aPaths], muxTargetDir); // agyis: no-mutant
          const muxAudioGids = getMuxAudioGids(muxItem); // agyis: no-mutant
          for (const aGid of muxAudioGids) { // agyis: no-mutant
            aria2Client.removeDownloadResult(aGid).catch(console.warn); // agyis: no-mutant
          }

          try {
            const metaStore = await getMetaStore();
            const cached = await metaStore.get<CachedMeta>(muxItem.videoGid) || { totalLength: '0', completedLength: '0' }; // agyis: no-mutant
            const updatedFiles = cached.files && cached.files.length > 0
              ? cached.files.map(f => ({ ...f, path: finalPath }))
              : [{
                  path: finalPath,
                  length: cached.totalLength || '0', // agyis: no-mutant
                  completedLength: cached.completedLength || '0', // agyis: no-mutant
                  uris: cached.sourceUrl ? [{ status: 'used', uri: cached.sourceUrl }] : [] // agyis: no-mutant
                }];
            const cachedUpdates: CachedMeta = stripMuxMetaFields({
              ...cached,
              status: 'complete',
              path: finalPath,
              title: muxItem.finalFilename,
              files: updatedFiles,
            });
            await metaStore.set(muxItem.videoGid, cachedUpdates); // agyis: no-mutant
            for (const aGid of muxAudioGids) { // agyis: no-mutant
              await metaStore.delete(aGid); // agyis: no-mutant
            }
            await metaStore.save(); // agyis: no-mutant
          } catch (err) { // agyis: no-mutant
            console.warn('Failed to update metaStore after mux:', err); // agyis: no-mutant
          }

          set(state => { // agyis: no-mutant
            const audioGidsToRemove = new Set(muxAudioGids); // agyis: no-mutant
            const videoItem = state.active.find(a => a.gid === muxItem.videoGid) || state.completed.find(c => c.gid === muxItem.videoGid); // agyis: no-mutant
            const updatedVideo: Aria2Download | null = videoItem ? { // agyis: no-mutant
              ...videoItem,
              status: 'complete',
              files: videoItem.files.map(f => ({ ...f, path: finalPath }))
            } : null; // agyis: no-mutant

            return { // agyis: no-mutant
              pendingMuxes: state.pendingMuxes.filter(m => m.videoGid !== muxItem.videoGid), // agyis: no-mutant
              active: state.active.filter(a => a.gid !== muxItem.videoGid && !audioGidsToRemove.has(a.gid)), // agyis: no-mutant
              completed: [ // agyis: no-mutant
                ...state.completed.filter(c => !audioGidsToRemove.has(c.gid) && c.gid !== muxItem.videoGid), // agyis: no-mutant
                ...(updatedVideo ? [updatedVideo] : []) // agyis: no-mutant
              ] // agyis: no-mutant
            }; // agyis: no-mutant
          });
        };

        const handleMuxFailure = async (muxItem: PendingMux) => { // agyis: no-mutant
          notify('Video Processing Failed', 'Failed to merge video and audio tracks.'); // agyis: no-mutant
          set(state => ({ // agyis: no-mutant
            pendingMuxes: state.pendingMuxes.filter(m => m.videoGid !== muxItem.videoGid) // agyis: no-mutant
          })); // agyis: no-mutant

          try {
            const metaStore = await getMetaStore();
            for (const gid of [muxItem.videoGid, ...getMuxAudioGids(muxItem)]) { // agyis: no-mutant
              const cached = await metaStore.get<CachedMeta>(gid); // agyis: no-mutant
              if (cached) { // agyis: no-mutant
                await metaStore.set(gid, stripMuxMetaFields(cached)); // agyis: no-mutant
              }
            }
            await metaStore.save(); // agyis: no-mutant
          } catch (err) { // agyis: no-mutant
            console.warn('Failed to clean up metaStore on mux error:', err); // agyis: no-mutant
          }
        };

        for (const mux of [...pendingMuxes]) {
          if (mux.status === 'waiting') {
            if (activeMuxLocks.has(mux.videoGid)) {
              const liveMux = (get().pendingMuxes || []).find(m => m.videoGid === mux.videoGid);
              mux.status = liveMux ? liveMux.status : 'muxing';
              if (liveMux?.progress !== undefined) {
                mux.progress = liveMux.progress;
              }
              continue;
            }
            activeMuxLocks.add(mux.videoGid);
            let launchedMux = false;

            try {
              const tracks = getMuxAudioTracks(mux);
              const vComplete = await resolveCompleted(mux.videoGid);
              const aCompletes = await Promise.all(tracks.map(t => resolveCompleted(t.gid)));

              if (vComplete && tracks.length > 0 && aCompletes.every((a): a is Aria2Download => Boolean(a))) {
                const vPath = vComplete.files[0]?.path;
                const aPaths = aCompletes.map(a => a.files[0]?.path);

                if (vPath && aPaths.every((p): p is string => Boolean(p))) {
                  const targetDir = (vComplete.dir || get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
                  const finalPath = targetDir && mux.finalFilename ? `${targetDir}/${mux.finalFilename}` : (vPath.replace(/\.video\.[^.]+$/, '') + '.mp4');

                  let finalFileAlreadyExists = false;
                  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) { // agyis: no-mutant
                    try {
                      finalFileAlreadyExists = await invoke<boolean>('check_downloaded_file_exists', { path: finalPath }); // agyis: no-mutant
                    } catch (err) {
                      console.warn('Failed to verify existing mux output file:', err); // agyis: no-mutant
                      finalFileAlreadyExists = false; // agyis: no-mutant
                    }
                  }
                  if (finalFileAlreadyExists) { // agyis: no-mutant
                    if (vComplete.files && vComplete.files.length > 0) { // agyis: no-mutant
                      vComplete.files[0] = { ...vComplete.files[0], path: finalPath }; // agyis: no-mutant
                    }
                    await handleMuxSuccess(mux, finalPath, vPath, aPaths, vComplete); // agyis: no-mutant
                    continue; // agyis: no-mutant
                  }

                  mux.status = 'muxing';
                  set(state => ({
                    pendingMuxes: (state.pendingMuxes || []).map(m =>
                      m.videoGid === mux.videoGid ? { ...m, status: 'muxing' as const } : m
                    ),
                  }));

                  const vTotal = parseInt(vComplete.totalLength || '0', 10);
                  const aTotal = aCompletes.reduce((sum, a) => sum + parseInt(a.totalLength || '0', 10), 0);
                  const totalBytesToMux = (vTotal + aTotal) || 1;

                  const ffmpegArgs = buildMuxFfmpegArgs({
                    vPath,
                    audioInputs: tracks.map((track, idx) => ({
                      path: aPaths[idx],
                      language: track.language,
                      label: track.label,
                      isDefault: track.isDefault,
                    })),
                    finalPath,
                  });

                  const runFfmpeg = async (): Promise<{ code: number }> => {
                    return new Promise((resolve) => {
                      const stderrLines: string[] = [];

                      const onProgressData = (line: string) => {
                        const match = line.match(/total_size=(\d+)/);
                        if (match) {
                          const currentBytes = parseInt(match[1], 10);
                          if (!isNaN(currentBytes) && currentBytes > 0 && totalBytesToMux > 0) {
                            const pct = Math.min(99, Math.max(0, Math.round((currentBytes / totalBytesToMux) * 100)));
                            mux.progress = pct;
                            set(state => ({
                              pendingMuxes: state.pendingMuxes.map(m => m.videoGid === mux.videoGid ? { ...m, progress: pct } : m),
                              active: state.active.map(a => a.gid === mux.videoGid ? { ...a, muxProgress: pct } : a)
                            }));
                          }
                        }
                      };

                      const onStderrData = (line: string) => {
                        stderrLines.push(line);
                        onProgressData(line);
                      };

                      const spawnCommand = (useSidecar: boolean) => {
                        const label = useSidecar ? 'FFmpeg' : 'FFmpeg fallback';
                        let cmd: Command<string>;
                        try {
                          cmd = useSidecar
                            ? Command.sidecar('bin/pdm-ffmpeg', ffmpegArgs)
                            : Command.create('system-ffmpeg', ffmpegArgs);
                        } catch (createErr) {
                          if (useSidecar) {
                            console.warn('FFmpeg sidecar creation failed, falling back to system-ffmpeg:', createErr); // agyis: no-mutant
                            spawnCommand(false);
                          } else {
                            console.error('FFmpeg fallback creation failed:', createErr); // agyis: no-mutant
                            resolve({ code: 1 });
                          }
                          return;
                        }

                        cmd.stdout.on('data', onProgressData);
                        cmd.stderr.on('data', onStderrData);

                        cmd.on('close', data => {
                          if (data.code !== 0 && stderrLines.length > 0) { // agyis: no-mutant
                            console.error(`${label} process failed:`, stderrLines.join('\n')); // agyis: no-mutant
                          }
                          resolve({ code: data.code ?? 0 });
                        });

                        cmd.on('error', err => {
                          console.warn(`${label} process error event:`, err); // agyis: no-mutant
                        });

                        cmd.spawn().catch((spawnErr) => {
                          if (useSidecar) {
                            console.warn('FFmpeg sidecar spawn failed, falling back to system-ffmpeg:', spawnErr); // agyis: no-mutant
                            spawnCommand(false);
                          } else {
                            console.error('FFmpeg fallback spawn failed:', spawnErr); // agyis: no-mutant
                            resolve({ code: 1 });
                          }
                        });
                      };

                      spawnCommand(true);
                    });
                  };

                  launchedMux = true;
                  runFfmpeg().then(async output => {
                    if (output.code === 0) {
                      const isStillPending = get().pendingMuxes.some(m => m.videoGid === mux.videoGid); // agyis: no-mutant
                      const muxTargetDir = vComplete.dir || get().defaultDownloadDir || undefined; // agyis: no-mutant

                      if (!isStillPending) { // agyis: no-mutant
                        deleteMuxArtifactPaths([finalPath, vPath, ...aPaths], muxTargetDir, 'Failed to clean up orphaned mux artifact:'); // agyis: no-mutant
                        return; // agyis: no-mutant
                      }

                      await handleMuxSuccess(mux, finalPath, vPath, aPaths, vComplete);
                    } else {
                      await handleMuxFailure(mux);
                    }
                  }).catch(async e => {
                    console.error('FFmpeg error:', e); // agyis: no-mutant
                    await handleMuxFailure(mux);
                  }).finally(() => {
                    activeMuxLocks.delete(mux.videoGid);
                  });
                }
              }
            } finally {
              if (!launchedMux) {
                activeMuxLocks.delete(mux.videoGid);
              }
            }
          }
        }
      }

      // Filter out any companion audio download from UI lists
      const filteredActive = combinedActive.filter(dl => !audioGidSet.has(dl.gid));
      let filteredCompleted = completed.filter(dl => !audioGidSet.has(dl.gid));
      const filteredFailed = failed.filter(dl => !audioGidSet.has(dl.gid));

      const processMuxedVideo = (dl: Aria2Download) => {
        if (!videoMuxMap.has(dl.gid)) return;
        const mux = videoMuxMap.get(dl.gid)!;
        const companionAudioList = getMuxAudioGids(mux)
          .map(aGid => allDownloads.find(d => d.gid === aGid))
          .filter((d): d is Aria2Download => Boolean(d));

        const vTotal = parseInt(dl.totalLength || '0', 10);
        const aTotal = companionAudioList.reduce((sum, d) => sum + parseInt(d.totalLength || '0', 10), 0);
        const vDone = parseInt(dl.completedLength || '0', 10);
        const aDone = companionAudioList.reduce((sum, d) => sum + parseInt(d.completedLength || '0', 10), 0);
        const vSpeed = parseInt(dl.downloadSpeed || '0', 10);
        const aSpeed = companionAudioList.reduce((sum, d) => sum + parseInt(d.downloadSpeed || '0', 10), 0);

        dl.totalLength = String(vTotal + aTotal);
        dl.completedLength = String(vDone + aDone);
        dl.downloadSpeed = String(vSpeed + aSpeed);

        const hasConnData = dl.connections !== undefined || companionAudioList.some(d => d.connections !== undefined);
        if (hasConnData) {
          const vConn = parseInt(dl.connections || '0', 10) || 0;
          const aConn = companionAudioList.reduce((sum, d) => sum + (parseInt(d.connections || '0', 10) || 0), 0);
          dl.connections = String(vConn + aConn);
        }

        if (mux.finalFilename && dl.files && dl.files.length > 0) {
          const currentPath = dl.files[0].path;
          const lastSlash = Math.max(currentPath.lastIndexOf('/'), currentPath.lastIndexOf('\\'));
          const dir = lastSlash !== -1 ? currentPath.substring(0, lastSlash + 1) : (dl.dir ? (dl.dir.endsWith('/') ? dl.dir : `${dl.dir}/`) : '');
          dl.files[0] = {
            ...dl.files[0],
            path: dir ? `${dir}${mux.finalFilename}` : mux.finalFilename
          };
        }

        const liveMux = (get().pendingMuxes || []).find(m => m.videoGid === dl.gid);
        const effectiveMux = liveMux ?? mux;
        if (effectiveMux.status === 'muxing') {
          dl.status = 'muxing';
          dl.muxProgress = effectiveMux.progress ?? 0;
        }
      };

      filteredActive.forEach(processMuxedVideo);
      filteredCompleted.forEach(processMuxedVideo);
      filteredFailed.forEach(processMuxedVideo);

      // Keep actively muxing video in active downloads so user sees progress
      const activelyMuxing = filteredCompleted.filter(d => (d.status as string) === 'muxing');
      if (activelyMuxing.length > 0) {
        filteredCompleted = filteredCompleted.filter(d => (d.status as string) !== 'muxing');
        for (const dl of activelyMuxing) {
          if (!filteredActive.some(a => a.gid === dl.gid)) {
            filteredActive.push(dl);
          }
        }
      }

      if (typeof metaStore.keys === 'function') {
        const allStoreKeys = await metaStore.keys();
        const liveGids = new Set(allDownloads.map(d => d.gid));
        const livePendingMuxes = get().pendingMuxes || [];
        const pendingMuxGids = new Set(livePendingMuxes.flatMap(m => [m.videoGid, ...getMuxAudioGids(m)]));
        const isTauriEnv = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
        let storeMutated = false;

        for (const key of allStoreKeys) {
          if (!liveGids.has(key) && !audioGidSet.has(key) && !pendingMuxGids.has(key)) {
            const cached = await metaStore.get<CachedMeta>(key);
            if (cached) {
              const isComplete = cached.status === 'complete' ||
                (!cached.status && Boolean(cached.totalLength) && cached.totalLength !== '0' && cached.totalLength === cached.completedLength);

              if (isComplete) {
                // Disk Reality Check: Verify candidate paths to ensure the file was not deleted from disk
                let resolvedFilePath: string | null = null;
                let resolvedDir = cached.dir;
                let isFileMissing = false;

                const checkPathOrTitle = cached.path || cached.title || '';
                const totalBytes = parseInt(cached.totalLength || '0', 10);
                const isBinaryMedia = BINARY_MEDIA_EXTENSIONS.test(checkPathOrTitle);
                const isHtmlTrap = isBinaryMedia && totalBytes > 0 && totalBytes < 4096;
                const isCorrupted = isHtmlTrap || Boolean(cached.isCorrupted || cached.fileCorrupt);

                if (isCorrupted) {
                  isFileMissing = true;
                  if (!cached.isCorrupted || !cached.fileMissing) {
                    cached.isCorrupted = true;
                    cached.fileCorrupt = true;
                    cached.fileMissing = true;
                    await metaStore.set(key, cached);
                    storeMutated = true;
                  }
                }

                if (isTauriEnv && !isCorrupted) {
                  const candidatePaths: string[] = [];
                  if (cached.path) {
                    candidatePaths.push(cached.path);
                  }
                  if (cached.dir && cached.title) {
                    const normDir = cached.dir.replace(/\\/g, '/').replace(/\/+$/, '');
                    candidatePaths.push(`${normDir}/${cached.title}`);
                  }
                  const defaultDir = (get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
                  if (defaultDir && cached.title) {
                    candidatePaths.push(`${defaultDir}/${cached.title}`);
                  }
                  if (cached.title) {
                    candidatePaths.push(`/mnt/WDC240/${cached.title}`);
                  }

                  for (const candPath of candidatePaths) {
                    try {
                      const exists = await invoke<boolean>('check_downloaded_file_exists', { path: candPath });
                      if (exists) {
                        resolvedFilePath = candPath;
                        const lastSlash = Math.max(candPath.lastIndexOf('/'), candPath.lastIndexOf('\\'));
                        resolvedDir = lastSlash !== -1 ? candPath.substring(0, lastSlash) : resolvedDir;
                        break;
                      }
                    } catch {}
                  }

                  // If candidate paths were checked and none exist on disk, the file was removed outside PDM!
                  // Retain in PDM with fileMissing: true instead of deleting metadata so user can redownload
                  if (!resolvedFilePath) {
                    isFileMissing = true;
                    resolvedFilePath = cached.path || (cached.title ? `${(get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${cached.title}` : '');
                    if (cached.fileMissing !== true) {
                      cached.fileMissing = true;
                      await metaStore.set(key, cached);
                      storeMutated = true;
                    }
                  } else {
                    let shouldUpdate = false;
                    if (cached.path !== resolvedFilePath || cached.dir !== resolvedDir) {
                      cached.path = resolvedFilePath;
                      cached.dir = resolvedDir;
                      shouldUpdate = true;
                    }
                    if (cached.fileMissing) {
                      delete cached.fileMissing;
                      shouldUpdate = true;
                    }
                    if (shouldUpdate) {
                      await metaStore.set(key, cached);
                      storeMutated = true;
                    }
                  }
                } else {
                  isFileMissing = Boolean(cached.fileMissing);
                  resolvedFilePath = cached.path || (cached.title ? `${(get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${cached.title}` : '');
                }

                const rehydratedDl: Aria2Download = {
                  gid: key,
                  status: 'complete',
                  fileMissing: isFileMissing,
                  fileCorrupt: isCorrupted,
                  totalLength: cached.totalLength,
                  completedLength: cached.completedLength,
                  downloadSpeed: '0',
                  dir: resolvedDir || (resolvedFilePath ? resolvedFilePath.substring(0, Math.max(resolvedFilePath.lastIndexOf('/'), resolvedFilePath.lastIndexOf('\\'))) : (get().defaultDownloadDir || '')),
                  files: cached.files && cached.files.length > 0
                    ? cached.files.map(f => resolvedFilePath ? { ...f, path: resolvedFilePath } : f)
                    : [{
                        path: resolvedFilePath || '',
                        length: cached.totalLength,
                        completedLength: cached.completedLength,
                        uris: (cached.downloadUrl || cached.sourceUrl) ? [{ status: 'used', uri: (cached.downloadUrl || cached.sourceUrl)! }] : []
                      }],
                  addedAt: cached.addedAt || Date.now(),
                };

                if (!filteredCompleted.some(d => d.gid === key)) {
                  filteredCompleted.push(rehydratedDl);
                }

                const safeCompletedDownloadUrl = cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
                  ? cached.downloadUrl
                  : undefined;
                metadataUpdates[key] = {
                  sourceUrl: cached.sourceUrl,
                  title: cached.title,
                  ...(safeCompletedDownloadUrl ? { downloadUrl: safeCompletedDownloadUrl } : {}),
                };
              } else if (cached.status === 'removed' || cached.status === 'error') {
                // Decision 2 - Option A: Retain cancelled & failed downloads in the Failed tab across restarts
                const rehydratedFailed: Aria2Download = {
                  gid: key,
                  status: cached.status as 'error' | 'removed',
                  totalLength: cached.totalLength || '0',
                  completedLength: cached.completedLength || '0',
                  downloadSpeed: '0',
                  dir: cached.dir || (get().defaultDownloadDir || ''),
                  files: cached.files && cached.files.length > 0
                    ? cached.files
                    : [{
                        path: cached.path || '',
                        length: cached.totalLength || '0',
                        completedLength: cached.completedLength || '0',
                        uris: cached.sourceUrl ? [{ status: 'used', uri: cached.sourceUrl }] : []
                      }],
                  addedAt: cached.addedAt || Date.now(),
                  errorMessage: cached.status === 'removed' ? 'Download was cancelled' : 'Download failed',
                };

                if (!filteredFailed.some(d => d.gid === key)) {
                  filteredFailed.push(rehydratedFailed);
                }

                const safeFailedDownloadUrl = cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
                  ? cached.downloadUrl
                  : undefined;
                if (cached.sourceUrl || cached.title || safeFailedDownloadUrl) {
                  metadataUpdates[key] = {
                    sourceUrl: cached.sourceUrl,
                    title: cached.title,
                    ...(safeFailedDownloadUrl ? { downloadUrl: safeFailedDownloadUrl } : {}),
                  };
                }
              }
            }
          }
        }

        if (storeMutated) {
          await metaStore.save();
        }

        filteredCompleted.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        filteredFailed.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      }

      // Live disk check for all completed downloads to catch deletions during active session
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        for (const dl of filteredCompleted) {
          const isPendingMux = (get().pendingMuxes || []).some(m => m.videoGid === dl.gid); // agyis: no-mutant
          if (!isPendingMux && !dl.fileCorrupt) { // agyis: no-mutant
            const p = dl.files && dl.files[0] ? dl.files[0].path : null;
            if (p) {
              try {
                const exists = await invoke<boolean>('check_downloaded_file_exists', { path: p });
                dl.fileMissing = !exists;
              } catch {}
            }
          }
        }
      }

      // Deduplicate and enforce strict mutual exclusivity across active, completed, and failed lists
      const activeGids = new Set<string>();
      const uniqueActive: Aria2Download[] = [];
      for (const dl of filteredActive) {
        if (dl.gid && !activeGids.has(dl.gid)) {
          activeGids.add(dl.gid);
          uniqueActive.push(dl);
        }
      }

      const completedGids = new Set<string>();
      const uniqueCompleted: Aria2Download[] = [];
      for (const dl of filteredCompleted) {
        if (dl.gid && !activeGids.has(dl.gid) && !completedGids.has(dl.gid)) {
          completedGids.add(dl.gid);
          uniqueCompleted.push(dl);
        }
      }

      const uniqueFailed: Aria2Download[] = [];
      const failedGids = new Set<string>();
      for (const dl of filteredFailed) {
        if (dl.gid && !activeGids.has(dl.gid) && !completedGids.has(dl.gid) && !failedGids.has(dl.gid)) {
          failedGids.add(dl.gid);
          uniqueFailed.push(dl);
        }
      }

      const liveMuxesAtCommit = get().pendingMuxes || [];
      for (const lm of liveMuxesAtCommit) {
        if (lm.status === 'muxing') {
          const idxInCompleted = uniqueCompleted.findIndex(d => d.gid === lm.videoGid);
          if (idxInCompleted !== -1) {
            const [moved] = uniqueCompleted.splice(idxInCompleted, 1);
            moved.status = 'muxing';
            moved.muxProgress = lm.progress ?? 0;
            if (!uniqueActive.some(a => a.gid === moved.gid)) {
              uniqueActive.push(moved);
            }
          } else {
            const existingActive = uniqueActive.find(a => a.gid === lm.videoGid);
            if (existingActive) {
              existingActive.status = 'muxing';
              existingActive.muxProgress = lm.progress ?? 0;
            }
          }
        }
      }

      set({
        active: uniqueActive,
        completed: uniqueCompleted,
        failed: uniqueFailed,
        globalSpeed: stats.downloadSpeed,
        downloadMetadata: metadataUpdates,
        engineStatus: 'connected',
        engineError: null,
      });
    } catch (error) {
      const err = error as Error;
      const priorError = get().engineError;
      const errorMessage = priorError || err?.message || 'Failed to connect to aria2 engine';

      set({
        engineStatus: 'error',
        engineError: errorMessage,
      });

      console.error('Failed to fetch aria2 status:', errorMessage, error);
    }
  },

  addDownload: async (
    url: string,
    headers: string[] = [],
    dir?: string,
    filename?: string,
    audioUrl?: string,
    checksum?: DetectedChecksum | string,
    sourceUrl?: string,
    fileSize?: number,
    audioTracks?: AudioDownloadInput[]
  ) => {
    if (url.includes('.m3u8') || url.includes('/hls_playlist/')) {
      console.warn('Attempted to download HLS manifest directly with aria2:', url);
    }

    let resolvedFileSize = fileSize;
    const { split, maxConnectionPerServer, minSplitSize } = calculateOptimalSplit({
      fileSize: resolvedFileSize,
      url,
      sourceUrl,
      userSetting: get().splitConnections,
      dynamicEnabled: get().dynamicConnections
    });

    const isMediaStream = Boolean(
      url.includes('googlevideo.com') ||
      (sourceUrl && (sourceUrl.includes('youtube.com') || sourceUrl.includes('youtu.be'))) ||
      url.includes('youtube.com') ||
      url.includes('youtu.be')
    );

    const hasUserAgent = headers.some(h => h.toLowerCase().startsWith('user-agent:'));
    const effectiveHeaders = [...headers];
    if (isMediaStream && !hasUserAgent) {
      effectiveHeaders.push('User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36');
    }

    const options: Record<string, string | string[]> = {
      'check-certificate': 'true',
      'split': String(split),
      'max-connection-per-server': String(maxConnectionPerServer),
      'min-split-size': minSplitSize,
      'stream-piece-selector': 'inorder',
    };
    if (effectiveHeaders.length > 0) {
      options['header'] = effectiveHeaders;
    }
    if (dir) {
      options['dir'] = dir;
    }
    if (checksum) {
      const formatted = formatChecksum(checksum);
      if (formatted) {
        options['checksum'] = formatted;
      }
    }

    let targetDir = dir || get().defaultDownloadDir;
    if (!targetDir) {
      try {
        const globalOpts = await aria2Client.getGlobalOption();
        targetDir = globalOpts['dir'] || '';
      } catch (e) {
        console.warn('Failed to get aria2c global dir', e);
      }
    }

    const sanitizedFilename = filename ? decodeFilename(filename) : undefined;
    const normalizedAudioInputs: AudioDownloadInput[] =
      audioTracks && audioTracks.length > 0
        ? audioTracks
        : audioUrl
          ? [{ url: audioUrl, ext: 'm4a', isDefault: true }]
          : [];

    if (normalizedAudioInputs.length > 0 && sanitizedFilename) { // agyis: no-mutant
      const lastDotIndex = sanitizedFilename.lastIndexOf('.');
      const hasExt = lastDotIndex !== -1;
      const base = hasExt ? sanitizedFilename.substring(0, lastDotIndex) : sanitizedFilename;
      const ext = hasExt ? sanitizedFilename.substring(lastDotIndex + 1) : 'mp4'; // agyis: no-mutant

      let videoFilename = `${base}.video.${ext}`;
      let finalFilename = sanitizedFilename;

      const isTauriEnv = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
      if (isTauriEnv) {
        videoFilename = await get().getUniqueFilename(videoFilename, targetDir);
        finalFilename = await get().getUniqueFilename(sanitizedFilename, targetDir);
      }

      const audioFilenames: string[] = [];
      for (let idx = 0; idx < normalizedAudioInputs.length; idx++) {
        const track = normalizedAudioInputs[idx];
        const trackExt = (track.ext || 'm4a').replace(/[^a-zA-Z0-9]/g, '') || 'm4a';
        const isoLang = track.language ? toIso639_2(track.language) : 'und';
        const hasExplicitLang = isoLang !== 'und';
        let trackFilename =
          normalizedAudioInputs.length === 1 && !hasExplicitLang
            ? `${base}.audio.${trackExt}`
            : `${base}.audio.${idx}.${isoLang}.${trackExt}`;
        if (isTauriEnv) {
          trackFilename = await get().getUniqueFilename(trackFilename, targetDir);
        }
        audioFilenames.push(trackFilename);
      }

      const proxiedVideoUrl = await resolveAria2DownloadUrl(url, effectiveHeaders);
      const proxiedAudioUrls = await Promise.all(
        normalizedAudioInputs.map((track) => resolveAria2DownloadUrl(track.url, effectiveHeaders))
      );

      const videoGid = await aria2Client.addUri([proxiedVideoUrl], { ...options, out: videoFilename });
      const audioGids: string[] = [];
      for (let idx = 0; idx < proxiedAudioUrls.length; idx++) {
        const aGid = await aria2Client.addUri([proxiedAudioUrls[idx]], { ...options, out: audioFilenames[idx] });
        audioGids.push(aGid);
      }

      const audioTracksMeta: MuxAudioTrackMeta[] = normalizedAudioInputs.map((track, idx) => {
        const iso = track.language ? toIso639_2(track.language) : 'und';
        return {
          gid: audioGids[idx],
          ...(iso !== 'und' ? { language: iso } : {}),
          ...(track.label ? { label: track.label } : {}),
          isDefault: track.isDefault ?? idx === 0,
        };
      });
      const primaryAudioGid = audioTracksMeta[0].gid;

      const metaUpdates: Record<string, { sourceUrl?: string; title?: string; downloadUrl?: string }> = {};
      const safeVideoDownloadUrl = url && !LOOPBACK_RANGE_PROXY_RE.test(url) ? url : undefined;
      if (sourceUrl || sanitizedFilename) { // agyis: no-mutant
        metaUpdates[videoGid] = {
          sourceUrl,
          title: sanitizedFilename,
          ...(safeVideoDownloadUrl ? { downloadUrl: safeVideoDownloadUrl } : {}),
        };
        for (let idx = 0; idx < audioGids.length; idx++) {
          const trackUrl = normalizedAudioInputs[idx].url;
          const safeTrackUrl = trackUrl && !LOOPBACK_RANGE_PROXY_RE.test(trackUrl) ? trackUrl : undefined;
          metaUpdates[audioGids[idx]] = {
            sourceUrl,
            title: sanitizedFilename,
            ...(safeTrackUrl ? { downloadUrl: safeTrackUrl } : {}),
          };
        }
      }

      set(state => ({
        downloadMetadata: { ...state.downloadMetadata, ...metaUpdates },
        pendingMuxes: [...(state.pendingMuxes || []), {
          videoGid,
          audioGid: primaryAudioGid,
          audioTracks: audioTracksMeta,
          finalFilename: finalFilename,
          status: 'waiting'
        }]
      }));

      if (sourceUrl || sanitizedFilename) { // agyis: no-mutant
        try {
          const metaStore = await getMetaStore();
          const now = Date.now();
          await metaStore.set(videoGid, {
            sourceUrl,
            downloadUrl: url,
            headers: effectiveHeaders,
            title: sanitizedFilename,
            companionAudioGid: primaryAudioGid,
            companionAudioTracks: audioTracksMeta,
            companionGid: primaryAudioGid,
            muxFinalFilename: finalFilename,
            totalLength: '0',
            completedLength: '0',
            addedAt: now
          }); // agyis: no-mutant
          for (let idx = 0; idx < audioGids.length; idx++) {
            const trackMeta = audioTracksMeta[idx];
            await metaStore.set(audioGids[idx], {
              sourceUrl,
              downloadUrl: normalizedAudioInputs[idx].url,
              headers: effectiveHeaders,
              title: sanitizedFilename,
              companionVideoGid: videoGid,
              isCompanionAudio: true,
              companionGid: videoGid,
              ...(trackMeta.language ? { audioLanguage: trackMeta.language } : {}),
              ...(trackMeta.label ? { audioLabel: trackMeta.label } : {}),
              isDefaultAudio: trackMeta.isDefault,
              muxFinalFilename: finalFilename,
              totalLength: '0',
              completedLength: '0',
              addedAt: now
            }); // agyis: no-mutant
          }
          await metaStore.save();
        } catch (e) {
          console.warn('Failed to save download meta to store', e);
        }
      }
    } else {
      let finalFilename = sanitizedFilename;

      if (!finalFilename && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        try {
          const res = await tauriFetch(url, { method: 'HEAD' });
          const cl = res.headers.get('content-length');
          if (cl && !resolvedFileSize) {
            const parsed = parseInt(cl, 10);
            if (!isNaN(parsed) && parsed > 0) {
              resolvedFileSize = parsed;
              const recomputed = calculateOptimalSplit({
                fileSize: resolvedFileSize,
                url,
                sourceUrl,
                userSetting: get().splitConnections,
                dynamicEnabled: get().dynamicConnections
              });
              options['split'] = String(recomputed.split);
              options['max-connection-per-server'] = String(recomputed.maxConnectionPerServer);
              options['min-split-size'] = recomputed.minSplitSize;
            }
          }
          const dispHeader = res.headers.get('content-disposition');
          if (dispHeader) {
            const parsed = parseContentDispositionFilename(dispHeader);
            if (parsed) {
              finalFilename = parsed;
            }
          }
          if (!finalFilename) {
            const pathname = new URL(res.url || url).pathname;
            const extracted = pathname.split('/').pop();
            finalFilename = extracted ? decodeFilename(extracted) : undefined;
          }
        } catch (e) {
          console.warn('Failed to fetch HEAD for filename', e);
          try {
            const fallback = new URL(url).pathname.split('/').pop();
            finalFilename = fallback ? decodeFilename(fallback) : undefined;
          } catch (err) {
            console.warn('Failed to parse fallback URL for filename', err);
          }
        }
      }

      if (finalFilename) {
        if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
          finalFilename = await get().getUniqueFilename(finalFilename, targetDir);
        }
        options['out'] = finalFilename;
      }
      const proxiedUrl = await resolveAria2DownloadUrl(url, effectiveHeaders);
      const gid = await aria2Client.addUri([proxiedUrl], options);

      const safeSingleDownloadUrl = url && !LOOPBACK_RANGE_PROXY_RE.test(url) ? url : undefined;
      if (sourceUrl || finalFilename || isGooglevideoUrl(url)) {
        set(state => ({
          downloadMetadata: {
            ...state.downloadMetadata,
            [gid]: {
              sourceUrl,
              title: finalFilename,
              ...(safeSingleDownloadUrl ? { downloadUrl: safeSingleDownloadUrl } : {}),
            }
          }
        }));
        try {
          const metaStore = await getMetaStore();
          await metaStore.set(gid, {
            sourceUrl,
            downloadUrl: url,
            headers: effectiveHeaders,
            title: sanitizedFilename || finalFilename,
            totalLength: resolvedFileSize ? String(resolvedFileSize) : '0',
            completedLength: '0',
            addedAt: Date.now()
          });
          await metaStore.save();
        } catch (e) {
          console.warn('Failed to save download meta to store', e);
        }
      }
    }

    await get().fetchDownloads();
  },

  pauseDownload: async (gid: string) => {
    const pendingMuxes = get().pendingMuxes || [];
    const mux = pendingMuxes.find(m => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
    try {
      await aria2Client.pause(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to pause video download', e);
      }
    }
    if (mux) {
      const companionAudioGids = getMuxAudioGids(mux).filter(aGid => aGid !== gid);
      if (companionAudioGids.length > 0) {
        const metaStore = await getMetaStore();
        const completedDownloads = get().completed || [];
        for (const aGid of companionAudioGids) {
          if (await isCompanionAudioAlreadyFinished(aGid, completedDownloads, metaStore)) {
            continue;
          }
          try {
            await aria2Client.pause(aGid);
          } catch (e) {
            if (!isBenignAria2TransitionError(e)) {
              console.warn('Failed to pause companion audio download', e);
            }
          }
        }
      }
    }
    await get().fetchDownloads();
  },

  resumeDownload: async (gid: string) => {
    const pendingMuxes = get().pendingMuxes || [];
    const mux = pendingMuxes.find(m => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
    const knownDownloads = [...(get().active || []), ...(get().failed || [])];
    await rebindStaleProxyUri(gid, knownDownloads.find(d => d.gid === gid));
    try {
      await aria2Client.unpause(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to unpause video download', e);
      }
    }
    if (mux) {
      const companionAudioGids = getMuxAudioGids(mux).filter(aGid => aGid !== gid);
      if (companionAudioGids.length > 0) {
        const metaStore = await getMetaStore();
        const completedDownloads = get().completed || [];
        for (const aGid of companionAudioGids) {
          if (await isCompanionAudioAlreadyFinished(aGid, completedDownloads, metaStore)) {
            continue;
          }
          await rebindStaleProxyUri(aGid, knownDownloads.find(d => d.gid === aGid));
          try {
            await aria2Client.unpause(aGid);
          } catch (e) {
            if (!isBenignAria2TransitionError(e)) {
              console.warn('Failed to unpause companion audio download', e);
            }
          }
        }
      }
    }
    await get().fetchDownloads();
  },

  cancelDownload: async (gid: string) => {
    const state = get();
    const pendingMuxes = state.pendingMuxes || [];
    const mux = pendingMuxes.find(m => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
    try {
      await aria2Client.remove(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to remove video download', e);
      }
    }
    const companionAudioGids = mux ? getMuxAudioGids(mux).filter(aGid => aGid !== gid) : [];
    if (companionAudioGids.length > 0) {
      markCancelledCompanionAudioGids(companionAudioGids);
    }
    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>(gid);

    if (mux) {
      const allDownloads = [...state.active, ...state.completed, ...state.failed];
      const videoDl = allDownloads.find(d => d.gid === gid);
      const companionAudioPaths = new Set<string>();
      let companionDir: string | undefined;

      for (const aGid of companionAudioGids) {
        try {
          await aria2Client.remove(aGid);
        } catch (e) {
          if (!isBenignAria2TransitionError(e)) {
            console.warn('Failed to remove companion audio download', e);
          }
        }
        try {
          await aria2Client.removeDownloadResult(aGid);
        } catch (e) {
          if (!isBenignAria2TransitionError(e)) {
            console.warn('Failed to remove companion audio download result', e);
          }
        }

        const aDl = allDownloads.find(d => d.gid === aGid);
        if (!companionDir && aDl?.dir) {
          companionDir = aDl.dir;
        }
        for (const f of aDl?.files || []) {
          if (f.path) companionAudioPaths.add(f.path);
        }

        const aCached = await metaStore.get<CachedMeta>(aGid);
        if (!companionDir && aCached?.dir) {
          companionDir = aCached.dir;
        }
        if (aCached?.path) {
          companionAudioPaths.add(aCached.path);
        }
        for (const f of aCached?.files || []) {
          if (f.path) companionAudioPaths.add(f.path);
        }
      }

      const taskDir = videoDl?.dir || companionDir || cached?.dir || get().defaultDownloadDir || undefined;
      if (mux.finalFilename && taskDir) {
        const normBaseDir = taskDir.replace(/\\/g, '/').replace(/\/+$/, '');
        const lastDot = mux.finalFilename.lastIndexOf('.');
        const baseName = lastDot !== -1 ? mux.finalFilename.substring(0, lastDot) : mux.finalFilename;
        companionAudioPaths.add(`${normBaseDir}/${baseName}.audio.m4a`);
        companionAudioPaths.add(`${normBaseDir}/${baseName}.audio.webm`);
        const muxTracks = getMuxAudioTracks(mux);
        for (let idx = 0; idx < muxTracks.length; idx++) {
          const isoLang = muxTracks[idx].language ? toIso639_2(muxTracks[idx].language) : 'und';
          companionAudioPaths.add(`${normBaseDir}/${baseName}.audio.${idx}.${isoLang}.m4a`);
          companionAudioPaths.add(`${normBaseDir}/${baseName}.audio.${idx}.${isoLang}.webm`);
        }
      }

      if (companionAudioPaths.size > 0) {
        deleteMuxArtifactPaths(Array.from(companionAudioPaths), taskDir);
      }

      set(s => {
        const nextMeta = { ...s.downloadMetadata };
        for (const aGid of companionAudioGids) {
          delete nextMeta[aGid];
        }
        return {
          pendingMuxes: s.pendingMuxes.filter(m => m !== mux),
          downloadMetadata: nextMeta,
        };
      });
    }

    try {
      if (cached) {
        await metaStore.set(gid, stripMuxMetaFields({ ...cached, status: 'removed' }));
        for (const aGid of companionAudioGids) {
          await metaStore.delete(aGid);
        }
        await metaStore.save();
      } else if (companionAudioGids.length > 0) {
        for (const aGid of companionAudioGids) {
          await metaStore.delete(aGid);
        }
        await metaStore.save();
      }
    } catch (e) {
      console.warn('Failed to persist cancelled status to metaStore', e);
    }

    await get().fetchDownloads();
  },

  deleteDownload: async (gid: string, removeLocalFile: boolean) => {
    const state = get();
    const pendingMuxes = state.pendingMuxes || [];
    const mux = pendingMuxes.find(m => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
    const companionGids = mux
      ? [mux.videoGid, ...getMuxAudioGids(mux)].filter((id, idx, arr) => id !== gid && arr.indexOf(id) === idx)
      : [];

    const allDownloads = [...state.active, ...state.completed, ...state.failed];
    const dl = allDownloads.find(d => d.gid === gid);
    const companionDls = companionGids
      .map(cGid => ({ gid: cGid, dl: allDownloads.find(d => d.gid === cGid) }))
      .filter((entry): entry is { gid: string; dl: Aria2Download | undefined } => Boolean(entry.gid));

    const removeAriaTask = async (taskGid: string, taskStatus?: string, forceRemoveIfUnknown = false) => {
      if (
        taskStatus === 'active' ||
        taskStatus === 'waiting' ||
        taskStatus === 'paused' ||
        (!taskStatus && forceRemoveIfUnknown)
      ) {
        try { await aria2Client.remove(taskGid); } catch {}
      }
      try { await aria2Client.removeDownloadResult(taskGid); } catch {}
    };

    if (dl) {
      await removeAriaTask(gid, dl.status);
    }
    const muxMayHaveLiveCompanion = Boolean(
      mux && (mux.status === 'waiting' || dl?.status === 'active' || dl?.status === 'waiting' || dl?.status === 'paused')
    );
    for (const entry of companionDls) {
      await removeAriaTask(entry.gid, entry.dl?.status, muxMayHaveLiveCompanion);
    }

    const metaStore = await getMetaStore();
    const cachedMeta = await metaStore.get<CachedMeta>(gid);
    const companionCachedMetas = await Promise.all(companionGids.map(cGid => metaStore.get<CachedMeta>(cGid)));

    if (removeLocalFile) {
      const firstCompanionDir = companionDls.find(e => e.dl?.dir)?.dl?.dir;
      const taskDir = dl?.dir || firstCompanionDir || get().defaultDownloadDir || undefined;
      const pathsToDelete = new Set<string>();

      // 1. Collect files from active/completed download objects
      const allTargetFiles = [
        ...(dl?.files || []),
        ...companionDls.flatMap(e => e.dl?.files || []),
      ];
      for (const f of allTargetFiles) {
        if (f.path) {
          pathsToDelete.add(f.path);
        }
      }

      // 2. Collect cached path from metadata store (handles muxed destination path)
      if (cachedMeta?.path) {
        pathsToDelete.add(cachedMeta.path);
      }
      for (const cMeta of companionCachedMetas) {
        if (cMeta?.path) {
          pathsToDelete.add(cMeta.path);
        }
      }

      // 3. Address path desync for muxed streams (both pending and completed)
      if (mux?.finalFilename) {
        const baseDir = taskDir || '';
        const lastDot = mux.finalFilename.lastIndexOf('.');
        const baseName = lastDot !== -1 ? mux.finalFilename.substring(0, lastDot) : mux.finalFilename;
        const ext = lastDot !== -1 ? mux.finalFilename.substring(lastDot + 1) : 'mp4';

        if (baseDir) {
          const normBaseDir = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
          pathsToDelete.add(`${normBaseDir}/${mux.finalFilename}`);
          pathsToDelete.add(`${normBaseDir}/${baseName}.video.${ext}`);
          pathsToDelete.add(`${normBaseDir}/${baseName}.video.mp4`);
          pathsToDelete.add(`${normBaseDir}/${baseName}.video.webm`);
          pathsToDelete.add(`${normBaseDir}/${baseName}.video.mkv`);
          pathsToDelete.add(`${normBaseDir}/${baseName}.audio.m4a`);
          pathsToDelete.add(`${normBaseDir}/${baseName}.audio.webm`);
          const muxTracks = getMuxAudioTracks(mux);
          for (let idx = 0; idx < muxTracks.length; idx++) {
            const isoLang = muxTracks[idx].language ? toIso639_2(muxTracks[idx].language) : 'und';
            pathsToDelete.add(`${normBaseDir}/${baseName}.audio.${idx}.${isoLang}.m4a`);
            pathsToDelete.add(`${normBaseDir}/${baseName}.audio.${idx}.${isoLang}.webm`);
          }
        }
      }

      // For any collected video/audio path, also derive candidate complementary streams
      for (const p of Array.from(pathsToDelete)) {
        if (/\.video\.[^.]+$/.test(p)) {
          pathsToDelete.add(p.replace(/\.video\.[^.]+$/, '') + '.mp4');
          pathsToDelete.add(p.replace(/\.video\.[^.]+$/, '') + '.audio.m4a');
          pathsToDelete.add(p.replace(/\.video\.[^.]+$/, '') + '.audio.webm');
        } else if (/\.audio(?:\.\d+\.[a-z0-9_-]+)?\.[^.]+$/i.test(p)) {
          const base = p.replace(/\.audio(?:\.\d+\.[a-z0-9_-]+)?\.[^.]+$/i, '');
          pathsToDelete.add(`${base}.mp4`);
          pathsToDelete.add(`${base}.video.mp4`);
        } else if (/\.(mp4|mkv|webm)$/i.test(p)) {
          const base = p.replace(/\.[^.]+$/, '');
          pathsToDelete.add(`${base}.video.mp4`);
          pathsToDelete.add(`${base}.video.webm`);
          pathsToDelete.add(`${base}.video.mkv`);
          pathsToDelete.add(`${base}.audio.m4a`);
          pathsToDelete.add(`${base}.audio.webm`);
        }
      }

      // 4. Support multi-file directory deletion
      if (allTargetFiles.length >= 1 && taskDir) {
        const normTaskDir = taskDir.replace(/\\/g, '/').replace(/\/+$/, '');
        const normTaskDirLower = normTaskDir.toLowerCase();
        const subDirs = new Set<string>();
        let hasRootFiles = false;

        for (const f of allTargetFiles) {
          if (f.path) {
            const normPath = f.path.replace(/\\/g, '/');
            const normPathLower = normPath.toLowerCase();
            const isSubPath = normPath.startsWith(normTaskDir + '/') ||
              (normTaskDir.includes(':') && normPathLower.startsWith(normTaskDirLower + '/'));

            if (isSubPath) {
              const rel = normPath.slice(normTaskDir.length + 1);
              const parts = rel.split('/');
              if (parts.length > 1) {
                subDirs.add(`${normTaskDir}/${parts[0]}`);
              } else {
                hasRootFiles = true;
              }
            }
          }
        }

        if (!hasRootFiles && subDirs.size === 1) {
          const multiFileFolder = Array.from(subDirs)[0];
          pathsToDelete.add(multiFileFolder);
        }
      }

      // 5. Delete all candidate files, folders, and .aria2 control files
      for (const filePath of Array.from(pathsToDelete)) {
        try {
          await invoke('delete_downloaded_file', { path: filePath, customDir: taskDir });
        } catch (e) {
          console.error('Failed to delete local file:', filePath, e);
        }
        try {
          await invoke('delete_downloaded_file', { path: `${filePath}.aria2`, customDir: taskDir });
        } catch {}
      }
    }

    const nextMeta = { ...get().downloadMetadata };
    delete nextMeta[gid];
    for (const cGid of companionGids) {
      delete nextMeta[cGid];
    }

    try {
      await metaStore.delete(gid);
      for (const cGid of companionGids) {
        await metaStore.delete(cGid);
      }
      await metaStore.save();
    } catch (e) {
      console.warn('Failed to delete metadata from store:', e);
    }

    if (mux) {
      set(s => ({
        pendingMuxes: s.pendingMuxes.filter(m => m !== mux),
        downloadMetadata: nextMeta
      }));
    } else {
      set({ downloadMetadata: nextMeta });
    }

    await get().fetchDownloads();
  },

  pauseAllDownloads: async () => {
    await aria2Client.pauseAll();
    await get().fetchDownloads();
  },

  resumeAllDownloads: async () => {
    const activeDownloads = get().active || [];
    const pendingMuxes = get().pendingMuxes || [];
    for (const dl of activeDownloads) {
      await rebindStaleProxyUri(dl.gid, dl);
    }
    for (const mux of pendingMuxes) {
      for (const aGid of getMuxAudioGids(mux)) {
        await rebindStaleProxyUri(aGid, activeDownloads.find(d => d.gid === aGid));
      }
    }
    await aria2Client.unpauseAll();
    await get().fetchDownloads();
  },

  clearCompletedDownloads: async () => {
    const completedList = get().completed || [];
    const pendingMuxes = get().pendingMuxes || [];
    const pendingMuxGids = new Set(pendingMuxes.flatMap(m => [m.videoGid, ...getMuxAudioGids(m)]));

    // Identify completed downloads that are not currently part of an active mux merge
    const gidsToDelete = new Set<string>();
    for (const d of completedList) {
      if (!pendingMuxGids.has(d.gid)) {
        gidsToDelete.add(d.gid);
      }
    }

    await aria2Client.purgeDownloadResult();

    try {
      const metaStore = await getMetaStore();

      if (typeof metaStore.keys === 'function') {
        const allKeys = await metaStore.keys();
        const activeOrWaitingGids = new Set([
          ...(get().active || []).map(d => d.gid),
          ...(get().failed || []).map(d => d.gid),
          ...pendingMuxGids,
        ]);
        for (const key of allKeys) {
          if (!activeOrWaitingGids.has(key)) {
            gidsToDelete.add(key);
          }
        }
      }

      // Explicitly protect any GIDs associated with in-flight pending muxes
      for (const gid of pendingMuxGids) {
        gidsToDelete.delete(gid);
      }

      if (gidsToDelete.size > 0) {
        for (const gid of gidsToDelete) {
          await metaStore.delete(gid);
        }
        await metaStore.save();

        const currentMeta = { ...get().downloadMetadata };
        for (const gid of gidsToDelete) {
          delete currentMeta[gid];
        }
        set({ downloadMetadata: currentMeta });
      }
    } catch (e) {
      console.warn('Failed to clean up completed downloads metadata from store:', e);
    }

    await get().fetchDownloads();
  },

  redownload: async (gid: string) => {
    const state = get();
    const allDownloads = [...state.active, ...state.completed, ...state.failed];
    const dl = allDownloads.find(d => d.gid === gid);
    if (!dl) return;

    const meta = state.downloadMetadata[gid];
    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>(gid);

    const nonProxyDlUri = dl.files?.[0]?.uris?.find(
      u => u.uri && !u.uri.includes('undefined') && !LOOPBACK_RANGE_PROXY_RE.test(u.uri)
    )?.uri;
    const nonProxyCachedUri = cached?.files?.[0]?.uris?.find(
      u => u.uri && !u.uri.includes('undefined') && !LOOPBACK_RANGE_PROXY_RE.test(u.uri)
    )?.uri;
    const cachedDownloadUrl =
      cached?.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
        ? cached.downloadUrl
        : undefined;

    const sourceUrl = meta?.sourceUrl || cached?.sourceUrl || nonProxyDlUri || nonProxyCachedUri;
    const rawPath = dl.files?.[0]?.path || cached?.path || '';
    const lastSlash = Math.max(rawPath.lastIndexOf('/'), rawPath.lastIndexOf('\\'));
    const fileName = meta?.title || cached?.title || (lastSlash !== -1 ? rawPath.substring(lastSlash + 1) : rawPath);
    const dir = dl.dir || cached?.dir || state.defaultDownloadDir || undefined;

    if (!sourceUrl && !cachedDownloadUrl && !nonProxyDlUri && !nonProxyCachedUri) {
      console.warn('Cannot redownload: source URL not found for gid', gid);
      return;
    }

    // If it is a YouTube / stream URL, stage it or re-extract
    if (sourceUrl && (sourceUrl.includes('youtube.com') || sourceUrl.includes('youtu.be'))) {
      try {
        const { ytdlpClient } = await import('@/lib/ytdlpClient');
        const info = await ytdlpClient.extractVideoInfo(sourceUrl);
        if (info.formats && info.formats.length > 0) {
          await state.stageDownload({
            url: sourceUrl,
            sourceUrl,
            headers: cached?.headers || [],
            filename: fileName || info.title,
            mediaFormats: info.formats,
          });
          await state.deleteDownload(gid, false);
          return;
        }
      } catch (e) {
        console.warn('Failed to re-extract video info, falling back to direct add:', e);
      }
    }

    // For direct downloads:
    // Look for direct file URI:
    const directUrl = cachedDownloadUrl || nonProxyDlUri || nonProxyCachedUri;
    const urlToDownload = directUrl || sourceUrl;
    if (!urlToDownload) {
      console.warn('Cannot redownload: URL to download not found for gid', gid);
      return;
    }

    const headers = cached?.headers || [];
    const rawFileSize = cached?.totalLength ? parseInt(cached.totalLength, 10) : (dl.totalLength ? parseInt(dl.totalLength, 10) : undefined);
    const isCorruptedLength = rawFileSize !== undefined && rawFileSize > 0 && rawFileSize < 4096;
    const expectedFileSize = (!isCorruptedLength && rawFileSize && rawFileSize > 0) ? rawFileSize : undefined;

    await state.addDownload(urlToDownload, headers, dir, fileName, undefined, undefined, sourceUrl, expectedFileSize);
    await state.deleteDownload(gid, false);
  },

  setSpeedLimit: async (bytesPerSecond: string) => {
    await aria2Client.changeGlobalOption({ 'max-overall-download-limit': bytesPerSecond });
  },

  getUniqueFilename: async (name: string, dir?: string): Promise<string> => {
    let targetDir = dir || get().defaultDownloadDir;
    if (!targetDir) {
      try {
        const globalOpts = await aria2Client.getGlobalOption();
        targetDir = globalOpts['dir'] || '';
      } catch (e) {
        console.warn('Failed to get aria2c global dir', e);
      }
    }

    if (!targetDir || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return name;
    let uniqueName = name;
    let counter = 1;

    const lastDotIndex = name.lastIndexOf('.');
    const hasExt = lastDotIndex !== -1 && lastDotIndex > 0;
    let base = hasExt ? name.substring(0, lastDotIndex) : name;
    const ext = hasExt ? name.substring(lastDotIndex) : '';

    const match = base.match(/ \((\d+)\)$/);
    if (match) {
      base = base.substring(0, base.length - match[0].length);
      counter = parseInt(match[1], 10) + 1;
    }

    try {
      while (await invoke('check_downloaded_file_exists', { path: await join(targetDir, uniqueName) })) {
        uniqueName = `${base} (${counter})${ext}`;
        counter++;
      }
    } catch (e) {
      console.warn('Failed to check file existence', e);
    }
    return uniqueName;
  }
});
