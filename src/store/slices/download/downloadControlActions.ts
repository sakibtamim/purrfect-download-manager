import { aria2Client } from '@/lib/aria2Client';
import {
  decodeFilename,
  isSafeHttpUrl,
  isYouTubePageUrl,
  sanitizeHeaderLines,
} from '@/lib/utils';
import { type CachedMeta, getMuxAudioGids } from '../muxRunner';
import { LOOPBACK_RANGE_PROXY_RE, rebindStaleProxyUri } from '../rangeProxyHelpers';
import { getActiveHeaders } from '../downloadMetaCache';
import {
  getMetaStore,
  isBenignAria2TransitionError,
  isCompanionAudioAlreadyFinished,
  type DownloadSliceContext,
} from './runtimeState';

export function createDownloadControlActions(ctx: DownloadSliceContext) {
  const { get } = ctx;

  const pauseDownload = async (gid: string): Promise<void> => {
    const pendingMuxes = get().pendingMuxes || [];
    const mux = pendingMuxes.find((m) => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
    try {
      await aria2Client.pause(gid);
    } catch (e) {
      if (!isBenignAria2TransitionError(e)) {
        console.warn('Failed to pause video download', e);
      }
    }
    if (mux) {
      const companionAudioGids = getMuxAudioGids(mux).filter((aGid) => aGid !== gid);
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
    const pendingMuxes = get().pendingMuxes || [];
    const mux = pendingMuxes.find((m) => m.videoGid === gid || getMuxAudioGids(m).includes(gid));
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
      const companionAudioGids = getMuxAudioGids(mux).filter((aGid) => aGid !== gid);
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
      for (const aGid of getMuxAudioGids(mux)) {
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
      (u) => u.uri && !u.uri.includes('undefined') && !LOOPBACK_RANGE_PROXY_RE.test(u.uri)
    )?.uri;
    const nonProxyCachedUri = cached?.files?.[0]?.uris?.find(
      (u) => u.uri && !u.uri.includes('undefined') && !LOOPBACK_RANGE_PROXY_RE.test(u.uri)
    )?.uri;
    const cachedDownloadUrl =
      cached?.downloadUrl && !LOOPBACK_RANGE_PROXY_RE.test(cached.downloadUrl)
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

  const setSpeedLimit = async (bytesPerSecond: string): Promise<void> => {
    await aria2Client.changeGlobalOption({ 'max-overall-download-limit': bytesPerSecond });
  };

  return {
    pauseDownload,
    resumeDownload,
    pauseAllDownloads,
    resumeAllDownloads,
    redownload,
    setSpeedLimit,
  };
}
