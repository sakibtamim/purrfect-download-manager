import { invoke } from '@tauri-apps/api/core';
import type { Store } from '@tauri-apps/plugin-store';
import type { Aria2Download } from '@/lib/aria2Client';
import { decodeFilename } from '@/lib/utils';
import type { DownloadMetadata } from '../../types';
import { type CachedMeta, getMuxAudioGids, getMuxSubtitleGids } from '../muxRunner';
import { LOOPBACK_RANGE_PROXY_RE } from '../rangeProxyHelpers';
import { getCachedFileExists, parseSafeInt, recordFileExists } from '../downloadMetaCache';
import {
  BINARY_MEDIA_EXTENSIONS,
  getCachedMetaKeys,
  getMetaKeysGeneration,
  isYtdlpGid,
  setCachedMetaKeys,
  type DownloadSliceContext,
} from './runtimeState';

export async function rehydrateMissingDownloads(params: {
  ctx: DownloadSliceContext;
  myGen: number;
  isTauriEnv: boolean;
  nowMs: number;
  metaStore: Store;
  allDownloads: Aria2Download[];
  audioGidSet: Set<string>;
  filteredActive: Aria2Download[];
  filteredCompleted: Aria2Download[];
  filteredFailed: Aria2Download[];
  fetchedMetadataUpdates: Record<string, DownloadMetadata>;
  getCachedMeta: (gid: string) => Promise<CachedMeta | null>;
  setCachedMeta: (gid: string, value: CachedMeta) => Promise<void>;
}): Promise<boolean> {
  const {
    ctx,
    myGen,
    isTauriEnv,
    nowMs,
    metaStore,
    allDownloads,
    audioGidSet,
    filteredActive,
    filteredCompleted,
    filteredFailed,
    fetchedMetadataUpdates,
    getCachedMeta,
    setCachedMeta,
  } = params;
  const { get, getFetchGeneration } = ctx;

  if (typeof metaStore.keys !== 'function') {
    return true;
  }

  let allStoreKeys = getCachedMetaKeys();
  if (allStoreKeys === null) {
    const keysGenAtRead = getMetaKeysGeneration();
    allStoreKeys = await metaStore.keys();
    if (myGen !== getFetchGeneration()) {
      return false;
    }
    if (getMetaKeysGeneration() === keysGenAtRead) {
      setCachedMetaKeys(allStoreKeys);
    }
  }
  const liveGids = new Set(allDownloads.map((d) => d.gid));
  const livePendingMuxes = get().pendingMuxes || [];
  const pendingMuxGids = new Set(
    livePendingMuxes.flatMap((m) => [m.videoGid, ...getMuxAudioGids(m), ...getMuxSubtitleGids(m)])
  );
  let storeMutated = false;

  for (const key of allStoreKeys) {
    if (myGen !== getFetchGeneration()) {
      return false;
    }
    if (!liveGids.has(key) && !audioGidSet.has(key) && !pendingMuxGids.has(key)) {
      const cached = await getCachedMeta(key);
      if (cached && !cached.isCompanionSubtitle) {
        const safeTitle = cached.title ? decodeFilename(cached.title) : undefined;
        const isComplete =
          cached.status === 'complete' ||
          (!cached.status &&
            Boolean(cached.totalLength) &&
            cached.totalLength !== '0' &&
            cached.totalLength === cached.completedLength);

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
              resolvedFilePath =
                cached.path ||
                (safeTitle
                  ? `${(get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${safeTitle}`
                  : '');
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
            resolvedFilePath =
              cached.path ||
              (safeTitle
                ? `${(get().defaultDownloadDir || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${safeTitle}`
                : '');
          }

          const rehydratedDl: Aria2Download = {
            gid: key,
            status: 'complete',
            fileMissing: isFileMissing,
            fileCorrupt: isCorrupted,
            totalLength: cached.totalLength,
            completedLength: cached.completedLength,
            downloadSpeed: '0',
            dir:
              resolvedDir ||
              (resolvedFilePath
                ? resolvedFilePath.substring(
                    0,
                    Math.max(resolvedFilePath.lastIndexOf('/'), resolvedFilePath.lastIndexOf('\\'))
                  )
                : get().defaultDownloadDir || ''),
            files:
              cached.files && cached.files.length > 0
                ? cached.files.map((f) => (resolvedFilePath ? { ...f, path: resolvedFilePath } : f))
                : [
                    {
                      path: resolvedFilePath || '',
                      length: cached.totalLength,
                      completedLength: cached.completedLength,
                      uris:
                        cached.downloadUrl || cached.sourceUrl
                          ? [{ status: 'used', uri: (cached.downloadUrl || cached.sourceUrl)! }]
                          : [],
                    },
                  ],
            addedAt: cached.addedAt || Date.now(),
          };

          if (!filteredCompleted.some((d) => d.gid === key)) {
            filteredCompleted.push(rehydratedDl);
          }

          const safeCompletedDownloadUrl =
            cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
              ? cached.downloadUrl
              : undefined;
          fetchedMetadataUpdates[key] = {
            ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
            ...(safeTitle ? { title: safeTitle } : {}),
            ...(safeCompletedDownloadUrl ? { downloadUrl: safeCompletedDownloadUrl } : {}),
            ...(cached.maxDownloadLimit !== undefined ? { maxDownloadLimit: cached.maxDownloadLimit } : {}),
          };
        } else if (cached.status === 'removed' || cached.status === 'error') {
          // Decision 2 - Option A: Retain cancelled & failed downloads in the Failed tab across restarts
          const rehydratedFailed: Aria2Download = {
            gid: key,
            status: cached.status as 'error' | 'removed',
            totalLength: cached.totalLength || '0',
            completedLength: cached.completedLength || '0',
            downloadSpeed: '0',
            dir: cached.dir || get().defaultDownloadDir || '',
            files:
              cached.files && cached.files.length > 0
                ? cached.files
                : [
                    {
                      path: cached.path || '',
                      length: cached.totalLength || '0',
                      completedLength: cached.completedLength || '0',
                      uris: cached.sourceUrl ? [{ status: 'used', uri: cached.sourceUrl }] : [],
                    },
                  ],
            addedAt: cached.addedAt || Date.now(),
            errorMessage: cached.status === 'removed' ? 'Download was cancelled' : 'Download failed',
          };

          if (!filteredFailed.some((d) => d.gid === key)) {
            filteredFailed.push(rehydratedFailed);
          }

          const safeFailedDownloadUrl =
            cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
              ? cached.downloadUrl
              : undefined;
          if (cached.sourceUrl || safeTitle || safeFailedDownloadUrl || cached.maxDownloadLimit !== undefined) {
            fetchedMetadataUpdates[key] = {
              ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
              ...(safeTitle ? { title: safeTitle } : {}),
              ...(safeFailedDownloadUrl ? { downloadUrl: safeFailedDownloadUrl } : {}),
              ...(cached.maxDownloadLimit !== undefined ? { maxDownloadLimit: cached.maxDownloadLimit } : {}),
            };
          }
        } else if (
          (isYtdlpGid(key) || cached.engine === 'ytdlp') &&
          (cached.status === 'active' || cached.status === 'waiting' || cached.status === 'paused')
        ) {
          // On startup/crash recovery, never leave a native sidecar entry spinning 'active'.
          if (cached.status === 'active' || cached.status === 'waiting') {
            await setCachedMeta(key, { ...cached, status: 'paused', downloadSpeed: '0' });
            storeMutated = true;
          }
          const rehydratedPaused: Aria2Download = {
            gid: key,
            status: 'paused',
            totalLength: cached.totalLength || '0',
            completedLength: cached.completedLength || '0',
            downloadSpeed: '0',
            dir: cached.outputDir || cached.dir || get().defaultDownloadDir || '',
            files:
              cached.files && cached.files.length > 0
                ? cached.files
                : [
                    {
                      path: cached.path || '',
                      length: cached.totalLength || '0',
                      completedLength: cached.completedLength || '0',
                      uris:
                        cached.downloadUrl || cached.sourceUrl
                          ? [{ status: 'used', uri: (cached.downloadUrl || cached.sourceUrl)! }]
                          : [],
                    },
                  ],
            addedAt: cached.addedAt || Date.now(),
          };
          if (!filteredActive.some((d) => d.gid === key)) {
            filteredActive.push(rehydratedPaused);
          }
          const safePausedDownloadUrl =
            cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
              ? cached.downloadUrl
              : undefined;
          fetchedMetadataUpdates[key] = {
            ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
            ...(safeTitle ? { title: safeTitle } : {}),
            ...(safePausedDownloadUrl ? { downloadUrl: safePausedDownloadUrl } : {}),
            ...(cached.maxDownloadLimit !== undefined ? { maxDownloadLimit: cached.maxDownloadLimit } : {}),
          };
        }
      }
    }
  }

  if (storeMutated && myGen === getFetchGeneration()) {
    await metaStore.save();
  }

  filteredCompleted.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  filteredFailed.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  return true;
}

function isNonLoopbackHttpUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  return !LOOPBACK_RANGE_PROXY_RE.test(trimmed);
}

export function resolveQuarantineUrls(
  dl: Aria2Download,
  meta: Pick<DownloadMetadata, 'downloadUrl' | 'sourceUrl'> | null | undefined
): { sourceUrl: string | null; referrerUrl: string | null } {
  const candidates = [meta?.downloadUrl, dl.files?.[0]?.uris?.[0]?.uri, meta?.sourceUrl];
  const sourceUrl = candidates.find(isNonLoopbackHttpUrl)?.trim() ?? null;
  const rawReferrer = isNonLoopbackHttpUrl(meta?.sourceUrl) ? meta.sourceUrl.trim() : null;
  const referrerUrl = rawReferrer && rawReferrer !== sourceUrl ? rawReferrer : null;
  return { sourceUrl, referrerUrl };
}

export async function applyDownloadQuarantineBestEffort(
  dl: Aria2Download,
  filePath: string | undefined,
  meta: Pick<DownloadMetadata, 'downloadUrl' | 'sourceUrl'> | null | undefined
): Promise<void> {
  if (!filePath) return;
  const { sourceUrl, referrerUrl } = resolveQuarantineUrls(dl, meta);
  if (!sourceUrl) return;
  try {
    await invoke('mark_download_quarantine', {
      path: filePath,
      sourceUrl,
      referrerUrl,
    });
  } catch (qErr) {
    console.warn(`Failed to apply quarantine metadata for ${filePath}:`, qErr);
  }
}

