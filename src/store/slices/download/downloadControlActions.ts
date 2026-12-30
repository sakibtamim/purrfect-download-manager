import { aria2Client, type Aria2Download } from '@/lib/aria2Client';
import { ytdlpClient } from '@/lib/ytdlpClient';
import {
  decodeFilename,
  isLoopbackRangeProxyUrl,
  isSafeHttpUrl,
  isYouTubePageUrl,
  sanitizeHeaderLines,
} from '@/lib/utils';
import type { DownloadMetadata } from '../../types';
import { type CachedMeta, getMuxAudioGids, getMuxSubtitleGids } from '../muxRunner';
import {
  pruneReboundProxyGid,
  rebindStaleProxyUri,
  resolveAria2DownloadUrl,
  resolveAria2ProxyOptionsForUrl,
} from '../rangeProxyHelpers';
import {
  deleteActiveHeaders,
  getActiveHeaders,
  setActiveHeaders,
  stripSensitiveHeaders,
} from '../downloadMetaCache';
import {
  activeYtdlpDownloads,
  extractYtdlpTaskId,
  getMetaStore,
  invalidateYtdlpRunToken,
  isBenignAria2TransitionError,
  isCompanionAudioAlreadyFinished,
  isYtdlpGid,
  type DownloadSliceContext,
} from './runtimeState';
import { startYtdlpSidecarDownload } from './ytdlpLifecycle';

function getOriginalNonProxyUrl(
  dl: Aria2Download,
  meta?: DownloadMetadata,
  cached?: CachedMeta | null
): string | undefined {
  const candidates = [
    meta?.downloadUrl,
    cached?.downloadUrl,
    dl.files?.[0]?.uris?.find((u) => u.uri && u.uri !== 'Unknown URL' && !isLoopbackRangeProxyUrl(u.uri))?.uri,
    cached?.files?.[0]?.uris?.find((u) => u.uri && u.uri !== 'Unknown URL' && !isLoopbackRangeProxyUrl(u.uri))?.uri,
  ];
  return candidates.find(
    (u): u is string => Boolean(u && u !== 'Unknown URL' && !isLoopbackRangeProxyUrl(u) && isSafeHttpUrl(u))
  );
}

