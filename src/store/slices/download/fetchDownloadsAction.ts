import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { aria2Client, type Aria2Download } from '@/lib/aria2Client';
import { isTauri } from '@/lib/platform';
import { decodeFilename } from '@/lib/utils';
import { getDownloadFileName, getDownloadFilePath, openDownloadFile, revealDownloadInFolder } from '@/lib/downloadUiHelpers';
import { runCompletionActionsOnce } from '@/components/progress/progressHelpers';
import type { DownloadMetadata } from '../../types';
import { evaluatePostQueueTransition } from '../uiSlice';
import { type CachedMeta, getMuxAudioGids, getMuxSubtitleGids } from '../muxRunner';
import { LOOPBACK_RANGE_PROXY_RE, rebindStaleProxyUri } from '../rangeProxyHelpers';
import { parseSafeInt } from '../downloadMetaCache';
import {
  BINARY_MEDIA_EXTENSIONS,
  STARTUP_ENGINE_ERROR_RE,
  activeYtdlpDownloads,
  cancelledCompanionAudioGids,
  getIsInitialFetch,
  getMetaStore,
  isBenignAria2TransitionError,
  setIsInitialFetch,
  type DownloadSliceContext,
} from './runtimeState';
import {
  applyMuxAggregationAndPromotion,
  discoverPendingMuxes,
  launchWaitingMuxes,
} from './muxLifecycle';
import {
  applyDownloadQuarantineBestEffort,
  deduplicateDownloadLists,
  rehydrateMissingDownloads,
  verifyCompletedFilesOnDisk,
} from './metaRehydration';

const FETCH_STATUS_KEYS = [
  'gid',
  'status',
  'totalLength',
  'completedLength',
  'downloadSpeed',
  'dir',
  'files',
  'errorMessage',
  'bitfield',
  'numPieces',
  'connections',
  'pieceLength',
];