export async function verifyCompletedFilesOnDisk(params: {
  ctx: DownloadSliceContext;
  myGen: number;
  nowMs: number;
  newCompleted: Aria2Download[];
  filteredCompleted: Aria2Download[];
}): Promise<boolean> {
  const { ctx, myGen, nowMs, newCompleted, filteredCompleted } = params;
  const { get, getFetchGeneration } = ctx;

  // Check completed downloads on disk only on transition to complete or after 30s TTL
  const newlyCompletedGids = new Set(newCompleted.map((c) => c.gid));
  const liveMuxes = get().pendingMuxes || [];
  for (const dl of filteredCompleted) {
    if (myGen !== getFetchGeneration()) {
      return false;
    }
    const isPendingMux = liveMuxes.some((m) => m.videoGid === dl.gid);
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
  return true;
}

export function deduplicateDownloadLists(params: {
  ctx: DownloadSliceContext;
  filteredActive: Aria2Download[];
  filteredCompleted: Aria2Download[];
  filteredFailed: Aria2Download[];
}): {
  uniqueActive: Aria2Download[];
  uniqueCompleted: Aria2Download[];
  uniqueFailed: Aria2Download[];
} {
  const { ctx, filteredActive, filteredCompleted, filteredFailed } = params;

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

  const liveMuxesAtCommit = ctx.get().pendingMuxes || [];
  for (const lm of liveMuxesAtCommit) {
    if (lm.status === 'muxing') {
      const idxInCompleted = uniqueCompleted.findIndex((d) => d.gid === lm.videoGid);
      if (idxInCompleted !== -1) {
        const [moved] = uniqueCompleted.splice(idxInCompleted, 1);
        moved.status = 'muxing';
        moved.muxProgress = lm.progress ?? 0;
        if (!uniqueActive.some((a) => a.gid === moved.gid)) {
          uniqueActive.push(moved);
        }
      } else {
        const existingActive = uniqueActive.find((a) => a.gid === lm.videoGid);
        if (existingActive) {
          existingActive.status = 'muxing';
          existingActive.muxProgress = lm.progress ?? 0;
        }
      }
    }
  }

  return { uniqueActive, uniqueCompleted, uniqueFailed };
}
