import { invoke } from '@tauri-apps/api/core';
import { aria2Client, type Aria2Download } from '@/lib/aria2Client';
import { ytdlpClient } from '@/lib/ytdlpClient';
import { isTauri } from '@/lib/platform';
import { decodeFilename } from '@/lib/utils';
import { toIso639_2 } from '@/lib/audioLanguages';
import { isSamePendingMux } from '../muxSlice';
import {
  type CachedMeta,
  getMuxAudioTracks,
  getMuxAudioGids,
  getMuxSubtitleTracks,
  getMuxSubtitleGids,
  stripMuxMetaFields,
  deleteMuxArtifactPaths,
} from '../muxRunner';
import { pruneReboundProxyGid } from '../rangeProxyHelpers';
import { deleteActiveHeaders, invalidateFileExists } from '../downloadMetaCache';
import {
  activeYtdlpDownloads,
  extractYtdlpTaskId,
  getMetaStore,
  invalidateYtdlpRunToken,
  isBenignAria2TransitionError,
  isYtdlpGid,
  markCancelledCompanionAudioGids,
  type DownloadSliceContext,
} from './runtimeState';

export function createDownloadRemovalActions(ctx: DownloadSliceContext) {
  const { set, get, bumpMutationGeneration } = ctx;

  const cancelDownload = async (gid: string): Promise<void> => {
    bumpMutationGeneration();
    if (isYtdlpGid(gid)) {
      invalidateYtdlpRunToken(gid);
      try {
        await ytdlpClient.cancelSidecarTask(extractYtdlpTaskId(gid));
      } catch (e) {
        console.warn('Failed to cancel yt-dlp sidecar task:', e);
      }
      const current = activeYtdlpDownloads.get(gid);
      if (current) {
        activeYtdlpDownloads.set(gid, { ...current, status: 'paused', downloadSpeed: '0' });
      }
      try {
        const metaStore = await getMetaStore();
        const cached = await metaStore.get<CachedMeta>(gid);
        if (cached) {
          await metaStore.set(gid, { ...cached, status: 'paused', downloadSpeed: '0' });
          await metaStore.save();
        }
      } catch (e) {
        console.warn('Failed to persist paused status for cancelled yt-dlp task:', e);
      }
      await get().fetchDownloads();
      return;
    }

    pruneReboundProxyGid(gid);
    const state = get();
    const pendingMuxes = state.pendingMuxes || [];
    const mux = pendingMuxes.find(
      (m) =>
        m.videoGid === gid ||
        getMuxAudioGids(m).includes(gid) ||
        getMuxSubtitleGids(m).includes(gid)
    );
    try {
      await aria2Client.remove(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to remove video download', e);
      }
    }
    const companionAudioGids = mux
      ? [...getMuxAudioGids(mux), ...getMuxSubtitleGids(mux)].filter((cGid) => cGid !== gid)
      : [];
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
      const videoDl = allDownloads.find((d) => d.gid === gid);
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

        const aDl = allDownloads.find((d) => d.gid === aGid);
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

      const taskDir =
        videoDl?.dir || companionDir || cached?.dir || get().defaultDownloadDir || undefined;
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
        const subTracks = getMuxSubtitleTracks(mux);
        for (let idx = 0; idx < subTracks.length; idx++) {
          companionAudioPaths.add(`${normBaseDir}/${baseName}.sub.${idx}.${subTracks[idx].lang}.${subTracks[idx].ext}`);
        }
      }

      if (companionAudioPaths.size > 0) {
        deleteMuxArtifactPaths(Array.from(companionAudioPaths), taskDir);
      }

      set((s) => {
        const nextMeta = { ...s.downloadMetadata };
        for (const aGid of companionAudioGids) {
          delete nextMeta[aGid];
        }
        return {
          pendingMuxes: s.pendingMuxes.filter((m) => !isSamePendingMux(m, mux)),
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
  };

  const deleteDownload = async (gid: string, removeLocalFile: boolean): Promise<void> => {
    bumpMutationGeneration();
    if (isYtdlpGid(gid)) {
      const state = get();
      const allDownloads = [...state.active, ...state.completed, ...state.failed];
      const dl = allDownloads.find((d) => d.gid === gid) || activeYtdlpDownloads.get(gid);
      if (!dl || dl.status === 'active' || dl.status === 'waiting') {
        invalidateYtdlpRunToken(gid);
        try {
          await ytdlpClient.cancelSidecarTask(extractYtdlpTaskId(gid));
        } catch (e) {
          console.warn('Failed to cancel yt-dlp sidecar task on delete:', e);
        }
      } else {
        invalidateYtdlpRunToken(gid);
      }
      activeYtdlpDownloads.delete(gid);
      const metaStore = await getMetaStore();
      const cachedMeta = await metaStore.get<CachedMeta>(gid);
      if (removeLocalFile && isTauri()) {
        const taskDir =
          cachedMeta?.outputDir || cachedMeta?.dir || dl?.dir || get().defaultDownloadDir || undefined;
        const targetPath =
          cachedMeta?.path ||
          dl?.files?.[0]?.path ||
          (taskDir && (cachedMeta?.filename || cachedMeta?.title)
            ? `${taskDir.replace(/\\/g, '/').replace(/\/+$/, '')}/${cachedMeta.filename || cachedMeta.title}`
            : '');
        if (targetPath) {
          invalidateFileExists(targetPath);
          try {
            await invoke('delete_sidecar_fragments', { path: targetPath, customDir: taskDir });
          } catch (e) {
            console.warn('Failed to delete sidecar fragments, falling back to delete_downloaded_file:', e);
            await invoke('delete_downloaded_file', { path: targetPath, customDir: taskDir }).catch(
              (err) => console.error('Failed to delete local file:', targetPath, err)
            );
          }
        }
      }
      deleteActiveHeaders(gid);
      const nextMeta = { ...get().downloadMetadata };
      delete nextMeta[gid];
      try {
        await metaStore.delete(gid);
        await metaStore.save();
      } catch (e) {
        console.warn('Failed to delete yt-dlp metadata from store:', e);
      }
      set({ downloadMetadata: nextMeta });
      await get().fetchDownloads();
      return;
    }

    pruneReboundProxyGid(gid);
    const state = get();
    const pendingMuxes = state.pendingMuxes || [];
    const mux = pendingMuxes.find(
      (m) =>
        m.videoGid === gid ||
        getMuxAudioGids(m).includes(gid) ||
        getMuxSubtitleGids(m).includes(gid)
    );
    const companionGids = mux
      ? [mux.videoGid, ...getMuxAudioGids(mux), ...getMuxSubtitleGids(mux)].filter(
          (id, idx, arr) => id !== gid && arr.indexOf(id) === idx
        )
      : [];
    for (const cGid of companionGids) {
      pruneReboundProxyGid(cGid);
    }

    const allDownloads = [...state.active, ...state.completed, ...state.failed];
    const dl = allDownloads.find((d) => d.gid === gid);
    const companionDls = companionGids
      .map((cGid) => ({ gid: cGid, dl: allDownloads.find((d) => d.gid === cGid) }))
      .filter((entry): entry is { gid: string; dl: Aria2Download | undefined } =>
        Boolean(entry.gid)
      );

    const removeAriaTask = async (
      taskGid: string,
      taskStatus?: string,
      forceRemoveIfUnknown = false
    ) => {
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
      mux &&
        (mux.status === 'waiting' ||
          dl?.status === 'active' ||
          dl?.status === 'waiting' ||
          dl?.status === 'paused')
    );
    for (const entry of companionDls) {
      await removeAriaTask(entry.gid, entry.dl?.status, muxMayHaveLiveCompanion);
    }

    const metaStore = await getMetaStore();
    const cachedMeta = await metaStore.get<CachedMeta>(gid);
    const companionCachedMetas = await Promise.all(
      companionGids.map((cGid) => metaStore.get<CachedMeta>(cGid))
    );

    if (removeLocalFile) {
      const firstCompanionDir = companionDls.find((e) => e.dl?.dir)?.dl?.dir;
      const taskDir = dl?.dir || firstCompanionDir || get().defaultDownloadDir || undefined;
      const pathsToDelete = new Set<string>();

      // 1. Collect files from active/completed download objects
      const allTargetFiles = [
        ...(dl?.files || []),
        ...companionDls.flatMap((e) => e.dl?.files || []),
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
          const subTracks = getMuxSubtitleTracks(mux);
          for (let idx = 0; idx < subTracks.length; idx++) {
            pathsToDelete.add(`${normBaseDir}/${baseName}.sub.${idx}.${subTracks[idx].lang}.${subTracks[idx].ext}`);
          }
        }
      }

      // Narrow sibling deletion: only derive complementary .video.*/.audio.* streams when mux/companion metadata confirms a muxed download
      const isConfirmedMux = Boolean(
        mux ||
          cachedMeta?.muxFinalFilename ||
          cachedMeta?.companionAudioGid ||
          cachedMeta?.companionAudioTracks?.length ||
          cachedMeta?.companionSubtitleTracks?.length ||
          cachedMeta?.companionVideoGid ||
          cachedMeta?.companionGid ||
          cachedMeta?.isCompanionAudio ||
          cachedMeta?.isCompanionSubtitle ||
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
            const isSubPath =
              normPath.startsWith(normTaskDir + '/') ||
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
            await invoke('delete_downloaded_file', {
              path: `${filePath}.aria2`,
              customDir: taskDir,
            });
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
      set((s) => ({
        pendingMuxes: s.pendingMuxes.filter((m) => !isSamePendingMux(m, mux)),
        downloadMetadata: nextMeta,
      }));
    } else {
      set({ downloadMetadata: nextMeta });
    }

    await get().fetchDownloads();
  };

  const clearCompletedDownloads = async (): Promise<void> => {
    bumpMutationGeneration();
    const completedList = get().completed || [];
    const pendingMuxes = get().pendingMuxes || [];
    const pendingMuxGids = new Set(
      pendingMuxes.flatMap((m) => [m.videoGid, ...getMuxAudioGids(m)])
    );

    // Identify completed downloads that are not currently part of an active mux merge.
    // Remove ONLY completed GIDs via removeDownloadResult so failed/removed diagnostics stay intact.
    const completedGidsToRemove = new Set<string>();
    for (const d of completedList) {
      if (d.status === 'complete' && !pendingMuxGids.has(d.gid)) {
        completedGidsToRemove.add(d.gid);
      }
    }

    for (const gid of completedGidsToRemove) {
      if (isYtdlpGid(gid)) {
        invalidateYtdlpRunToken(gid);
        activeYtdlpDownloads.delete(gid);
        continue;
      }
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
          ...(get().active || []).map((d) => d.gid),
          ...(get().failed || []).map((d) => d.gid),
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
          if (isYtdlpGid(gid)) {
            invalidateYtdlpRunToken(gid);
            activeYtdlpDownloads.delete(gid);
          }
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
  };

  return {
    cancelDownload,
    deleteDownload,
    clearCompletedDownloads,
  };
}
