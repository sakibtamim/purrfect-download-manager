import { aria2Client } from '@/lib/aria2Client';
import { fetchPublicUrl, isTauri, openProgressWindow } from '@/lib/platform';
import {
  formatChecksum,
  decodeFilename,
  parseContentDispositionFilename,
  isManifestUrl,
  isSafeHttpUrl,
  isPublicHttpUrl,
  isYouTubePageUrl,
  sanitizeHeaderLines,
  type DetectedChecksum,
} from '@/lib/utils';
import { calculateOptimalSplit } from '@/lib/networkOptimizer';
import { toIso639_2 } from '@/lib/audioLanguages';
import type { AudioDownloadInput, DownloadMetadata, MuxAudioTrackMeta } from '../../types';
import {
  LOOPBACK_RANGE_PROXY_RE,
  isGooglevideoUrl,
  resolveAria2DownloadUrl,
} from '../rangeProxyHelpers';
import { stripSensitiveHeaders, setActiveHeaders, parseSafeInt } from '../downloadMetaCache';
import {
  HEAD_REQUEST_TIMEOUT_MS,
  createYtdlpTaskId,
  getMetaStore,
  isBenignAria2TransitionError,
  type DownloadSliceContext,
} from './runtimeState';
import { makeYtdlpGid, startYtdlpSidecarDownload } from './ytdlpLifecycle';

