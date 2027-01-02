import { invoke } from '@tauri-apps/api/core';
import { aria2Client, type Aria2Download } from '@/lib/aria2Client';
import { isTauri } from '@/lib/platform';
import { decodeFilename } from '@/lib/utils';
import type { MuxAudioTrackMeta, PendingMux } from '../../types';
import { isSamePendingMux } from '../muxSlice';
import {
  type CachedMeta,
  createMuxProgressThrottler,
  getMuxAudioTracks,
  getMuxAudioGids,
  getMuxSubtitleTracks,
  getMuxSubtitleGids,
  stripMuxMetaFields,
  deleteMuxArtifactPaths,
  runFfmpegMux,
} from '../muxRunner';
import { parseSafeInt, recordFileExists } from '../downloadMetaCache';
import {
  activeMuxLocks,
  cancelledCompanionAudioGids,
  getMetaStore,
  type DownloadSliceContext,
} from './runtimeState';

export type GetCachedMetaFn = (gid: string) => Promise<CachedMeta | null>;
export type NotifyFn = (title: string, body: string) => Promise<void>;

export async function discoverPendingMuxes(params: {
  ctx: DownloadSliceContext;
  myGen: number;
  allDownloads: Aria2Download[];
  getCachedMeta: GetCachedMetaFn;
}): Promise<{
  pendingMuxes: PendingMux[];
  audioGidSet: Set<string>;
  videoMuxMap: Map<string, PendingMux>;
}> {
  const { ctx, myGen, allDownloads, getCachedMeta } = params;
  const { set, get, getFetchGeneration } = ctx;

  const existingPendingMuxes = get().pendingMuxes || [];
  const currentPendingMuxes = existingPendingMuxes.map((m) => ({ ...m }));
  const newlyDiscoveredMuxes: PendingMux[] = [];
  const companionAudioGids = new Set<string>();

  for (const dl of allDownloads) {
    if (cancelledCompanionAudioGids.has(dl.gid)) {
      companionAudioGids.add(dl.gid);
      continue;
    }
    const cached = await getCachedMeta(dl.gid);
    if (cached?.isCompanionAudio || cached?.isCompanionSubtitle || cached?.companionVideoGid) {
      companionAudioGids.add(dl.gid);
    }
    if (cached?.companionAudioTracks) {
      for (const track of cached.companionAudioTracks) {
        if (track.gid) companionAudioGids.add(track.gid);
      }
    }
    if (cached?.companionSubtitleTracks) {
      for (const sub of cached.companionSubtitleTracks) {
        if (sub.gid) companionAudioGids.add(sub.gid);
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
    } else if ((cached?.isCompanionAudio || cached?.isCompanionSubtitle || cached?.companionVideoGid) && cached?.companionVideoGid) {
      const vCached = await getCachedMeta(cached.companionVideoGid);
      if (
        vCached?.companionAudioTracks &&
        vCached.companionAudioTracks.length > 0 &&
        (vCached.muxFinalFilename || cached.muxFinalFilename)
      ) {
        videoGid = cached.companionVideoGid;
        audioTracks = vCached.companionAudioTracks;
        audioGid = vCached.companionAudioTracks[0].gid;
        finalFilename = decodeFilename(vCached.muxFinalFilename || cached.muxFinalFilename);
      } else if (!cached.isCompanionSubtitle && cached.muxFinalFilename) {
        videoGid = cached.companionVideoGid;
        audioGid = vCached?.companionAudioGid || dl.gid;
        if (cached.audioLanguage || cached.audioLabel || cached.isDefaultAudio !== undefined) {
          audioTracks = [
            {
              gid: audioGid,
              language: cached.audioLanguage,
              label: cached.audioLabel,
              isDefault: cached.isDefaultAudio ?? true,
            },
          ];
        }
        finalFilename = decodeFilename(vCached?.muxFinalFilename || cached.muxFinalFilename);
      }
    } else if (cached?.companionAudioGid && cached?.muxFinalFilename) {
      videoGid = dl.gid;
      audioGid = cached.companionAudioGid;
      finalFilename = decodeFilename(cached.muxFinalFilename);
      const aCached = await getCachedMeta(audioGid);
      if (aCached && (aCached.audioLanguage || aCached.audioLabel || aCached.isDefaultAudio !== undefined)) {
        audioTracks = [
          {
            gid: audioGid,
            language: aCached.audioLanguage,
            label: aCached.audioLabel,
            isDefault: aCached.isDefaultAudio ?? true,
          },
        ];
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
        (m) => m.videoGid === videoGid || (m.videoGid === audioGid && m.audioGid === videoGid)
      );
      if (!alreadyTracked) {
        const vMeta = dl.gid === videoGid ? cached : await getCachedMeta(videoGid);
        const subtitleTracks = vMeta?.companionSubtitleTracks;
        const newMux: PendingMux = {
          videoGid,
          audioGid,
          ...(audioTracks && audioTracks.length > 0 ? { audioTracks } : {}),
          ...(subtitleTracks && subtitleTracks.length > 0 ? { subtitleTracks } : {}),
          finalFilename,
          status: 'waiting',
        };
        currentPendingMuxes.push(newMux);
        newlyDiscoveredMuxes.push(newMux);
      }
    }
  }

  if (newlyDiscoveredMuxes.length > 0 && myGen === getFetchGeneration()) {
    const verifiedNewMuxes: PendingMux[] = [];
    for (const m of newlyDiscoveredMuxes) {
      if (activeMuxLocks.has(m.videoGid)) continue;
      const vCached = await getCachedMeta(m.videoGid);
      const trackGids = getMuxAudioGids(m);
      const aCachedList = await Promise.all(trackGids.map((g) => getCachedMeta(g)));
      const hasCompanionMeta = Boolean(
        ((vCached?.companionAudioTracks?.length || vCached?.companionAudioGid || vCached?.companionGid) &&
          vCached?.muxFinalFilename) ||
          aCachedList.some((aCached) => (aCached?.companionVideoGid || aCached?.companionGid) && aCached?.muxFinalFilename)
      );
      if (hasCompanionMeta) {
        verifiedNewMuxes.push(m);
      }
    }
    if (verifiedNewMuxes.length > 0) {
      set((state) => {
        const existing = state.pendingMuxes || [];
        const toAdd = verifiedNewMuxes.filter(
          (nm) =>
            !existing.some(
              (em) => em.videoGid === nm.videoGid || (em.videoGid === nm.audioGid && em.audioGid === nm.videoGid)
            )
        );
        return toAdd.length > 0 ? { pendingMuxes: [...existing, ...toAdd] } : state;
      });
    }
  }

  const pendingMuxes = (get().pendingMuxes || []).map((m) => ({ ...m }));
  const audioGidSet = new Set([
    ...pendingMuxes.flatMap((m) => [...getMuxAudioGids(m), ...getMuxSubtitleGids(m)]),
    ...companionAudioGids,
  ]);
  const videoMuxMap = new Map(pendingMuxes.map((m) => [m.videoGid, m]));

  return { pendingMuxes, audioGidSet, videoMuxMap };
}

export async function launchWaitingMuxes(params: {
  ctx: DownloadSliceContext;
  myGen: number;
  pendingMuxes: PendingMux[];
  completed: Aria2Download[];
  failed?: Aria2Download[];
  getCachedMeta: GetCachedMetaFn;
  notify: NotifyFn;
}): Promise<void> {
  const { ctx, myGen, pendingMuxes, completed, failed = [], getCachedMeta, notify } = params;
  const { set, get, getFetchGeneration, reservedFilenames, resolveUniqueFilename } = ctx;

  const resolveCompleted = async (gid: string): Promise<Aria2Download | undefined> => {
    const direct = completed.find((c) => c.gid === gid);
    if (direct) return direct;
    const cached = await getCachedMeta(gid);
    const filePath = cached?.path || cached?.files?.[0]?.path;
    const isDone =
      cached &&
      (cached.status === 'complete' ||
        (Boolean(cached.totalLength) && cached.totalLength !== '0' && cached.totalLength === cached.completedLength));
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
          files:
            cached.files && cached.files.length > 0
              ? cached.files
              : [
                  { // agyis: no-mutant
                    path: filePath, // agyis: no-mutant
                    length: cached.totalLength || '0', // agyis: no-mutant
                    completedLength: cached.completedLength || cached.totalLength || '0', // agyis: no-mutant
                    uris: [], // agyis: no-mutant
                  }, // agyis: no-mutant
                ], // agyis: no-mutant
        };
      }
    }
    return undefined;
  };

  const handleMuxSuccess = async (muxItem: PendingMux, finalPath: string, vPath: string, aPaths: string[], sPaths: string[], vComplete: Aria2Download) => { // agyis: no-mutant
    notify('Download Complete', '1 file(s) finished downloading.'); // agyis: no-mutant
    const muxTargetDir = vComplete.dir || get().defaultDownloadDir || undefined; // agyis: no-mutant
    deleteMuxArtifactPaths([vPath, ...aPaths, ...sPaths], muxTargetDir); // agyis: no-mutant
    const muxAudioGids = [...getMuxAudioGids(muxItem), ...getMuxSubtitleGids(muxItem)]; // agyis: no-mutant
    for (const aGid of muxAudioGids) { // agyis: no-mutant
      aria2Client.removeDownloadResult(aGid).catch(console.warn); // agyis: no-mutant
    }

    try {
      const metaStore = await getMetaStore();
      const cached = (await metaStore.get<CachedMeta>(muxItem.videoGid)) || { totalLength: '0', completedLength: '0' }; // agyis: no-mutant
      const updatedFiles =
        cached.files && cached.files.length > 0
          ? cached.files.map((f) => ({ ...f, path: finalPath }))
          : [{
              path: finalPath,
              length: cached.totalLength || '0', // agyis: no-mutant
              completedLength: cached.completedLength || '0', // agyis: no-mutant
              uris: cached.sourceUrl ? [{ status: 'used', uri: cached.sourceUrl }] : [], // agyis: no-mutant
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

    set((state) => { // agyis: no-mutant
      const audioGidsToRemove = new Set(muxAudioGids); // agyis: no-mutant
      const videoItem = state.active.find((a) => a.gid === muxItem.videoGid) || state.completed.find((c) => c.gid === muxItem.videoGid); // agyis: no-mutant
      const updatedVideo: Aria2Download | null = videoItem
        ? { ...videoItem, status: 'complete', files: videoItem.files.map((f) => ({ ...f, path: finalPath })) } // agyis: no-mutant
        : null; // agyis: no-mutant

      return { // agyis: no-mutant
        pendingMuxes: state.pendingMuxes.filter((m) => !isSamePendingMux(m, muxItem)), // agyis: no-mutant
        active: state.active.filter((a) => a.gid !== muxItem.videoGid && !audioGidsToRemove.has(a.gid)), // agyis: no-mutant
        completed: [ // agyis: no-mutant
          ...state.completed.filter((c) => !audioGidsToRemove.has(c.gid) && c.gid !== muxItem.videoGid), // agyis: no-mutant
          ...(updatedVideo ? [updatedVideo] : []), // agyis: no-mutant
        ], // agyis: no-mutant
      }; // agyis: no-mutant
    });
  };

  const handleMuxFailure = async (muxItem: PendingMux) => { // agyis: no-mutant
    notify('Video Processing Failed', 'Failed to merge video and audio tracks.'); // agyis: no-mutant
    set((state) => ({ // agyis: no-mutant
      pendingMuxes: state.pendingMuxes.filter((m) => !isSamePendingMux(m, muxItem)), // agyis: no-mutant
      ...(state.postQueueArmed ? { postQueueSawError: true } : {}), // agyis: no-mutant
    })); // agyis: no-mutant

    try {
      const metaStore = await getMetaStore();
      for (const gid of [muxItem.videoGid, ...getMuxAudioGids(muxItem), ...getMuxSubtitleGids(muxItem)]) { // agyis: no-mutant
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

  const isSettledFailedOrRemoved = async (gid: string): Promise<boolean> => {
    if (failed.some((f) => f.gid === gid)) return true;
    const failedList = get().failed || [];
    if (failedList.some((f) => f.gid === gid)) return true;
    if (cancelledCompanionAudioGids.has(gid)) return true;
    const cached = await getCachedMeta(gid);
    return cached?.status === 'error' || cached?.status === 'removed';
  };

  for (const mux of [...pendingMuxes]) {
    if (mux.status === 'waiting') {
      if (activeMuxLocks.has(mux.videoGid)) {
        const liveMux = (get().pendingMuxes || []).find((m) => m.videoGid === mux.videoGid);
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
        const subTracks = getMuxSubtitleTracks(mux);
        const vComplete = await resolveCompleted(mux.videoGid);
        const aCompletes = await Promise.all(tracks.map((t) => resolveCompleted(t.gid)));
        const sCompletes = await Promise.all(subTracks.map((t) => resolveCompleted(t.gid)));
        const sFailedFlags = await Promise.all(
          subTracks.map((t, idx) => (sCompletes[idx] ? Promise.resolve(false) : isSettledFailedOrRemoved(t.gid)))
        );
        const allSubsSettled = subTracks.every((_, idx) => Boolean(sCompletes[idx]) || sFailedFlags[idx]);

        if (
          vComplete &&
          tracks.length > 0 &&
          aCompletes.every((a): a is Aria2Download => Boolean(a)) &&
          allSubsSettled
        ) {
          const vPath = vComplete.files[0]?.path;
          const aPaths = aCompletes.map((a) => a.files[0]?.path);
          const readySubEntries: Array<{ sub: (typeof subTracks)[number]; path: string }> = [];
          for (let idx = 0; idx < subTracks.length; idx++) {
            const subComplete = sCompletes[idx];
            const subPath = subComplete?.files[0]?.path;
            if (subComplete && subPath) {
              readySubEntries.push({ sub: subTracks[idx], path: subPath });
            } else if (sFailedFlags[idx]) {
              console.warn(`Skipping failed companion subtitle track '${subTracks[idx].lang}' (${subTracks[idx].gid}) during mux.`);
            }
          }
          const sPaths = sCompletes
            .map((s) => s?.files[0]?.path)
            .filter((p): p is string => Boolean(p));

          if (vPath && aPaths.every((p): p is string => Boolean(p))) {
            const targetDir = (vComplete.dir || get().defaultDownloadDir || '')
              .replace(/\\/g, '/')
              .replace(/\/+$/, '');
            const derivedFallbackName = decodeFilename(
              (vPath.replace(/\.video\.[^.]+$/, '') + '.mp4').split(/[/\\]/).pop() || 'video.mp4'
            );
            const baseFinalFilename = mux.finalFilename
              ? decodeFilename(mux.finalFilename)
              : derivedFallbackName;
            let resolvedFinalFilename = baseFinalFilename;
            if (isTauri() && targetDir) {
              const resolved = await resolveUniqueFilename(baseFinalFilename, targetDir, true);
              resolvedFinalFilename = resolved.uniqueName;
              muxReservationKey = resolved.reservationKey;
            }
            const finalPath = targetDir
              ? `${targetDir}/${resolvedFinalFilename}`
              : vPath.replace(/\.video\.[^.]+$/, '') + '.mp4';

            if (myGen !== getFetchGeneration()) {
              continue;
            }

            mux.finalFilename = resolvedFinalFilename;
            mux.status = 'muxing';
            set((state) => ({
              pendingMuxes: (state.pendingMuxes || []).map((m) =>
                m.videoGid === mux.videoGid
                  ? { ...m, finalFilename: resolvedFinalFilename, status: 'muxing' as const }
                  : m
              ),
            }));

            const vTotal = parseSafeInt(vComplete.totalLength);
            const aTotal = aCompletes.reduce((sum, a) => sum + parseSafeInt(a.totalLength), 0);
            const totalBytesToMux = vTotal + aTotal || 1;

            const cachedVideoMeta = await getCachedMeta(mux.videoGid);
            const muxSourceUrl =
              cachedVideoMeta?.downloadUrl ||
              get().downloadMetadata[mux.videoGid]?.downloadUrl ||
              undefined;
            const muxReferrerUrl =
              cachedVideoMeta?.sourceUrl ||
              get().downloadMetadata[mux.videoGid]?.sourceUrl ||
              undefined;

            launchedMux = true;
            const flushMuxProgress = createMuxProgressThrottler((pct) => {
              set((state) => {
                const muxChanged = state.pendingMuxes.some(
                  (m) => m.videoGid === mux.videoGid && m.progress !== pct
                );
                const activeChanged = state.active.some(
                  (a) => a.gid === mux.videoGid && a.muxProgress !== pct
                );
                if (!muxChanged && !activeChanged) return state;
                return {
                  pendingMuxes: muxChanged
                    ? state.pendingMuxes.map((m) =>
                        m.videoGid === mux.videoGid && m.progress !== pct
                          ? { ...m, progress: pct }
                          : m
                      )
                    : state.pendingMuxes,
                  active: activeChanged
                    ? state.active.map((a) =>
                        a.gid === mux.videoGid && a.muxProgress !== pct
                          ? { ...a, muxProgress: pct }
                          : a
                      )
                    : state.active,
                };
              });
            });
            runFfmpegMux({
              vPath,
              audioInputs: tracks.map((track, idx) => ({
                path: aPaths[idx],
                language: track.language,
                label: track.label,
                isDefault: track.isDefault,
              })),
              ...(readySubEntries.length > 0
                ? {
                    subtitleInputs: readySubEntries.map((entry) => ({
                      path: entry.path,
                      language: entry.sub.language,
                      label: entry.sub.label,
                    })),
                  }
                : {}),
              finalPath,
              ...(muxSourceUrl ? { sourceUrl: muxSourceUrl } : {}),
              ...(muxReferrerUrl ? { referrerUrl: muxReferrerUrl } : {}),
              totalBytesToMux,
              onProgress: (pct) => {
                mux.progress = pct;
                flushMuxProgress(pct);
              },
            })
              .then(async (output) => {
                if (output.code === 0) {
                  const isStillPending = get().pendingMuxes.some((m) => isSamePendingMux(m, mux)); // agyis: no-mutant
                  const muxTargetDir = vComplete.dir || get().defaultDownloadDir || undefined; // agyis: no-mutant

                  if (!isStillPending) { // agyis: no-mutant
                    deleteMuxArtifactPaths([finalPath, vPath, ...aPaths, ...sPaths], muxTargetDir, 'Failed to clean up orphaned mux artifact:'); // agyis: no-mutant
                    return; // agyis: no-mutant
                  }

                  await handleMuxSuccess(mux, finalPath, vPath, aPaths, sPaths, vComplete);
                } else {
                  await handleMuxFailure(mux);
                }
              })
              .catch(async (e) => {
                console.error('FFmpeg error:', e); // agyis: no-mutant
                await handleMuxFailure(mux);
              })
              .finally(() => {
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

export function applyMuxAggregationAndPromotion(params: {
  get: DownloadSliceContext['get'];
  allDownloads: Aria2Download[];
  videoMuxMap: Map<string, PendingMux>;
  filteredActive: Aria2Download[];
  filteredCompleted: Aria2Download[];
  filteredFailed: Aria2Download[];
}): Aria2Download[] {
  const { get, allDownloads, videoMuxMap, filteredActive, filteredFailed } = params;
  let { filteredCompleted } = params;

  const processMuxedVideo = (dl: Aria2Download) => {
    if (!videoMuxMap.has(dl.gid)) return;
    const mux = videoMuxMap.get(dl.gid)!;
    const companionAudioList = getMuxAudioGids(mux)
      .map((aGid) => allDownloads.find((d) => d.gid === aGid))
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

    const hasConnData =
      dl.connections !== undefined || companionAudioList.some((d) => d.connections !== undefined);
    if (hasConnData) {
      const vConn = parseSafeInt(dl.connections);
      const aConn = companionAudioList.reduce((sum, d) => sum + parseSafeInt(d.connections), 0);
      dl.connections = String(vConn + aConn);
    }

    if (mux.finalFilename && dl.files && dl.files.length > 0) {
      const safeMuxFilename = decodeFilename(mux.finalFilename);
      const currentPath = dl.files[0].path;
      const lastSlash = Math.max(currentPath.lastIndexOf('/'), currentPath.lastIndexOf('\\'));
      const dir =
        lastSlash !== -1
          ? currentPath.substring(0, lastSlash + 1)
          : dl.dir
            ? dl.dir.endsWith('/')
              ? dl.dir
              : `${dl.dir}/`
            : '';
      dl.files[0] = {
        ...dl.files[0],
        path: dir ? `${dir}${safeMuxFilename}` : safeMuxFilename,
      };
    }

    const liveMux = (get().pendingMuxes || []).find((m) => m.videoGid === dl.gid);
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
  const activelyMuxing = filteredCompleted.filter((d) => d.status === 'muxing');
  if (activelyMuxing.length > 0) {
    filteredCompleted = filteredCompleted.filter((d) => d.status !== 'muxing');
    for (const dl of activelyMuxing) {
      if (!filteredActive.some((a) => a.gid === dl.gid)) {
        filteredActive.push(dl);
      }
    }
  }

  return filteredCompleted;
}
