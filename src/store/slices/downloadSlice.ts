import type { StateCreator } from 'zustand';
import { aria2Client, type Aria2Download } from '@/lib/aria2Client';
import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { type Store, load } from '@tauri-apps/plugin-store';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { fetchPublicUrl, hasTauriIpc, isTauri, redactUrlForLog } from '@/lib/platform';
import {
  formatChecksum,
  decodeFilename,
  parseContentDispositionFilename,
  isSafeHttpUrl,
  isPublicHttpUrl,
  isYouTubePageUrl,
  sanitizeHeaderLines,
  type DetectedChecksum,
} from '@/lib/utils';
import { calculateOptimalSplit } from '@/lib/networkOptimizer';
import { toIso639_2 } from '@/lib/audioLanguages';
import type {
  AudioDownloadInput,
  DownloadMetadata,
  DownloadState,
  MuxAudioTrackMeta,
  PendingMux,
  StagedDownload,
} from '../types';
import { isSamePendingMux } from './muxSlice';
import {
  type CachedMeta,
  type MuxFfmpegAudioInput,
  getMuxAudioTracks,
  getMuxAudioGids,
  buildMuxFfmpegArgs,
  stripMuxMetaFields,
  deleteMuxArtifactPaths,
  runFfmpegMux,
} from './muxRunner';
import {
  LOOPBACK_RANGE_PROXY_RE,
  clearReboundProxyGids,
  pruneReboundProxyGid,
  isGooglevideoUrl,
  resolveAria2DownloadUrl,
  rebindStaleProxyUri,
} from './rangeProxyHelpers';
import {
  stripSensitiveHeaders,
  setActiveHeaders,
  getActiveHeaders,
  deleteActiveHeaders,
  clearActiveHeaders,
  getCachedFileExists,
  recordFileExists,
  invalidateFileExists,
  parseSafeInt,
} from './downloadMetaCache';

const MAX_UNIQUE_FILENAME_ATTEMPTS = 10_000;
const HEAD_REQUEST_TIMEOUT_MS = 8_000;
const STARTUP_ENGINE_ERROR_RE = /port|collision|occupied|bind|spawn|sidecar|failed to start|failed to find available/i;

export type { CachedMeta, MuxFfmpegAudioInput };
export { getMuxAudioTracks, getMuxAudioGids, buildMuxFfmpegArgs, isGooglevideoUrl };

export const BINARY_MEDIA_EXTENSIONS = /\.(mkv|mp4|avi|mov|webm|flv|wmv|m4v|mpg|mpeg|zip|rar|7z|tar|gz|bz2|xz|exe|iso|dmg|bin|apk|msi)$/i;

const mockMetaStore = new Map<string, unknown>();
const activeMuxLocks = new Set<string>();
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