export function createAddDownloadAction(ctx: DownloadSliceContext) {
  const { set, get, bumpMutationGeneration, reservedFilenames, resolveUniqueFilename } = ctx;

  return async (
    url: string,
    headers: string[] = [],
    dir?: string,
    filename?: string,
    audioUrl?: string,
    checksum?: DetectedChecksum | string,
    sourceUrl?: string,
    fileSize?: number,
    audioTracks?: AudioDownloadInput[],
    addOptions?: {
      skipProgressWindow?: boolean;
      formatId?: string;
      streamProtocol?: 'http' | 'hls' | 'dash';
    }
  ): Promise<void> => {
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

    let resolvedFileSize = fileSize;
    const { split, maxConnectionPerServer, minSplitSize } = calculateOptimalSplit({
      fileSize: resolvedFileSize,
      url: cleanUrl,
      sourceUrl: safeSourceUrl,
      userSetting: get().splitConnections,
      dynamicEnabled: get().dynamicConnections,
    });

    const isMediaStream = Boolean(
      isGooglevideoUrl(cleanUrl) ||
        (safeSourceUrl && isYouTubePageUrl(safeSourceUrl)) ||
        isYouTubePageUrl(cleanUrl)
    );

    const isManifestStream =
      isManifestUrl(cleanUrl) ||
      addOptions?.streamProtocol === 'hls' ||
      addOptions?.streamProtocol === 'dash';

    const effectiveHeaders = sanitizeHeaderLines(headers);
    const hasUserAgent = effectiveHeaders.some((h) => h.toLowerCase().startsWith('user-agent:'));
    if ((isMediaStream || isManifestStream) && !hasUserAgent) {
      effectiveHeaders.push(
        'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36'
      );
    }

    const options: Record<string, string | string[]> = {
      'check-certificate': 'true',
      split: String(split),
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
    if (isManifestStream) {
      let manifestFilename = sanitizedFilename;
      if (manifestFilename && isTauri()) {
        const mRes = await resolveUniqueFilename(manifestFilename, targetDir, true);
        manifestFilename = mRes.uniqueName;
        if (mRes.reservationKey) {
          reservedFilenames.delete(mRes.reservationKey);
        }
      }
      const ytdlpGid = makeYtdlpGid(createYtdlpTaskId());
      await startYtdlpSidecarDownload({
        ctx,
        gid: ytdlpGid,
        url: cleanUrl,
        sourceUrl: safeSourceUrl,
        outputDir: targetDir || '',
        filename: manifestFilename,
        formatId: addOptions?.formatId,
        headers: effectiveHeaders,
        fileSize: resolvedFileSize,
        addedAt: Date.now(),
      });
      if (
        !addOptions?.skipProgressWindow &&
        get().autoOpenProgressWindow !== false &&
        isTauri()
      ) {
        openProgressWindow(ytdlpGid).catch((err) => {
          console.warn('Failed to open progress window:', err);
        });
      }
      await get().fetchDownloads();
      return;
    }

    const normalizedAudioInputs: AudioDownloadInput[] =
      audioTracks && audioTracks.length > 0
        ? audioTracks
        : audioUrl
          ? [{ url: audioUrl.trim(), ext: 'm4a', isDefault: true }]
          : [];

    const localReservationKeys: string[] = [];
    let openedGid: string | null = null;
    try {
      if (normalizedAudioInputs.length > 0 && sanitizedFilename) {
        // agyis: no-mutant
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
          normalizedAudioInputs.map((track) =>
            resolveAria2DownloadUrl(track.url.trim(), effectiveHeaders)
          )
        );

        const videoGid = await aria2Client.addUri([proxiedVideoUrl], {
          ...options,
          out: videoFilename,
        });
        openedGid = videoGid;
        const audioGids: string[] = [];
        try {
          for (let idx = 0; idx < proxiedAudioUrls.length; idx++) {
            const aGid = await aria2Client.addUri([proxiedAudioUrls[idx]], {
              ...options,
              out: audioFilenames[idx],
            });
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
        const safeVideoDownloadUrl =
          cleanUrl && !LOOPBACK_RANGE_PROXY_RE.test(cleanUrl) ? cleanUrl : undefined;
        if (safeSourceUrl || sanitizedFilename) {
          // agyis: no-mutant
          metaUpdates[videoGid] = {
            sourceUrl: safeSourceUrl,
            title: sanitizedFilename,
            ...(safeVideoDownloadUrl ? { downloadUrl: safeVideoDownloadUrl } : {}),
          };
          for (let idx = 0; idx < audioGids.length; idx++) {
            const trackUrl = normalizedAudioInputs[idx].url.trim();
            const safeTrackUrl =
              trackUrl && !LOOPBACK_RANGE_PROXY_RE.test(trackUrl) ? trackUrl : undefined;
            metaUpdates[audioGids[idx]] = {
              sourceUrl: safeSourceUrl,
              title: sanitizedFilename,
              ...(safeTrackUrl ? { downloadUrl: safeTrackUrl } : {}),
            };
          }
        }

        bumpMutationGeneration();
        set((state) => ({
          downloadMetadata: { ...state.downloadMetadata, ...metaUpdates },
          pendingMuxes: [
            ...(state.pendingMuxes || []),
            {
              videoGid,
              audioGid: primaryAudioGid,
              audioTracks: audioTracksMeta,
              finalFilename: finalFilename,
              status: 'waiting',
            },
          ],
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
              addedAt: now,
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
                addedAt: now,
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
            const headController =
              typeof AbortController !== 'undefined' ? new AbortController() : undefined;
            const headTimeout = setTimeout(
              () => headController?.abort(),
              HEAD_REQUEST_TIMEOUT_MS
            );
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
                      dynamicEnabled: get().dynamicConnections,
                    });
                    options['split'] = String(recomputed.split);
                    options['max-connection-per-server'] = String(
                      recomputed.maxConnectionPerServer
                    );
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
        openedGid = gid;

        if (effectiveHeaders.length > 0) {
          setActiveHeaders(gid, effectiveHeaders);
        }

        const safeSingleDownloadUrl =
          cleanUrl && !LOOPBACK_RANGE_PROXY_RE.test(cleanUrl) ? cleanUrl : undefined;
        if (safeSourceUrl || finalFilename || isGooglevideoUrl(cleanUrl) || targetDir) {
          bumpMutationGeneration();
          set((state) => ({
            downloadMetadata: {
              ...state.downloadMetadata,
              [gid]: {
                sourceUrl: safeSourceUrl,
                title: finalFilename,
                ...(safeSingleDownloadUrl ? { downloadUrl: safeSingleDownloadUrl } : {}),
              },
            },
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
              addedAt: Date.now(),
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

    if (
      openedGid &&
      !addOptions?.skipProgressWindow &&
      get().autoOpenProgressWindow !== false &&
      isTauri()
    ) {
      openProgressWindow(openedGid).catch((err) => {
        console.warn('Failed to open progress window:', err);
      });
    }

    await get().fetchDownloads();
  };
}