async function executeFetchDownloads(ctx: DownloadSliceContext, myGen: number): Promise<void> {
  const { set, get, getFetchGeneration } = ctx;
  try {
    const snapshot = await aria2Client.fetchStatusSnapshot(FETCH_STATUS_KEYS);
    const cloneDl = (d: Aria2Download): Aria2Download => ({
      ...d,
      files: d.files ? d.files.map((f) => ({ ...f })) : [],
    });
    const active = snapshot.active.map(cloneDl);
    const waiting = snapshot.waiting.map(cloneDl);
    const stopped = snapshot.stopped.map(cloneDl);
    const stats = snapshot.stats;

    const wasInitialFetch = getIsInitialFetch();
    if (wasInitialFetch) {
      setIsInitialFetch(false);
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

    if (myGen !== getFetchGeneration()) {
      return;
    }

    const combinedActive = [...active, ...waiting];
    const completed = stopped.filter((d) => d.status === 'complete');
    const failed = stopped.filter((d) => d.status === 'error' || d.status === 'removed');

    // Merge in-memory native yt-dlp sidecar tasks with aria2 lists.
    for (const ytdlpDl of activeYtdlpDownloads.values()) {
      if (ytdlpDl.status === 'complete') {
        if (!completed.some((d) => d.gid === ytdlpDl.gid)) {
          completed.push({ ...ytdlpDl, files: ytdlpDl.files.map((f) => ({ ...f })) });
        }
      } else if (ytdlpDl.status === 'error' || ytdlpDl.status === 'removed') {
        if (!failed.some((d) => d.gid === ytdlpDl.gid)) {
          failed.push({ ...ytdlpDl, files: ytdlpDl.files.map((f) => ({ ...f })) });
        }
      } else {
        if (!combinedActive.some((d) => d.gid === ytdlpDl.gid)) {
          combinedActive.push({ ...ytdlpDl, files: ytdlpDl.files.map((f) => ({ ...f })) });
        }
      }
    }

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
      const entrySnapshot = { ...value };
      metaByGid.set(gid, entrySnapshot);
      if (myGen === getFetchGeneration()) {
        await metaStore.set(gid, entrySnapshot);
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

    if (myGen !== getFetchGeneration()) {
      return;
    }

    let hasChanges = false;
    const fetchedMetadataUpdates: Record<string, DownloadMetadata> = {};

    for (const dl of allDownloads) {
      if (myGen !== getFetchGeneration()) {
        return;
      }
      if (cancelledCompanionAudioGids.has(dl.gid)) {
        continue;
      }
      const total = parseSafeInt(dl.totalLength);
      const done = parseSafeInt(dl.completedLength);

      let cached = await getCachedMeta(dl.gid);

      if (!cached) {
        cached = {
          totalLength: dl.totalLength,
          completedLength: dl.completedLength,
          addedAt: Date.now(),
        };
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

      if ((dl.status === 'paused' || dl.status === 'waiting') && myGen === getFetchGeneration()) {
        await rebindStaleProxyUri(dl.gid, getMetaStore, dl, cached);
      }

      if (dl.status === 'complete') {
        const resolvedDir = dl.dir || cached.dir;
        const resolvedFiles = dl.files && dl.files.length > 0 ? dl.files : cached.files;
        const resolvedPath = cached.path || dl.files?.[0]?.path;
        const resolvedTitle = cached.title
          ? decodeFilename(cached.title)
          : dl.files?.[0]?.path
            ? decodeFilename(dl.files[0].path.split(/[/\\]/).pop() || '')
            : undefined;
        const uriFromDl = dl.files?.[0]?.uris?.find(
          (u) =>
            u.uri &&
            !u.uri.includes('undefined') &&
            u.uri !== 'Unknown URL' &&
            !LOOPBACK_RANGE_PROXY_RE.test(u.uri)
        )?.uri;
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
        dl.files = dl.files.map((f) => ({ ...f, path: targetPath }));
      }

      const safeDownloadUrl =
        cached.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
          ? cached.downloadUrl
          : undefined;
      if (cached.sourceUrl || cached.title || safeDownloadUrl || cached.maxDownloadLimit !== undefined) {
        fetchedMetadataUpdates[dl.gid] = {
          ...(cached.sourceUrl ? { sourceUrl: cached.sourceUrl } : {}),
          ...(cached.title ? { title: decodeFilename(cached.title) } : {}),
          ...(safeDownloadUrl ? { downloadUrl: safeDownloadUrl } : {}),
          ...(cached.maxDownloadLimit !== undefined ? { maxDownloadLimit: cached.maxDownloadLimit } : {}),
        };
      }

      if (
        total > 0 &&
        (cached.totalLength !== dl.totalLength ||
          (dl.status !== 'active' && cached.completedLength !== dl.completedLength))
      ) {
        cached = { ...cached, totalLength: dl.totalLength, completedLength: dl.completedLength };
        await setCachedMeta(dl.gid, cached);
        hasChanges = true;
      }
    }
    if (hasChanges && myGen === getFetchGeneration()) {
      await metaStore.save();
    }

    if (myGen !== getFetchGeneration()) {
      return;
    }

    const prevCompleted = get().completed || [];
    const prevFailed = get().failed || [];
    const prevMuxErrorGids = new Set(
      (get().pendingMuxes || []).filter((m) => m.status === 'error').map((m) => m.videoGid)
    );

    const newCompleted = completed.filter((c) => !prevCompleted.find((p) => p.gid === c.gid));
    const newFailed = failed.filter((f) => !prevFailed.find((p) => p.gid === f.gid));

    const sendOsNotification = async (title: string, body: string, skipGenCheck = false) => {
      if (!skipGenCheck && myGen !== getFetchGeneration()) return;
      try {
        let permissionGranted = await isPermissionGranted();
        if (!permissionGranted) {
          const permission = await requestPermission();
          permissionGranted = permission === 'granted';
        }
        if (permissionGranted && (skipGenCheck || myGen === getFetchGeneration())) {
          sendNotification({ title, body });
        }
      } catch (e) {
        console.warn('Notification failed', e);
      }
    };
    const notify = (title: string, body: string) => sendOsNotification(title, body, false);

    const { pendingMuxes, audioGidSet, videoMuxMap } = await discoverPendingMuxes({
      ctx,
      myGen,
      allDownloads,
      getCachedMeta,
    });

    if (newCompleted.length > 0 && !wasInitialFetch) {
      const nonMuxCompleted = newCompleted.filter(
        (c) =>
          !pendingMuxes.some(
            (m) =>
              m.videoGid === c.gid ||
              getMuxAudioGids(m).includes(c.gid) ||
              getMuxSubtitleGids(m).includes(c.gid)
          )
      );
      if (nonMuxCompleted.length > 0 && typeof metaStore.reload === 'function') {
        try {
          await metaStore.reload();
        } catch (reloadErr) {
          console.debug('metaStore.reload unavailable:', reloadErr);
        }
      }
      let bulkNotifyCount = 0;
      for (const dl of nonMuxCompleted) {
        // Re-read latest metadata directly from metaStore so completion options toggled
        // in the detached /progress?gid=... window are picked up immediately.
        let freshMeta: CachedMeta | null | undefined;
        try {
          freshMeta = await metaStore.get<CachedMeta>(dl.gid);
        } catch {
          freshMeta = undefined;
        }
        const effectiveMeta = freshMeta || (await getCachedMeta(dl.gid));
        const storeMeta = get().downloadMetadata[dl.gid];
        const targetFilePath = effectiveMeta?.path || getDownloadFilePath(dl);
        if (isTauri()) {
          await applyDownloadQuarantineBestEffort(dl, targetFilePath, {
            downloadUrl: effectiveMeta?.downloadUrl || storeMeta?.downloadUrl,
            sourceUrl: effectiveMeta?.sourceUrl || storeMeta?.sourceUrl,
          });
        }
        const opts = effectiveMeta?.completionOptions;
        if (opts) {
          await runCompletionActionsOnce(
            dl.gid,
            effectiveMeta?.title || getDownloadFileName(dl),
            targetFilePath,
            dl.dir || effectiveMeta?.dir,
            {
              ...opts,
              notifyOnComplete: opts.notifyOnComplete ?? true,
            },
            {
              notify,
              openFile: async (p) => {
                await openDownloadFile(p);
              },
              revealInFolder: async (p, d) => {
                await revealDownloadInFolder(p, d);
              },
            }
          );
        } else {
          bulkNotifyCount++;
        }
      }
      if (bulkNotifyCount > 0) {
        notify('Download Complete', `${bulkNotifyCount} file(s) finished downloading.`);
      }
    }
    if (newFailed.length > 0 && prevFailed.length > 0 && newFailed.some((f) => f.status === 'error')) {
      notify('Download Failed', 'A download has failed or encountered an error.');
    }

    if (pendingMuxes.length > 0 && myGen === getFetchGeneration()) {
      await launchWaitingMuxes({
        ctx,
        myGen,
        pendingMuxes,
        completed,
        failed,
        getCachedMeta,
        notify,
      });
    }

    // Filter out any companion audio download from UI lists
    const filteredActive = combinedActive.filter((dl) => !audioGidSet.has(dl.gid));
    const initialFilteredCompleted = completed.filter((dl) => !audioGidSet.has(dl.gid));
    const filteredFailed = failed.filter((dl) => !audioGidSet.has(dl.gid));

    const filteredCompleted = applyMuxAggregationAndPromotion({
      get,
      allDownloads,
      videoMuxMap,
      filteredActive,
      filteredCompleted: initialFilteredCompleted,
      filteredFailed,
    });

    const isTauriEnv = isTauri();
    const nowMs = Date.now();

    const rehydrated = await rehydrateMissingDownloads({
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
    });
    if (!rehydrated) {
      return;
    }

    if (isTauriEnv) {
      const verified = await verifyCompletedFilesOnDisk({
        ctx,
        myGen,
        nowMs,
        newCompleted,
        filteredCompleted,
      });
      if (!verified) {
        return;
      }
    }

    const { uniqueActive, uniqueCompleted, uniqueFailed } = deduplicateDownloadLists({
      ctx,
      filteredActive,
      filteredCompleted,
      filteredFailed,
    });

    if (myGen !== getFetchGeneration()) {
      return;
    }

    let postQueueNotify: { title: string; body: string } | undefined;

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
            ...(entry.maxDownloadLimit !== undefined && existing.maxDownloadLimit === undefined
              ? { maxDownloadLimit: entry.maxDownloadLimit }
              : {}),
          };
        }
      }

      const pendingMuxesState = state.pendingMuxes || [];
      const nonErrorPendingMuxCount = pendingMuxesState.filter((m) => m.status !== 'error').length;
      const sawNewError =
        newFailed.some((f) => f.status === 'error') ||
        pendingMuxesState.some((m) => m.status === 'error' && !prevMuxErrorGids.has(m.videoGid));
      const postQueueEval = evaluatePostQueueTransition({
        postQueueAction: state.postQueueAction,
        postQueueArmed: state.postQueueArmed,
        postQueueSawError: state.postQueueSawError,
        pendingPostQueueAction: state.pendingPostQueueAction,
        wasInitialFetch,
        activeCount: uniqueActive.length,
        nonErrorPendingMuxCount,
        sawNewError,
      });
      postQueueNotify = postQueueEval.triggerNotify;

      return {
        active: uniqueActive,
        completed: uniqueCompleted,
        failed: uniqueFailed,
        globalSpeed: stats.downloadSpeed,
        downloadMetadata: mergedMetadata,
        engineStatus: 'connected',
        engineError: null,
        ...postQueueEval.patch,
      };
    });

    if (postQueueNotify && isTauri()) {
      void sendOsNotification(postQueueNotify.title, postQueueNotify.body, true);
    }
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
}

export function createFetchDownloadsController() {
  let fetchDownloadsInFlight: Promise<void> | null = null;
  let rerunFetchDownloadsRequested = false;
  let fetchGeneration = 0;

  const bumpMutationGeneration = (): void => {
    fetchGeneration++;
    if (fetchDownloadsInFlight) {
      rerunFetchDownloadsRequested = true;
    }
  };

  const getFetchGeneration = (): number => fetchGeneration;

  const createFetchDownloads = (ctx: DownloadSliceContext) => async (): Promise<void> => {
    if (fetchDownloadsInFlight) {
      rerunFetchDownloadsRequested = true;
      return fetchDownloadsInFlight;
    }

    const runLoop = async () => {
      do {
        rerunFetchDownloadsRequested = false;
        const myGen = ++fetchGeneration;
        await executeFetchDownloads(ctx, myGen);
      } while (rerunFetchDownloadsRequested);
    };

    fetchDownloadsInFlight = runLoop().finally(() => {
      fetchDownloadsInFlight = null;
    });

    return fetchDownloadsInFlight;
  };

  return {
    bumpMutationGeneration,
    getFetchGeneration,
    createFetchDownloads,
  };
}