export async function getMetaStore(): Promise<Store> {
  if (!metaStoreCache) {
    if (hasTauriIpc()) {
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
  clearReboundProxyGids();
  clearActiveHeaders();
  invalidateFileExists();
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
  downloadMetadata: Record<string, DownloadMetadata>;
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

export const createDownloadSlice: StateCreator<DownloadState, [], [], DownloadDataSlice> = (set, get) => {
  let fetchDownloadsInFlight: Promise<void> | null = null;
  let rerunFetchDownloadsRequested = false;
  let fetchGeneration = 0;
  const reservedFilenames = new Set<string>();
  const stagedQueue: StagedDownload[] = [];

  const bumpMutationGeneration = () => {
    fetchGeneration++;
    if (fetchDownloadsInFlight) {
      rerunFetchDownloadsRequested = true;
    }
  };

  const makeReservationKey = (dirPath: string, fileName: string): string =>
    `${dirPath.replace(/\\/g, '/').replace(/\/+$/, '')}/${fileName}`;

  const resolveUniqueFilename = async (
    name: string,
    dir?: string,
    reserve = false
  ): Promise<{ uniqueName: string; reservationKey?: string }> => {
    let targetDir = dir || get().defaultDownloadDir;
    if (!targetDir) {
      try {
        const globalOpts = await aria2Client.getGlobalOption();
        targetDir = globalOpts['dir'] || '';
      } catch (e) {
        console.warn('Failed to get aria2c global dir', e);
      }
    }

    if (!targetDir || !isTauri()) {
      return { uniqueName: name };
    }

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
      for (let attempt = 0; attempt < MAX_UNIQUE_FILENAME_ATTEMPTS; attempt++) {
        const key = makeReservationKey(targetDir, uniqueName);
        if (reservedFilenames.has(key)) {
          uniqueName = `${base} (${counter})${ext}`;
          counter++;
          continue;
        }
        let candidatePath: string;
        try {
          const joined = await join(targetDir, uniqueName);
          candidatePath = typeof joined === 'string' && joined.length > 0
            ? joined
            : `${targetDir.replace(/[\\/]+$/, '')}/${uniqueName}`;
        } catch {
          candidatePath = `${targetDir.replace(/[\\/]+$/, '')}/${uniqueName}`;
        }
        const exists = await invoke<boolean>('check_downloaded_file_exists', {
          path: candidatePath,
        });
        if (!exists && !reservedFilenames.has(makeReservationKey(targetDir, uniqueName))) {
          break;
        }
        uniqueName = `${base} (${counter})${ext}`;
        counter++;
      }
    } catch (e) {
      console.warn('Failed to check file existence', e);
    }

    if (reserve) {
      const reservationKey = makeReservationKey(targetDir, uniqueName);
      reservedFilenames.add(reservationKey);
      return { uniqueName, reservationKey };
    }
    return { uniqueName };
  };

  const executeFetchDownloads = async (myGen: number): Promise<void> => {
    try {
      const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'dir', 'files', 'errorMessage', 'bitfield', 'numPieces', 'connections', 'pieceLength'];
      const snapshot = await aria2Client.fetchStatusSnapshot(keys);
      const cloneDl = (d: Aria2Download): Aria2Download => ({
        ...d,
        files: d.files ? d.files.map((f) => ({ ...f })) : [],
      });
      const active = snapshot.active.map(cloneDl);
      const waiting = snapshot.waiting.map(cloneDl);
      const stopped = snapshot.stopped.map(cloneDl);
      const stats = snapshot.stats;

      if (isInitialFetch) {
        isInitialFetch = false;
        if (isTauri() && active.length > 0) {
          for (const dl of active) {
            try {
              await aria2Client.pause(dl.gid);
              dl.status = 'paused';
            } catch (err) {
              if (!isBenignAria2TransitionError(err)) {
                console.warn(`Failed to pause active download ${dl.gid} during initial fetch:`, err);
              }
            }
          }
        }
      }

      if (myGen !== fetchGeneration) {
        return;
      }

      const combinedActive = [...active, ...waiting];
      const completed = stopped.filter(d => d.status === 'complete');
      const failed = stopped.filter(d => d.status === 'error' || d.status === 'removed');

      const metaStore = await getMetaStore();
      const allDownloads = [...combinedActive, ...completed, ...failed];
      const metaByGid = new Map<string, CachedMeta | null>();
      const getCachedMeta = async (gid: string): Promise<CachedMeta | null> => {
        if (metaByGid.has(gid)) {
          return metaByGid.get(gid) ?? null;
        }
        const entry = await metaStore.get<CachedMeta>(gid);
        const cloned = entry ? { ...entry } : null;
        metaByGid.set(gid, cloned);
        return cloned;
      };
      const setCachedMeta = async (gid: string, value: CachedMeta): Promise<void> => {
        const snapshot = { ...value };
        metaByGid.set(gid, snapshot);
        if (myGen === fetchGeneration) {
          await metaStore.set(gid, snapshot);
        }
      };

      // Batch-read all known metadata for this poll cycle once.
      await Promise.all(
        allDownloads.map(async (dl) => {
          if (!metaByGid.has(dl.gid)) {
            const entry = await metaStore.get<CachedMeta>(dl.gid);
            metaByGid.set(dl.gid, entry ? { ...entry } : null);
          }
        })
      );

      if (myGen !== fetchGeneration) {
        return;
      }

      let hasChanges = false;
      const fetchedMetadataUpdates: Record<string, DownloadMetadata> = {};

      for (const dl of allDownloads) {
        if (myGen !== fetchGeneration) {
          return;
        }
        if (cancelledCompanionAudioGids.has(dl.gid)) {
          continue;
        }
        const total = parseSafeInt(dl.totalLength);
        const done = parseSafeInt(dl.completedLength);

        let cached = await getCachedMeta(dl.gid);

        if (!cached) {
          cached = { totalLength: dl.totalLength, completedLength: dl.completedLength, addedAt: Date.now() };
          await setCachedMeta(dl.gid, cached);
          hasChanges = true;
        } else if (!cached.addedAt) {
          cached = { ...cached, addedAt: Date.now() };
          await setCachedMeta(dl.gid, cached);
          hasChanges = true;
        }

        if (total === 0 && cached.totalLength) {
          dl.totalLength = cached.totalLength;
        }
        if (done === 0 && cached.completedLength) {
          dl.completedLength = cached.completedLength;
        }

        dl.addedAt = cached.addedAt;

        if ((dl.status === 'paused' || dl.status === 'waiting') && myGen === fetchGeneration) {
          await rebindStaleProxyUri(dl.gid, getMetaStore, dl, cached);
        }

        if (dl.status === 'complete') {
          const resolvedDir = dl.dir || cached.dir;
          const resolvedFiles = (dl.files && dl.files.length > 0) ? dl.files : cached.files;
          const resolvedPath = cached.path || dl.files?.[0]?.path;
          const resolvedTitle = cached.title
            ? decodeFilename(cached.title)
            : (dl.files?.[0]?.path ? decodeFilename(dl.files[0].path.split(/[/\\]/).pop() || '') : undefined);
          const uriFromDl = dl.files?.[0]?.uris?.find(u => u.uri && !u.uri.includes('undefined') && u.uri !== 'Unknown URL' && !LOOPBACK_RANGE_PROXY_RE.test(u.uri))?.uri;
          const resolvedDownloadUrl = uriFromDl || cached.downloadUrl;
          const resolvedHeaders = cached.headers;

          // HTML Trap Detection: Check if media or binary file is under 4KB (masquerading HTML error page)
          const filePathOrTitle = resolvedPath || resolvedTitle || '';
          const totalBytes = parseSafeInt(dl.totalLength || cached.totalLength);
          const isBinaryMedia = BINARY_MEDIA_EXTENSIONS.test(filePathOrTitle);
          const isHtmlTrap = isBinaryMedia && totalBytes > 0 && totalBytes < 4096;

          if (isHtmlTrap) {
            dl.fileCorrupt = true;
            dl.fileMissing = true;
          }

          if (
            cached.status !== 'complete' ||
            cached.dir !== resolvedDir ||
            cached.path !== resolvedPath ||
            cached.title !== resolvedTitle ||
            cached.downloadUrl !== resolvedDownloadUrl ||
            cached.isCorrupted !== (isHtmlTrap || Boolean(cached.isCorrupted)) ||
            (isHtmlTrap && (!cached.fileCorrupt || !cached.fileMissing)) ||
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
            await setCachedMeta(dl.gid, cached);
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
          fetchedMetadataUpdates[dl.gid] = {
            ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
            ...(cached.title ? { title: decodeFilename(cached.title) } : {}),
            ...(safeDownloadUrl ? { downloadUrl: safeDownloadUrl } : {}),
          };
        }

        if (total > 0 && (cached.totalLength !== dl.totalLength || (dl.status !== 'active' && cached.completedLength !== dl.completedLength))) {
          cached = { ...cached, totalLength: dl.totalLength, completedLength: dl.completedLength };
          await setCachedMeta(dl.gid, cached);
          hasChanges = true;
        }
      }
      if (hasChanges && myGen === fetchGeneration) {
        await metaStore.save();
      }

      if (myGen !== fetchGeneration) {
        return;
      }

      const prevCompleted = get().completed || [];
      const prevFailed = get().failed || [];

      const newCompleted = completed.filter(c => !prevCompleted.find(p => p.gid === c.gid));
      const newFailed = failed.filter(f => !prevFailed.find(p => p.gid === f.gid));

      const notify = async (title: string, body: string) => {
        if (myGen !== fetchGeneration) return;
        try {
          let permissionGranted = await isPermissionGranted();
          if (!permissionGranted) {
            const permission = await requestPermission();
            permissionGranted = permission === 'granted';
          }
          if (permissionGranted && myGen === fetchGeneration) {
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
        const cached = await getCachedMeta(dl.gid);
        if (cached?.isCompanionAudio || cached?.companionVideoGid) {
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
          finalFilename = decodeFilename(cached.muxFinalFilename);
        } else if ((cached?.isCompanionAudio || cached?.companionVideoGid) && cached?.companionVideoGid) {
          const vCached = await getCachedMeta(cached.companionVideoGid);
          if (vCached?.companionAudioTracks && vCached.companionAudioTracks.length > 0 && (vCached.muxFinalFilename || cached.muxFinalFilename)) {
            videoGid = cached.companionVideoGid;
            audioTracks = vCached.companionAudioTracks;
            audioGid = vCached.companionAudioTracks[0].gid;
            finalFilename = decodeFilename(vCached.muxFinalFilename || cached.muxFinalFilename);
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
            finalFilename = decodeFilename(vCached?.muxFinalFilename || cached.muxFinalFilename);
          }
        } else if (cached?.companionAudioGid && cached?.muxFinalFilename) {
          videoGid = dl.gid;
          audioGid = cached.companionAudioGid;
          finalFilename = decodeFilename(cached.muxFinalFilename);
          const aCached = await getCachedMeta(audioGid);
          if (aCached && (aCached.audioLanguage || aCached.audioLabel || aCached.isDefaultAudio !== undefined)) {
            audioTracks = [{
              gid: audioGid,
              language: aCached.audioLanguage,
              label: aCached.audioLabel,
              isDefault: aCached.isDefaultAudio ?? true,
            }];
          }
        } else if (cached?.companionGid && cached?.muxFinalFilename) {
          const isAudio = Boolean(
            cached.isCompanionAudio ||
            cached.companionVideoGid ||
            cached.downloadUrl?.includes('itag=140') ||
            dl.files?.[0]?.path?.includes('.audio.') ||
            cached.path?.includes('.audio.')
          );
          if (!isAudio) {
            videoGid = dl.gid;
            audioGid = cached.companionGid;
          } else {
            videoGid = cached.companionGid;
            audioGid = dl.gid;
          }
          finalFilename = decodeFilename(cached.muxFinalFilename);
        }

        if (videoGid && audioGid && finalFilename) {
          const alreadyTracked = currentPendingMuxes.some(
            m => m.videoGid === videoGid ||
                 (m.videoGid === audioGid && m.audioGid === videoGid)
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

      if (newlyDiscoveredMuxes.length > 0 && myGen === fetchGeneration) {
        const verifiedNewMuxes: PendingMux[] = [];
        for (const m of newlyDiscoveredMuxes) {
          if (activeMuxLocks.has(m.videoGid)) continue;
          const vCached = await getCachedMeta(m.videoGid);
          const trackGids = getMuxAudioGids(m);
          const aCachedList = await Promise.all(trackGids.map(g => getCachedMeta(g)));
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

      if (pendingMuxes.length > 0 && myGen === fetchGeneration) {
        const resolveCompleted = async (gid: string): Promise<Aria2Download | undefined> => {
          const direct = completed.find(c => c.gid === gid);
          if (direct) return direct;
          const cached = await getCachedMeta(gid);
          const filePath = cached?.path || cached?.files?.[0]?.path;
          const isDone = cached && (
            cached.status === 'complete' ||
            (Boolean(cached.totalLength) && cached.totalLength !== '0' && cached.totalLength === cached.completedLength)
          );
          if (isDone && filePath) {
            let exists = true;
            if (isTauri()) {
              try {
                exists = await invoke<boolean>('check_downloaded_file_exists', { path: filePath });
                recordFileExists(filePath, exists);
              } catch (err) {
                console.warn(`Failed to verify downloaded file existence for ${filePath}:`, err);
                exists = false;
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
              pendingMuxes: state.pendingMuxes.filter(m => !isSamePendingMux(m, muxItem)), // agyis: no-mutant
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
            pendingMuxes: state.pendingMuxes.filter(m => !isSamePendingMux(m, muxItem)) // agyis: no-mutant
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
            let muxReservationKey: string | undefined;

            try {
              const tracks = getMuxAudioTracks(mux);
              const vComplete = await resolveCompleted(mux.videoGid);
              const aCompletes = await Promise.all(tracks.map(t => resolveCompleted(t.gid)));

              if (vComplete && tracks.length > 0 && aCompletes.every((a): a is Aria2Download => Boolean(a))) {
                const vPath = vComplete.files[0]?.path;
                const aPaths = aCompletes.map(a => a.files[0]?.path);

                if (vPath && aPaths.every((p): p is string => Boolean(p))) {
                  const targetDir = (vComplete.dir || get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
                  const derivedFallbackName = decodeFilename((vPath.replace(/\.video\.[^.]+$/, '') + '.mp4').split(/[/\\]/).pop() || 'video.mp4');
                  const baseFinalFilename = mux.finalFilename ? decodeFilename(mux.finalFilename) : derivedFallbackName;
                  let resolvedFinalFilename = baseFinalFilename;
                  if (isTauri() && targetDir) {
                    const resolved = await resolveUniqueFilename(baseFinalFilename, targetDir, true);
                    resolvedFinalFilename = resolved.uniqueName;
                    muxReservationKey = resolved.reservationKey;
                  }
                  const finalPath = targetDir
                    ? `${targetDir}/${resolvedFinalFilename}`
                    : (vPath.replace(/\.video\.[^.]+$/, '') + '.mp4');

                  if (myGen !== fetchGeneration) {
                    continue;
                  }

                  mux.finalFilename = resolvedFinalFilename;
                  mux.status = 'muxing';
                  set(state => ({
                    pendingMuxes: (state.pendingMuxes || []).map(m =>
                      m.videoGid === mux.videoGid ? { ...m, finalFilename: resolvedFinalFilename, status: 'muxing' as const } : m
                    ),
                  }));

                  const vTotal = parseSafeInt(vComplete.totalLength);
                  const aTotal = aCompletes.reduce((sum, a) => sum + parseSafeInt(a.totalLength), 0);
                  const totalBytesToMux = (vTotal + aTotal) || 1;

                  launchedMux = true;
                  runFfmpegMux({
                    vPath,
                    audioInputs: tracks.map((track, idx) => ({
                      path: aPaths[idx],
                      language: track.language,
                      label: track.label,
                      isDefault: track.isDefault,
                    })),
                    finalPath,
                    totalBytesToMux,
                    onProgress: (pct) => {
                      mux.progress = pct;
                      set(state => ({
                        pendingMuxes: state.pendingMuxes.map(m => m.videoGid === mux.videoGid ? { ...m, progress: pct } : m),
                        active: state.active.map(a => a.gid === mux.videoGid ? { ...a, muxProgress: pct } : a),
                      }));
                    },
                  }).then(async output => {
                    if (output.code === 0) {
                      const isStillPending = get().pendingMuxes.some(m => isSamePendingMux(m, mux)); // agyis: no-mutant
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
                    if (muxReservationKey) {
                      reservedFilenames.delete(muxReservationKey);
                    }
                    activeMuxLocks.delete(mux.videoGid);
                  });
                }
              }
            } finally {
              if (!launchedMux) {
                if (muxReservationKey) {
                  reservedFilenames.delete(muxReservationKey);
                }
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

        const vTotal = parseSafeInt(dl.totalLength);
        const aTotal = companionAudioList.reduce((sum, d) => sum + parseSafeInt(d.totalLength), 0);
        const vDone = parseSafeInt(dl.completedLength);
        const aDone = companionAudioList.reduce((sum, d) => sum + parseSafeInt(d.completedLength), 0);
        const vSpeed = parseSafeInt(dl.downloadSpeed);
        const aSpeed = companionAudioList.reduce((sum, d) => sum + parseSafeInt(d.downloadSpeed), 0);

        dl.totalLength = String(vTotal + aTotal);
        dl.completedLength = String(vDone + aDone);
        dl.downloadSpeed = String(vSpeed + aSpeed);

        const hasConnData = dl.connections !== undefined || companionAudioList.some(d => d.connections !== undefined);
        if (hasConnData) {
          const vConn = parseSafeInt(dl.connections);
          const aConn = companionAudioList.reduce((sum, d) => sum + parseSafeInt(d.connections), 0);
          dl.connections = String(vConn + aConn);
        }

        if (mux.finalFilename && dl.files && dl.files.length > 0) {
          const safeMuxFilename = decodeFilename(mux.finalFilename);
          const currentPath = dl.files[0].path;
          const lastSlash = Math.max(currentPath.lastIndexOf('/'), currentPath.lastIndexOf('\\'));
          const dir = lastSlash !== -1 ? currentPath.substring(0, lastSlash + 1) : (dl.dir ? (dl.dir.endsWith('/') ? dl.dir : `${dl.dir}/`) : '');
          dl.files[0] = {
            ...dl.files[0],
            path: dir ? `${dir}${safeMuxFilename}` : safeMuxFilename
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
      const activelyMuxing = filteredCompleted.filter(d => d.status === 'muxing');
      if (activelyMuxing.length > 0) {
        filteredCompleted = filteredCompleted.filter(d => d.status !== 'muxing');
        for (const dl of activelyMuxing) {
          if (!filteredActive.some(a => a.gid === dl.gid)) {
            filteredActive.push(dl);
          }
        }
      }

      const isTauriEnv = isTauri();
      const nowMs = Date.now();

      if (typeof metaStore.keys === 'function') {
        const allStoreKeys = await metaStore.keys();
        const liveGids = new Set(allDownloads.map(d => d.gid));
        const livePendingMuxes = get().pendingMuxes || [];
        const pendingMuxGids = new Set(livePendingMuxes.flatMap(m => [m.videoGid, ...getMuxAudioGids(m)]));
        let storeMutated = false;

        for (const key of allStoreKeys) {
          if (myGen !== fetchGeneration) {
            return;
          }
          if (!liveGids.has(key) && !audioGidSet.has(key) && !pendingMuxGids.has(key)) {
            const cached = await getCachedMeta(key);
            if (cached) {
              const safeTitle = cached.title ? decodeFilename(cached.title) : undefined;
              const isComplete = cached.status === 'complete' ||
                (!cached.status && Boolean(cached.totalLength) && cached.totalLength !== '0' && cached.totalLength === cached.completedLength);

              if (isComplete) {
                // Disk Reality Check: Verify candidate paths with 30s TTL cache
                let resolvedFilePath: string | null = null;
                let resolvedDir = cached.dir;
                let isFileMissing = false;

                const checkPathOrTitle = cached.path || safeTitle || '';
                const totalBytes = parseSafeInt(cached.totalLength);
                const isBinaryMedia = BINARY_MEDIA_EXTENSIONS.test(checkPathOrTitle);
                const isHtmlTrap = isBinaryMedia && totalBytes > 0 && totalBytes < 4096;
                const isCorrupted = isHtmlTrap || Boolean(cached.isCorrupted || cached.fileCorrupt);

                if (isCorrupted) {
                  isFileMissing = true;
                  if (!cached.isCorrupted || !cached.fileMissing) {
                    const updated: CachedMeta = {
                      ...cached,
                      isCorrupted: true,
                      fileCorrupt: true,
                      fileMissing: true,
                    };
                    await setCachedMeta(key, updated);
                    storeMutated = true;
                  }
                }

                if (isTauriEnv && !isCorrupted) {
                  const candidatePaths: string[] = [];
                  if (cached.path) {
                    candidatePaths.push(cached.path);
                  }
                  if (cached.dir && safeTitle) {
                    const normDir = cached.dir.replace(/\\/g, '/').replace(/\/+$/, '');
                    candidatePaths.push(`${normDir}/${safeTitle}`);
                  }
                  const defaultDir = (get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
                  if (defaultDir && safeTitle) {
                    candidatePaths.push(`${defaultDir}/${safeTitle}`);
                  }

                  for (const candPath of candidatePaths) {
                    const cachedExists = getCachedFileExists(candPath, nowMs);
                    if (cachedExists !== null) {
                      if (cachedExists) {
                        resolvedFilePath = candPath;
                        const lastSlash = Math.max(candPath.lastIndexOf('/'), candPath.lastIndexOf('\\'));
                        resolvedDir = lastSlash !== -1 ? candPath.substring(0, lastSlash) : resolvedDir;
                        break;
                      }
                      continue;
                    }
                    try {
                      const exists = await invoke<boolean>('check_downloaded_file_exists', { path: candPath });
                      recordFileExists(candPath, exists, nowMs);
                      if (exists) {
                        resolvedFilePath = candPath;
                        const lastSlash = Math.max(candPath.lastIndexOf('/'), candPath.lastIndexOf('\\'));
                        resolvedDir = lastSlash !== -1 ? candPath.substring(0, lastSlash) : resolvedDir;
                        break;
                      }
                    } catch (err) {
                      console.warn(`Failed to verify candidate file existence for ${candPath}:`, err);
                    }
                  }

                  // If candidate paths were checked and none exist on disk, the file was removed outside PDM!
                  // Retain in PDM with fileMissing: true instead of deleting metadata so user can redownload
                  if (!resolvedFilePath) {
                    isFileMissing = true;
                    resolvedFilePath = cached.path || (safeTitle ? `${(get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${safeTitle}` : '');
                    if (cached.fileMissing !== true) {
                      await setCachedMeta(key, { ...cached, fileMissing: true });
                      storeMutated = true;
                    }
                  } else {
                    const nextMeta: CachedMeta = { ...cached };
                    let shouldUpdate = false;
                    if (nextMeta.path !== resolvedFilePath || nextMeta.dir !== resolvedDir) {
                      nextMeta.path = resolvedFilePath;
                      nextMeta.dir = resolvedDir;
                      shouldUpdate = true;
                    }
                    if (nextMeta.fileMissing) {
                      delete nextMeta.fileMissing;
                      shouldUpdate = true;
                    }
                    if (shouldUpdate) {
                      await setCachedMeta(key, nextMeta);
                      storeMutated = true;
                    }
                  }
                } else {
                  isFileMissing = Boolean(cached.fileMissing);
                  resolvedFilePath = cached.path || (safeTitle ? `${(get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${safeTitle}` : '');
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
                fetchedMetadataUpdates[key] = {
                  ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
                  ...(safeTitle ? { title: safeTitle } : {}),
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
                if (cached.sourceUrl || safeTitle || safeFailedDownloadUrl) {
                  fetchedMetadataUpdates[key] = {
                    ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
                    ...(safeTitle ? { title: safeTitle } : {}),
                    ...(safeFailedDownloadUrl ? { downloadUrl: safeFailedDownloadUrl } : {}),
                  };
                }
              }
            }
          }
        }

        if (storeMutated && myGen === fetchGeneration) {
          await metaStore.save();
        }

        filteredCompleted.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        filteredFailed.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      }

      // Check completed downloads on disk only on transition to complete or after 30s TTL
      if (isTauriEnv) {
        const newlyCompletedGids = new Set(newCompleted.map(c => c.gid));
        const liveMuxes = get().pendingMuxes || [];
        for (const dl of filteredCompleted) {
          if (myGen !== fetchGeneration) {
            return;
          }
          const isPendingMux = liveMuxes.some(m => m.videoGid === dl.gid);
          if (!isPendingMux && !dl.fileCorrupt) {
            const p = dl.files && dl.files[0] ? dl.files[0].path : null;
            if (p) {
              const cachedExists = newlyCompletedGids.has(dl.gid) ? null : getCachedFileExists(p, nowMs);
              if (cachedExists !== null) {
                dl.fileMissing = !cachedExists;
                continue;
              }
              try {
                const exists = await invoke<boolean>('check_downloaded_file_exists', { path: p });
                recordFileExists(p, exists, nowMs);
                dl.fileMissing = !exists;
              } catch (err) {
                console.warn(`Failed to verify completed file existence for ${p}:`, err);
              }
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

      if (myGen !== fetchGeneration) {
        return;
      }

      set((state) => {
        const mergedMetadata: Record<string, DownloadMetadata> = { ...state.downloadMetadata };
        for (const [gidKey, entry] of Object.entries(fetchedMetadataUpdates)) {
          const existing = mergedMetadata[gidKey];
          if (!existing) {
            mergedMetadata[gidKey] = entry;
          } else {
            mergedMetadata[gidKey] = {
              ...existing,
              ...(entry.sourceUrl && !existing.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
              ...(entry.title && !existing.title ? { title: entry.title } : {}),
              ...(entry.downloadUrl && !existing.downloadUrl ? { downloadUrl: entry.downloadUrl } : {}),
            };
          }
        }

        return {
          active: uniqueActive,
          completed: uniqueCompleted,
          failed: uniqueFailed,
          globalSpeed: stats.downloadSpeed,
          downloadMetadata: mergedMetadata,
          engineStatus: 'connected',
          engineError: null,
        };
      });
    } catch (error) {
      const err = error as Error;
      const priorError = get().engineError;
      const nextMessage = err?.message || 'Failed to connect to aria2 engine';
      const keepPriorError = Boolean(
        priorError &&
        STARTUP_ENGINE_ERROR_RE.test(priorError) &&
        !STARTUP_ENGINE_ERROR_RE.test(nextMessage)
      );
      const errorMessage = keepPriorError ? priorError! : nextMessage;

      set({
        engineStatus: 'error',
        engineError: errorMessage,
      });

      console.error('Failed to fetch aria2 status:', errorMessage, error);
    }
  };

  return {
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
      if (get().stagedDownload) {
        stagedQueue.push(download);
        return;
      }

      set({ stagedDownload: download });

      try {
        if (isTauri()) {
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
        if (isTauri()) {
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
      const nextQueued = stagedQueue.shift() ?? null;
      set({ stagedDownload: nextQueued });
      if (nextQueued) {
        return;
      }
      try {
        if (isTauri()) {
          const appWindow = getCurrentWindow();
          await appWindow.setAlwaysOnTop(false);
        }
      } catch (e) {
        console.warn('Failed to reset always on top', e);
      }
    },

    fetchDownloads: async () => {
      if (fetchDownloadsInFlight) {
        rerunFetchDownloadsRequested = true;
        return fetchDownloadsInFlight;
      }

      const runLoop = async () => {
        do {
          rerunFetchDownloadsRequested = false;
          const myGen = ++fetchGeneration;
          await executeFetchDownloads(myGen);
        } while (rerunFetchDownloadsRequested);
      };

      fetchDownloadsInFlight = runLoop().finally(() => {
        fetchDownloadsInFlight = null;
      });

      return fetchDownloadsInFlight;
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
      if (!isSafeHttpUrl(url)) {
        throw new Error('Invalid download URL: only HTTP/HTTPS URLs are supported.');
      }
      if (audioUrl && !isSafeHttpUrl(audioUrl)) {
        throw new Error('Invalid audio URL: only HTTP/HTTPS URLs are supported.');
      }
      if (audioTracks) {
        for (const track of audioTracks) {
          if (!isSafeHttpUrl(track.url)) {
            throw new Error('Invalid audio track URL: only HTTP/HTTPS URLs are supported.');
          }
        }
      }

      const cleanUrl = url.trim();
      const safeSourceUrl = sourceUrl && isSafeHttpUrl(sourceUrl) ? sourceUrl.trim() : undefined;

      if (cleanUrl.includes('.m3u8') || cleanUrl.includes('/hls_playlist/')) {
        console.warn('Attempted to download HLS manifest directly with aria2:', redactUrlForLog(cleanUrl));
      }

      let resolvedFileSize = fileSize;
      const { split, maxConnectionPerServer, minSplitSize } = calculateOptimalSplit({
        fileSize: resolvedFileSize,
        url: cleanUrl,
        sourceUrl: safeSourceUrl,
        userSetting: get().splitConnections,
        dynamicEnabled: get().dynamicConnections
      });

      const isMediaStream = Boolean(
        isGooglevideoUrl(cleanUrl) ||
        (safeSourceUrl && isYouTubePageUrl(safeSourceUrl)) ||
        isYouTubePageUrl(cleanUrl)
      );

      const effectiveHeaders = sanitizeHeaderLines(headers);
      const hasUserAgent = effectiveHeaders.some(h => h.toLowerCase().startsWith('user-agent:'));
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
            ? [{ url: audioUrl.trim(), ext: 'm4a', isDefault: true }]
            : [];

      const localReservationKeys: string[] = [];
      try {
        if (normalizedAudioInputs.length > 0 && sanitizedFilename) { // agyis: no-mutant
          const lastDotIndex = sanitizedFilename.lastIndexOf('.');
          const hasExt = lastDotIndex !== -1;
          const base = hasExt ? sanitizedFilename.substring(0, lastDotIndex) : sanitizedFilename;
          const ext = hasExt ? sanitizedFilename.substring(lastDotIndex + 1) : 'mp4'; // agyis: no-mutant

          let videoFilename = `${base}.video.${ext}`;
          let finalFilename = sanitizedFilename;

          const isTauriEnv = isTauri();
          if (isTauriEnv) {
            const vRes = await resolveUniqueFilename(videoFilename, targetDir, true);
            videoFilename = vRes.uniqueName;
            if (vRes.reservationKey) localReservationKeys.push(vRes.reservationKey);

            const fRes = await resolveUniqueFilename(sanitizedFilename, targetDir, true);
            finalFilename = fRes.uniqueName;
            if (fRes.reservationKey) localReservationKeys.push(fRes.reservationKey);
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
              const aRes = await resolveUniqueFilename(trackFilename, targetDir, true);
              trackFilename = aRes.uniqueName;
              if (aRes.reservationKey) localReservationKeys.push(aRes.reservationKey);
            }
            audioFilenames.push(trackFilename);
          }

          const proxiedVideoUrl = await resolveAria2DownloadUrl(cleanUrl, effectiveHeaders);
          const proxiedAudioUrls = await Promise.all(
            normalizedAudioInputs.map((track) => resolveAria2DownloadUrl(track.url.trim(), effectiveHeaders))
          );

          const videoGid = await aria2Client.addUri([proxiedVideoUrl], { ...options, out: videoFilename });
          const audioGids: string[] = [];
          try {
            for (let idx = 0; idx < proxiedAudioUrls.length; idx++) {
              const aGid = await aria2Client.addUri([proxiedAudioUrls[idx]], { ...options, out: audioFilenames[idx] });
              audioGids.push(aGid);
            }
          } catch (trackErr) {
            for (const rollbackGid of [videoGid, ...audioGids]) {
              try {
                await aria2Client.remove(rollbackGid);
              } catch (removeErr) {
                if (!isBenignAria2TransitionError(removeErr)) {
                  console.warn(`Failed to roll back aria2 task ${rollbackGid}:`, removeErr);
                }
              }
              try {
                await aria2Client.removeDownloadResult(rollbackGid);
              } catch (resultErr) {
                if (!isBenignAria2TransitionError(resultErr)) {
                  console.warn(`Failed to roll back aria2 result ${rollbackGid}:`, resultErr);
                }
              }
            }
            throw trackErr;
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

          const metaUpdates: Record<string, DownloadMetadata> = {};
          const safeVideoDownloadUrl = cleanUrl && !LOOPBACK_RANGE_PROXY_RE.test(cleanUrl) ? cleanUrl : undefined;
          if (safeSourceUrl || sanitizedFilename) { // agyis: no-mutant
            metaUpdates[videoGid] = {
              sourceUrl: safeSourceUrl,
              title: sanitizedFilename,
              ...(safeVideoDownloadUrl ? { downloadUrl: safeVideoDownloadUrl } : {}),
            };
            for (let idx = 0; idx < audioGids.length; idx++) {
              const trackUrl = normalizedAudioInputs[idx].url.trim();
              const safeTrackUrl = trackUrl && !LOOPBACK_RANGE_PROXY_RE.test(trackUrl) ? trackUrl : undefined;
              metaUpdates[audioGids[idx]] = {
                sourceUrl: safeSourceUrl,
                title: sanitizedFilename,
                ...(safeTrackUrl ? { downloadUrl: safeTrackUrl } : {}),
              };
            }
          }

          bumpMutationGeneration();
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

          if (safeSourceUrl || sanitizedFilename) {
            try {
              const metaStore = await getMetaStore();
              const now = Date.now();
              const persistedHeaders = stripSensitiveHeaders(effectiveHeaders);
              if (effectiveHeaders.length > 0) {
                setActiveHeaders(videoGid, effectiveHeaders);
                for (const aGid of audioGids) {
                  setActiveHeaders(aGid, effectiveHeaders);
                }
              }
              await metaStore.set(videoGid, {
                sourceUrl: safeSourceUrl,
                downloadUrl: cleanUrl,
                headers: persistedHeaders,
                title: sanitizedFilename,
                ...(targetDir ? { dir: targetDir } : {}),
                companionAudioGid: primaryAudioGid,
                companionAudioTracks: audioTracksMeta,
                companionGid: primaryAudioGid,
                muxFinalFilename: finalFilename,
                totalLength: '0',
                completedLength: '0',
                addedAt: now
              });
              for (let idx = 0; idx < audioGids.length; idx++) {
                const trackMeta = audioTracksMeta[idx];
                await metaStore.set(audioGids[idx], {
                  sourceUrl: safeSourceUrl,
                  downloadUrl: normalizedAudioInputs[idx].url.trim(),
                  headers: persistedHeaders,
                  title: sanitizedFilename,
                  ...(targetDir ? { dir: targetDir } : {}),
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
                });
              }
              await metaStore.save();
            } catch (e) {
              console.warn('Failed to save download meta to store', e);
            }
          }
        } else {
          let finalFilename = sanitizedFilename;

          if (!finalFilename && isTauri()) {
            if (isPublicHttpUrl(cleanUrl)) {
              const headController = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
              const headTimeout = setTimeout(() => headController?.abort(), HEAD_REQUEST_TIMEOUT_MS);
              try {
                const res = await fetchPublicUrl({
                  url: cleanUrl,
                  method: 'HEAD',
                  signal: headController?.signal,
                });
                if (res.ok) {
                  const cl = res.headers['content-length'];
                  if (cl && !resolvedFileSize) {
                    const parsed = parseSafeInt(cl);
                    if (parsed > 0) {
                      resolvedFileSize = parsed;
                      const recomputed = calculateOptimalSplit({
                        fileSize: resolvedFileSize,
                        url: cleanUrl,
                        sourceUrl: safeSourceUrl,
                        userSetting: get().splitConnections,
                        dynamicEnabled: get().dynamicConnections
                      });
                      options['split'] = String(recomputed.split);
                      options['max-connection-per-server'] = String(recomputed.maxConnectionPerServer);
                      options['min-split-size'] = recomputed.minSplitSize;
                    }
                  }
                  const dispHeader = res.headers['content-disposition'];
                  if (dispHeader) {
                    const parsed = parseContentDispositionFilename(dispHeader);
                    if (parsed) {
                      finalFilename = parsed;
                    }
                  }
                  if (!finalFilename) {
                    const pathname = new URL(res.finalUrl || cleanUrl).pathname;
                    const extracted = pathname.split('/').pop();
                    finalFilename = extracted ? decodeFilename(extracted) : undefined;
                  }
                } else {
                  const fallback = new URL(cleanUrl).pathname.split('/').pop();
                  finalFilename = fallback ? decodeFilename(fallback) : undefined;
                }
              } catch (e) {
                console.warn('Failed to fetch HEAD for filename', e);
                try {
                  const fallback = new URL(cleanUrl).pathname.split('/').pop();
                  finalFilename = fallback ? decodeFilename(fallback) : undefined;
                } catch (err) {
                  console.warn('Failed to parse fallback URL for filename', err);
                }
              } finally {
                clearTimeout(headTimeout);
              }
            } else {
              try {
                const fallback = new URL(cleanUrl).pathname.split('/').pop();
                finalFilename = fallback ? decodeFilename(fallback) : undefined;
              } catch (err) {
                console.warn('Failed to parse non-public URL for filename', err);
              }
            }
          }

          if (finalFilename) {
            if (isTauri()) {
              const sRes = await resolveUniqueFilename(finalFilename, targetDir, true);
              finalFilename = sRes.uniqueName;
              if (sRes.reservationKey) localReservationKeys.push(sRes.reservationKey);
            }
            options['out'] = finalFilename;
          }
          const proxiedUrl = await resolveAria2DownloadUrl(cleanUrl, effectiveHeaders);
          const gid = await aria2Client.addUri([proxiedUrl], options);

          if (effectiveHeaders.length > 0) {
            setActiveHeaders(gid, effectiveHeaders);
          }

          const safeSingleDownloadUrl = cleanUrl && !LOOPBACK_RANGE_PROXY_RE.test(cleanUrl) ? cleanUrl : undefined;
          if (safeSourceUrl || finalFilename || isGooglevideoUrl(cleanUrl) || targetDir) {
            bumpMutationGeneration();
            set(state => ({
              downloadMetadata: {
                ...state.downloadMetadata,
                [gid]: {
                  sourceUrl: safeSourceUrl,
                  title: finalFilename,
                  ...(safeSingleDownloadUrl ? { downloadUrl: safeSingleDownloadUrl } : {}),
                }
              }
            }));
            try {
              const metaStore = await getMetaStore();
              await metaStore.set(gid, {
                sourceUrl: safeSourceUrl,
                downloadUrl: cleanUrl,
                headers: stripSensitiveHeaders(effectiveHeaders),
                title: sanitizedFilename || finalFilename,
                ...(targetDir ? { dir: targetDir } : {}),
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
      } finally {
        for (const key of localReservationKeys) {
          reservedFilenames.delete(key);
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
      await rebindStaleProxyUri(gid, getMetaStore, knownDownloads.find(d => d.gid === gid));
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
            await rebindStaleProxyUri(aGid, getMetaStore, knownDownloads.find(d => d.gid === aGid));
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
      bumpMutationGeneration();
      pruneReboundProxyGid(gid);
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
      for (const aGid of companionAudioGids) {
        pruneReboundProxyGid(aGid);
      }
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
          const safeFinal = decodeFilename(mux.finalFilename);
          const normBaseDir = taskDir.replace(/\\/g, '/').replace(/\/+$/, '');
          const lastDot = safeFinal.lastIndexOf('.');
          const baseName = lastDot !== -1 ? safeFinal.substring(0, lastDot) : safeFinal;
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
            pendingMuxes: s.pendingMuxes.filter(m => !isSamePendingMux(m, mux)),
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
      bumpMutationGeneration();
      pruneReboundProxyGid(gid);
      const state = get();
      const pendingMuxes = state.pendingMuxes || [];
      const mux = pendingMuxes.find(m => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
      const companionGids = mux
        ? [mux.videoGid, ...getMuxAudioGids(mux)].filter((id, idx, arr) => id !== gid && arr.indexOf(id) === idx)
        : [];
      for (const cGid of companionGids) {
        pruneReboundProxyGid(cGid);
      }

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
          try {
            await aria2Client.remove(taskGid);
          } catch (e) {
            if (!isBenignAria2TransitionError(e)) {
              console.warn(`Failed to remove aria2 task ${taskGid}:`, e);
            }
          }
        }
        try {
          await aria2Client.removeDownloadResult(taskGid);
        } catch (e) {
          if (!isBenignAria2TransitionError(e)) {
            console.warn(`Failed to remove aria2 download result ${taskGid}:`, e);
          }
        }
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
          const safeFinal = decodeFilename(mux.finalFilename);
          const baseDir = taskDir || '';
          const lastDot = safeFinal.lastIndexOf('.');
          const baseName = lastDot !== -1 ? safeFinal.substring(0, lastDot) : safeFinal;
          const ext = lastDot !== -1 ? safeFinal.substring(lastDot + 1) : 'mp4';

          if (baseDir) {
            const normBaseDir = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
            pathsToDelete.add(`${normBaseDir}/${safeFinal}`);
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

        // Narrow sibling deletion: only derive complementary .video.*/.audio.* streams when mux/companion metadata confirms a muxed download
        const isConfirmedMux = Boolean(
          mux ||
          cachedMeta?.muxFinalFilename ||
          cachedMeta?.companionAudioGid ||
          cachedMeta?.companionAudioTracks?.length ||
          cachedMeta?.companionVideoGid ||
          cachedMeta?.companionGid ||
          cachedMeta?.isCompanionAudio ||
          companionCachedMetas.some(Boolean)
        );
        if (isConfirmedMux) {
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
        if (isTauri()) {
          for (const filePath of Array.from(pathsToDelete)) {
            invalidateFileExists(filePath);
            try {
              await invoke('delete_downloaded_file', { path: filePath, customDir: taskDir });
            } catch (e) {
              console.error('Failed to delete local file:', filePath, e);
            }
            try {
              await invoke('delete_downloaded_file', { path: `${filePath}.aria2`, customDir: taskDir });
            } catch (e) {
              console.warn('Failed to delete .aria2 control file:', `${filePath}.aria2`, e);
            }
          }
        }
      }

      deleteActiveHeaders(gid);
      for (const cGid of companionGids) {
        deleteActiveHeaders(cGid);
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
          pendingMuxes: s.pendingMuxes.filter(m => !isSamePendingMux(m, mux)),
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
        await rebindStaleProxyUri(dl.gid, getMetaStore, dl);
      }
      for (const mux of pendingMuxes) {
        for (const aGid of getMuxAudioGids(mux)) {
          await rebindStaleProxyUri(aGid, getMetaStore, activeDownloads.find(d => d.gid === aGid));
        }
      }
      await aria2Client.unpauseAll();
      await get().fetchDownloads();
    },

    clearCompletedDownloads: async () => {
      bumpMutationGeneration();
      const completedList = get().completed || [];
      const pendingMuxes = get().pendingMuxes || [];
      const pendingMuxGids = new Set(pendingMuxes.flatMap(m => [m.videoGid, ...getMuxAudioGids(m)]));

      // Identify completed downloads that are not currently part of an active mux merge.
      // Remove ONLY completed GIDs via removeDownloadResult so failed/removed diagnostics stay intact.
      const completedGidsToRemove = new Set<string>();
      for (const d of completedList) {
        if (d.status === 'complete' && !pendingMuxGids.has(d.gid)) {
          completedGidsToRemove.add(d.gid);
        }
      }

      for (const gid of completedGidsToRemove) {
        try {
          await aria2Client.removeDownloadResult(gid);
        } catch (err) {
          if (!isBenignAria2TransitionError(err)) {
            console.warn(`Failed to remove completed aria2 result ${gid}:`, err);
          }
        }
      }

      const gidsToDelete = new Set<string>(completedGidsToRemove);

      try {
        const metaStore = await getMetaStore();

        if (typeof metaStore.keys === 'function') {
          const allKeys = await metaStore.keys();
          const protectedGids = new Set([
            ...(get().active || []).map(d => d.gid),
            ...(get().failed || []).map(d => d.gid),
            ...pendingMuxGids,
          ]);
          for (const key of allKeys) {
            if (!protectedGids.has(key)) {
              const cached = await metaStore.get<CachedMeta>(key);
              if (cached?.status === 'error' || cached?.status === 'removed') {
                continue;
              }
              gidsToDelete.add(key);
            }
          }
        }

        // Explicitly protect any GIDs associated with in-flight pending muxes and failed items
        for (const gid of pendingMuxGids) {
          gidsToDelete.delete(gid);
        }
        for (const f of get().failed || []) {
          gidsToDelete.delete(f.gid);
        }

        if (gidsToDelete.size > 0) {
          for (const gid of gidsToDelete) {
            pruneReboundProxyGid(gid);
            deleteActiveHeaders(gid);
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

      const rawSourceUrl = meta?.sourceUrl || cached?.sourceUrl || nonProxyDlUri || nonProxyCachedUri;
      const sourceUrl = rawSourceUrl && isSafeHttpUrl(rawSourceUrl) ? rawSourceUrl.trim() : undefined;
      const rawPath = dl.files?.[0]?.path || cached?.path || '';
      const lastSlash = Math.max(rawPath.lastIndexOf('/'), rawPath.lastIndexOf('\\'));
      const rawFileName = meta?.title || cached?.title || (lastSlash !== -1 ? rawPath.substring(lastSlash + 1) : rawPath);
      const fileName = rawFileName ? decodeFilename(rawFileName) : undefined;
      const dir = dl.dir || cached?.dir || state.defaultDownloadDir || undefined;
      const sanitizedHeaders = sanitizeHeaderLines(getActiveHeaders(gid) ?? cached?.headers ?? []);

      if (!sourceUrl && !cachedDownloadUrl && !nonProxyDlUri && !nonProxyCachedUri) {
        console.warn('Cannot redownload: source URL not found for gid', gid);
        return;
      }

      // If it is a YouTube / stream URL, stage it and defer deletion until user confirms
      if (sourceUrl && isYouTubePageUrl(sourceUrl)) {
        try {
          const { ytdlpClient } = await import('@/lib/ytdlpClient');
          const info = await ytdlpClient.extractVideoInfo(sourceUrl);
          if (info.formats && info.formats.length > 0) {
            await state.stageDownload({
              url: sourceUrl,
              sourceUrl,
              headers: sanitizedHeaders,
              filename: fileName || decodeFilename(info.title),
              mediaFormats: info.formats,
              replaceGid: gid,
            });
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
      if (!urlToDownload || !isSafeHttpUrl(urlToDownload)) {
        console.warn('Cannot redownload: valid HTTP/HTTPS URL not found for gid', gid);
        return;
      }

      const rawFileSize = cached?.totalLength ? parseInt(cached.totalLength, 10) : (dl.totalLength ? parseInt(dl.totalLength, 10) : undefined);
      const isCorruptedLength = rawFileSize !== undefined && rawFileSize > 0 && rawFileSize < 4096;
      const expectedFileSize = (!isCorruptedLength && rawFileSize && rawFileSize > 0) ? rawFileSize : undefined;

      await state.addDownload(urlToDownload, sanitizedHeaders, dir, fileName, undefined, undefined, sourceUrl, expectedFileSize);
      await state.deleteDownload(gid, false);
    },

    setSpeedLimit: async (bytesPerSecond: string) => {
      await aria2Client.changeGlobalOption({ 'max-overall-download-limit': bytesPerSecond });
    },

    getUniqueFilename: async (name: string, dir?: string): Promise<string> => {
      const { uniqueName } = await resolveUniqueFilename(name, dir, false);
      return uniqueName;
    }
  };
};