function getOriginOrNull(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function extractBasename(filePath: string): string | undefined {
  if (typeof filePath !== 'string') return undefined;
  const cleaned = filePath.replace(/[\x00-\x1f\x7f]/g, '').trim().replace(/[/\\]+$/, '');
  if (!cleaned) return undefined;
  const lastSlash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  const base = (lastSlash !== -1 ? cleaned.slice(lastSlash + 1) : cleaned).trim();
  if (!base || base === '.' || base === '..') return undefined;
  const decoded = decodeFilename(base);
  if (!decoded || decoded === 'Unknown' || decoded === '.' || decoded === '..') return undefined;
  return decoded;
}

function sanitizeOptionalOutName(rawName: string | undefined): string | undefined {
  if (!rawName || typeof rawName !== 'string') return undefined;
  return extractBasename(rawName);
}

function areHeaderListsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createDownloadControlActions(ctx: DownloadSliceContext) {
  const { set, get, bumpMutationGeneration } = ctx;

  const pauseDownload = async (gid: string): Promise<void> => {
    if (isYtdlpGid(gid)) {
      bumpMutationGeneration();
      invalidateYtdlpRunToken(gid);
      try {
        await ytdlpClient.cancelSidecarTask(extractYtdlpTaskId(gid));
      } catch (e) {
        console.warn('Failed to cancel yt-dlp sidecar task on pause:', e);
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
        console.warn('Failed to persist paused yt-dlp state:', e);
      }
      await get().fetchDownloads();
      return;
    }

    const pendingMuxes = get().pendingMuxes || [];
    const mux = pendingMuxes.find(
      (m) =>
        m.videoGid === gid ||
        getMuxAudioGids(m).includes(gid) ||
        getMuxSubtitleGids(m).includes(gid)
    );
    try {
      await aria2Client.pause(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to pause video download', e);
      }
    }
    if (mux) {
      const companionAudioGids = [...getMuxAudioGids(mux), ...getMuxSubtitleGids(mux)].filter(
        (cGid) => cGid !== gid
      );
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
  };

  const resumeDownload = async (gid: string): Promise<void> => {
    if (isYtdlpGid(gid)) {
      const current = activeYtdlpDownloads.get(gid);
      if (current?.status === 'active') {
        return;
      }
      const metaStore = await getMetaStore();
      const cached = await metaStore.get<CachedMeta>(gid);
      const url = cached?.downloadUrl || cached?.sourceUrl || current?.files?.[0]?.uris?.[0]?.uri;
      if (!url || !isSafeHttpUrl(url)) {
        console.warn('Cannot resume yt-dlp download: missing source URL for', gid);
        return;
      }
      await startYtdlpSidecarDownload({
        ctx,
        gid,
        url,
        sourceUrl: cached?.sourceUrl,
        outputDir: cached?.outputDir || cached?.dir || current?.dir || get().defaultDownloadDir || '',
        filename: cached?.filename || cached?.title,
        formatId: cached?.formatId,
        headers: getActiveHeaders(gid) ?? cached?.headers ?? [],
        fileSize: cached?.totalLength ? parseInt(cached.totalLength, 10) : undefined,
        addedAt: cached?.addedAt || current?.addedAt || Date.now(),
        ...(cached?.subtitleLangs?.length ? { subtitleLangs: cached.subtitleLangs } : {}),
        ...(cached?.includeAutoSubs ? { includeAutoSubs: true } : {}),
        ...(cached?.embedSubs ? { embedSubs: true } : {}),
        ...(cached?.embedChapters ? { embedChapters: true } : {}),
        ...(cached?.embedThumbnail ? { embedThumbnail: true } : {}),
      });
      await get().fetchDownloads();
      return;
    }

    const pendingMuxes = get().pendingMuxes || [];
    const mux = pendingMuxes.find(
      (m) =>
        m.videoGid === gid ||
        getMuxAudioGids(m).includes(gid) ||
        getMuxSubtitleGids(m).includes(gid)
    );
    const knownDownloads = [...(get().active || []), ...(get().failed || [])];
    await rebindStaleProxyUri(gid, getMetaStore, knownDownloads.find((d) => d.gid === gid));
    try {
      await aria2Client.unpause(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to unpause video download', e);
      }
    }
    if (mux) {
      const companionAudioGids = [...getMuxAudioGids(mux), ...getMuxSubtitleGids(mux)].filter(
        (cGid) => cGid !== gid
      );
      if (companionAudioGids.length > 0) {
        const metaStore = await getMetaStore();
        const completedDownloads = get().completed || [];
        for (const aGid of companionAudioGids) {
          if (await isCompanionAudioAlreadyFinished(aGid, completedDownloads, metaStore)) {
            continue;
          }
          await rebindStaleProxyUri(aGid, getMetaStore, knownDownloads.find((d) => d.gid === aGid));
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
  };

  const pauseAllDownloads = async (): Promise<void> => {
    await aria2Client.pauseAll();
    await get().fetchDownloads();
  };

  const resumeAllDownloads = async (): Promise<void> => {
    const activeDownloads = get().active || [];
    const pendingMuxes = get().pendingMuxes || [];
    for (const dl of activeDownloads) {
      await rebindStaleProxyUri(dl.gid, getMetaStore, dl);
    }
    for (const mux of pendingMuxes) {
      for (const aGid of [...getMuxAudioGids(mux), ...getMuxSubtitleGids(mux)]) {
        await rebindStaleProxyUri(
          aGid,
          getMetaStore,
          activeDownloads.find((d) => d.gid === aGid)
        );
      }
    }
    await aria2Client.unpauseAll();
    await get().fetchDownloads();
  };

  const redownload = async (gid: string): Promise<void> => {
    const state = get();
    const allDownloads = [...state.active, ...state.completed, ...state.failed];
    const dl = allDownloads.find((d) => d.gid === gid);
    if (!dl) return;

    const meta = state.downloadMetadata[gid];
    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>(gid);

    const nonProxyDlUri = dl.files?.[0]?.uris?.find(
      (u) => u.uri && !u.uri.includes('undefined') && !isLoopbackRangeProxyUrl(u.uri)
    )?.uri;
    const nonProxyCachedUri = cached?.files?.[0]?.uris?.find(
      (u) => u.uri && !u.uri.includes('undefined') && !isLoopbackRangeProxyUrl(u.uri)
    )?.uri;
    const cachedDownloadUrl =
      cached?.downloadUrl && !isLoopbackRangeProxyUrl(cached.downloadUrl)
        ? cached.downloadUrl
        : undefined;

    const rawSourceUrl = meta?.sourceUrl || cached?.sourceUrl || nonProxyDlUri || nonProxyCachedUri;
    const sourceUrl = rawSourceUrl && isSafeHttpUrl(rawSourceUrl) ? rawSourceUrl.trim() : undefined;
    const rawPath = dl.files?.[0]?.path || cached?.path || '';
    const lastSlash = Math.max(rawPath.lastIndexOf('/'), rawPath.lastIndexOf('\\'));
    const rawFileName =
      meta?.title ||
      cached?.title ||
      (lastSlash !== -1 ? rawPath.substring(lastSlash + 1) : rawPath);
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
            ...(info.subtitles?.length ? { subtitles: info.subtitles } : {}),
            ...(info.hasChapters ? { hasChapters: true } : {}),
            ...(info.thumbnail ? { thumbnail: info.thumbnail } : {}),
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

    const rawFileSize = cached?.totalLength
      ? parseInt(cached.totalLength, 10)
      : dl.totalLength
        ? parseInt(dl.totalLength, 10)
        : undefined;
    const isCorruptedLength = rawFileSize !== undefined && rawFileSize > 0 && rawFileSize < 4096;
    const expectedFileSize =
      !isCorruptedLength && rawFileSize && rawFileSize > 0 ? rawFileSize : undefined;

    await state.addDownload(
      urlToDownload,
      sanitizedHeaders,
      dir,
      fileName,
      undefined,
      undefined,
      sourceUrl,
      expectedFileSize
    );
    await state.deleteDownload(gid, false);
  };

  const refreshDownloadAddress = async (
    gid: string,
    newUrl: string,
    extraHeaders?: string[]
  ): Promise<string> => {
    if (isYtdlpGid(gid)) {
      throw new Error('Cannot refresh download address for native yt-dlp sidecar downloads.');
    }
    const trimmed = typeof newUrl === 'string' ? newUrl.trim() : '';
    if (!trimmed || !isSafeHttpUrl(trimmed)) {
      throw new Error('Invalid download URL: only HTTP/HTTPS URLs are supported.');
    }
    if (isLoopbackRangeProxyUrl(trimmed)) {
      throw new Error('Invalid download URL: local range-proxy URLs are not allowed.');
    }

    const state = get();
    const allDownloads = [...state.active, ...state.completed, ...state.failed];
    const dl = allDownloads.find((d) => d.gid === gid);
    if (!dl) {
      throw new Error('Download not found.');
    }
    if (dl.status === 'muxing' || dl.status === 'complete' || dl.status === 'active') {
      throw new Error('Cannot refresh address while download is active, muxing, or complete.');
    }

    const meta = state.downloadMetadata[gid];
    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>(gid);

    const previousUrl = getOriginalNonProxyUrl(dl, meta, cached);
    const previousOrigin = getOriginOrNull(previousUrl);
    const newOrigin = new URL(trimmed).origin;

    const existingHeaders = sanitizeHeaderLines(getActiveHeaders(gid) ?? cached?.headers ?? []);
    const candidateHeaders =
      extraHeaders !== undefined ? sanitizeHeaderLines(extraHeaders) : existingHeaders;

    const isCrossOrigin = previousOrigin !== null && newOrigin !== previousOrigin;
    const shouldStripCredentials =
      extraHeaders === undefined && (isCrossOrigin || previousOrigin === null);
    const scopedHeaders = shouldStripCredentials
      ? stripSensitiveHeaders(candidateHeaders)
      : candidateHeaders;
    const persistedHeaders = stripSensitiveHeaders(scopedHeaders);

    const resolvedNewUrl = await resolveAria2DownloadUrl(trimmed, scopedHeaders);

    if (dl.status === 'paused' || dl.status === 'waiting') {
      const shouldUpdateHeaders =
        shouldStripCredentials ||
        extraHeaders !== undefined ||
        !areHeaderListsEqual(existingHeaders, scopedHeaders);

      // Update headers BEFORE changeUri so a failed header update never points the task
      // at the new origin with old credentials still attached.
      // Note: empirically verified against aria2c — `{ header: [] }` is a no-op, whereas
      // `{ header: '' }` clears all headers and `{ header: [...] }` replaces them atomically.
      if (shouldUpdateHeaders) {
        await aria2Client.changeOption(gid, {
          header: scopedHeaders.length > 0 ? scopedHeaders : '',
        });
      }

      const delUris = (dl.files?.[0]?.uris ?? []).map((u) => u.uri).filter(Boolean);
      await aria2Client.changeUri(gid, 1, delUris, [resolvedNewUrl]);

      if (scopedHeaders.length > 0) {
        setActiveHeaders(gid, scopedHeaders);
      } else {
        deleteActiveHeaders(gid);
      }
      pruneReboundProxyGid(gid);

      const nextMeta: DownloadMetadata = {
        ...meta,
        downloadUrl: trimmed,
      };
      bumpMutationGeneration();
      set((s) => ({
        downloadMetadata: {
          ...s.downloadMetadata,
          [gid]: nextMeta,
        },
      }));

      try {
        await metaStore.set(gid, {
          ...(cached ?? {}),
          downloadUrl: trimmed,
          headers: persistedHeaders,
          ...(cached?.files?.[0]
            ? {
                files: [
                  {
                    ...cached.files[0],
                    uris: [{ status: 'used', uri: resolvedNewUrl }],
                  },
                  ...cached.files.slice(1),
                ],
              }
            : {}),
        });
        await metaStore.save();
      } catch (err) {
        console.warn('Failed to persist refreshed download metadata:', err);
      }

      try {
        await aria2Client.unpause(gid);
      } catch (e) {
        if (!isBenignAria2TransitionError(e)) {
          throw e;
        }
      }
      await get().fetchDownloads();
      return gid;
    }

    // Error / stopped / removed: re-add with resume flags without touching local files or .aria2
    const rawPath = dl.files?.[0]?.path || cached?.path || '';
    const dir = dl.dir || cached?.dir || state.defaultDownloadDir || undefined;
    const out =
      sanitizeOptionalOutName(rawPath) ||
      sanitizeOptionalOutName(meta?.title) ||
      sanitizeOptionalOutName(cached?.title);

    const preservedLimit = meta?.maxDownloadLimit ?? cached?.maxDownloadLimit;
    const proxyOpts = await resolveAria2ProxyOptionsForUrl(resolvedNewUrl);
    const addOptions: Record<string, string | string[]> = {
      continue: 'true',
      'auto-file-renaming': 'false',
      'allow-overwrite': 'false',
      ...(dir ? { dir } : {}),
      ...(out ? { out } : {}),
      ...(scopedHeaders.length > 0 ? { header: scopedHeaders } : {}),
      ...(preservedLimit && preservedLimit !== '0' ? { 'max-download-limit': preservedLimit } : {}),
      ...proxyOpts,
    };

    const newGid = await aria2Client.addUri([resolvedNewUrl], addOptions);

    if (scopedHeaders.length > 0) {
      setActiveHeaders(newGid, scopedHeaders);
    }
    deleteActiveHeaders(gid);
    pruneReboundProxyGid(gid);

    const migratedMeta: DownloadMetadata = {
      ...meta,
      downloadUrl: trimmed,
      ...(meta?.maxDownloadLimit !== undefined || cached?.maxDownloadLimit !== undefined
        ? { maxDownloadLimit: meta?.maxDownloadLimit ?? cached?.maxDownloadLimit }
        : {}),
    };
    bumpMutationGeneration();
    set((s) => {
      const nextDownloadMetadata = { ...s.downloadMetadata };
      delete nextDownloadMetadata[gid];
      nextDownloadMetadata[newGid] = migratedMeta;

      const nextPendingMuxes = (s.pendingMuxes || []).map((m) => {
        const videoMatches = m.videoGid === gid;
        const audioMatches = m.audioGid === gid;
        const tracksMatch =
          (m.audioTracks?.some((t) => t.gid === gid) ?? false) ||
          (m.subtitleTracks?.some((t) => t.gid === gid) ?? false);
        if (!videoMatches && !audioMatches && !tracksMatch) {
          return m;
        }
        return {
          ...m,
          videoGid: videoMatches ? newGid : m.videoGid,
          audioGid: audioMatches ? newGid : m.audioGid,
          ...(m.audioTracks
            ? {
                audioTracks: m.audioTracks.map((t) =>
                  t.gid === gid ? { ...t, gid: newGid } : t
                ),
              }
            : {}),
          ...(m.subtitleTracks
            ? {
                subtitleTracks: m.subtitleTracks.map((t) =>
                  t.gid === gid ? { ...t, gid: newGid } : t
                ),
              }
            : {}),
        };
      });

      return {
        downloadMetadata: nextDownloadMetadata,
        pendingMuxes: nextPendingMuxes,
        selectedDownloadId: s.selectedDownloadId === gid ? newGid : s.selectedDownloadId,
      };
    });

    try {
      await metaStore.set(newGid, {
        ...(cached ?? {}),
        sourceUrl: meta?.sourceUrl ?? cached?.sourceUrl,
        title: meta?.title ?? cached?.title ?? out,
        downloadUrl: trimmed,
        headers: persistedHeaders,
        status: 'waiting',
        ...(meta?.maxDownloadLimit !== undefined || cached?.maxDownloadLimit !== undefined
          ? { maxDownloadLimit: meta?.maxDownloadLimit ?? cached?.maxDownloadLimit }
          : {}),
        ...(dir ? { dir } : {}),
        ...(rawPath ? { path: rawPath } : {}),
        totalLength: cached?.totalLength ?? dl.totalLength,
        completedLength: cached?.completedLength ?? dl.completedLength,
      });
      await metaStore.delete(gid);
      await metaStore.save();
    } catch (err) {
      console.warn('Failed to migrate refreshed download metadata:', err);
    }

    try {
      await aria2Client.removeDownloadResult(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to remove old stopped download result:', e);
      }
    }

    await get().fetchDownloads();
    return newGid;
  };

  const setSpeedLimit = async (bytesPerSecond: string): Promise<void> => {
    await aria2Client.changeGlobalOption({ 'max-overall-download-limit': bytesPerSecond });
  };

  const setDownloadSpeedLimit = async (gid: string, bytesPerSecond: string): Promise<void> => {
    if (isYtdlpGid(gid)) {
      throw new Error('Per-download speed limit is not supported for native yt-dlp sidecar downloads.');
    }
    const trimmed = typeof bytesPerSecond === 'string' ? bytesPerSecond.trim() : '';
    if (!/^\d+$/.test(trimmed)) {
      throw new Error('Invalid speed limit: must be a non-negative integer in bytes/sec.');
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error('Invalid speed limit: must be a non-negative integer in bytes/sec.');
    }
    const normalized = String(parsed);

    await aria2Client.changeOption(gid, { 'max-download-limit': normalized });

    bumpMutationGeneration();
    set((s) => ({
      downloadMetadata: {
        ...s.downloadMetadata,
        [gid]: {
          ...s.downloadMetadata[gid],
          maxDownloadLimit: normalized,
        },
      },
    }));

    const metaStore = await getMetaStore();
    const existing = await metaStore.get<CachedMeta>(gid);
    const dl = [...(get().active || []), ...(get().completed || []), ...(get().failed || [])].find(
      (d) => d.gid === gid
    );
    await metaStore.set(gid, {
      ...(existing ?? {
        totalLength: dl?.totalLength ?? '0',
        completedLength: dl?.completedLength ?? '0',
        addedAt: Date.now(),
      }),
      maxDownloadLimit: normalized,
    });
    await metaStore.save();
  };

  const moveDownloadPosition = async (
    gid: string,
    pos: number,
    how: 'POS_SET' | 'POS_CUR' | 'POS_END'
  ): Promise<number> => {
    if (isYtdlpGid(gid)) {
      throw new Error('Queue reordering is not supported for native yt-dlp sidecar downloads.');
    }
    if (typeof pos !== 'number' || !Number.isFinite(pos)) {
      throw new Error('Invalid queue position: must be a finite number.');
    }
    const newPos = await aria2Client.changePosition(gid, Math.trunc(pos), how);
    await get().fetchDownloads();
    return newPos;
  };

  return {
    pauseDownload,
    resumeDownload,
    pauseAllDownloads,
    resumeAllDownloads,
    redownload,
    refreshDownloadAddress,
    setSpeedLimit,
    setDownloadSpeedLimit,
    moveDownloadPosition,
  };
}
