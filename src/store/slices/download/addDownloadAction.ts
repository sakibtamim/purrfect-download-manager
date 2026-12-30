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
import { resolveTargetDownloadDir } from '@/lib/folderRouting';
import { applyFilenameTemplate } from '@/lib/filenameTemplate';
import type {
  AddDownloadOptions,
  AudioDownloadInput,
  DownloadMetadata,
  MuxAudioTrackMeta,
  MuxSubtitleTrackMeta,
  SubtitleDownloadInput,
} from '../../types';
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

const SAFE_SUB_LANG_RE = /^(?!-)[a-zA-Z0-9_-]{1,20}$/;

function getOriginScopedSubtitleHeaders(
  subtitleUrl: string,
  baseUrl: string,
  headers: string[]
): string[] {
  try {
    if (new URL(subtitleUrl).origin === new URL(baseUrl).origin) {
      return headers;
    }
  } catch {
    // Fall through to strip sensitive headers
  }
  return stripSensitiveHeaders(headers);
}

function splitFilenameStem(name: string): string {
  const lastDot = name.lastIndexOf('.');
  return lastDot > 0 ? name.substring(0, lastDot) : name;
}

async function resolveAria2ProxyOptionsForUrl(
  targetUrl: string
): Promise<Record<string, string>> {
  if (!isTauri() || LOOPBACK_RANGE_PROXY_RE.test(targetUrl)) {
    return {};
  }
  const { invoke } = await import('@tauri-apps/api/core');
  const opts = await invoke<Record<string, string> | null>('resolve_aria2_proxy_options', {
    targetUrl,
  });
  return opts && typeof opts === 'object' ? opts : {};
}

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
    addOptions?: AddDownloadOptions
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
    const requestedSubtitles: SubtitleDownloadInput[] = [];
    if (addOptions?.subtitles && addOptions.subtitles.length > 0) {
      for (const sub of addOptions.subtitles) {
        if (!isSafeHttpUrl(sub.url)) {
          throw new Error('Invalid subtitle URL: only HTTP/HTTPS URLs are supported.');
        }
        const safeLang = (sub.lang || '').trim();
        if (!SAFE_SUB_LANG_RE.test(safeLang)) {
          throw new Error(`Invalid subtitle language code: ${sub.lang}`);
        }
        const ext = sub.ext === 'srt' ? 'srt' : 'vtt';
        requestedSubtitles.push({
          ...sub,
          lang: safeLang,
          ext,
          url: sub.url.trim(),
        });
      }
    }
    const subtitleMode = addOptions?.subtitleMode ?? 'sidecar';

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
    const sanitizedFilename = filename ? decodeFilename(filename) : undefined;
    const routedDir = addOptions?.skipAutoRoute
      ? dir?.trim() || get().defaultDownloadDir || ''
      : resolveTargetDownloadDir({
          url: safeSourceUrl || cleanUrl,
          filename: sanitizedFilename,
          explicitDir: dir,
          autoRouteByCategory: get().autoRouteByCategory,
          categoryFolders: get().categoryFolders,
          folderRules: get().folderRules,
          defaultDownloadDir: get().defaultDownloadDir,
        });
    if (routedDir) {
      options['dir'] = routedDir;
    }
    if (checksum) {
      const formatted = formatChecksum(checksum);
      if (formatted) {
        options['checksum'] = formatted;
      }
    }

    let targetDir = routedDir;
    if (!targetDir) {
      try {
        const globalOpts = await aria2Client.getGlobalOption();
        targetDir = globalOpts['dir'] || '';
      } catch (e) {
        console.warn('Failed to get aria2c global dir', e);
      }
    }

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
      const subtitleLangs = requestedSubtitles.map((s) => s.lang);
      const includeAutoSubs = requestedSubtitles.some((s) => Boolean(s.isAuto));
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
        ...(subtitleLangs.length > 0
          ? {
              subtitleLangs,
              includeAutoSubs,
              embedSubs: subtitleMode === 'embed',
            }
          : {}),
        ...(addOptions?.embedChapters ? { embedChapters: true } : {}),
        ...(addOptions?.embedThumbnail ? { embedThumbnail: true } : {}),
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
        const videoProxyOpts = await resolveAria2ProxyOptionsForUrl(proxiedVideoUrl);

        const videoGid = await aria2Client.addUri([proxiedVideoUrl], {
          ...options,
          ...videoProxyOpts,
          out: videoFilename,
        });
        openedGid = videoGid;
        const audioGids: string[] = [];
        try {
          for (let idx = 0; idx < proxiedAudioUrls.length; idx++) {
            const audioProxyOpts = await resolveAria2ProxyOptionsForUrl(proxiedAudioUrls[idx]);
            const aGid = await aria2Client.addUri([proxiedAudioUrls[idx]], {
              ...options,
              ...audioProxyOpts,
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

        const embedSubtitles = subtitleMode === 'embed' ? requestedSubtitles : [];
        const sidecarSubtitles = subtitleMode === 'sidecar' ? requestedSubtitles : [];
        const subtitleTracksMeta: MuxSubtitleTrackMeta[] = [];
        const embedSubtitleUrls: string[] = [];
        const finalStem = splitFilenameStem(finalFilename);

        if (embedSubtitles.length > 0) {
          try {
            for (let idx = 0; idx < embedSubtitles.length; idx++) {
              const sub = embedSubtitles[idx];
              let subFilename = `${finalStem}.sub.${idx}.${sub.lang}.${sub.ext}`;
              if (isTauriEnv) {
                const subRes = await resolveUniqueFilename(subFilename, targetDir, true);
                subFilename = subRes.uniqueName;
                if (subRes.reservationKey) localReservationKeys.push(subRes.reservationKey);
              }
              const subHeaders = getOriginScopedSubtitleHeaders(
                sub.url,
                cleanUrl,
                effectiveHeaders
              );
              const subProxyOpts = await resolveAria2ProxyOptionsForUrl(sub.url);
              const subOpts: Record<string, string | string[]> = {
                'check-certificate': 'true',
                ...(targetDir ? { dir: targetDir } : {}),
                ...(subHeaders.length > 0 ? { header: subHeaders } : {}),
                ...subProxyOpts,
                out: subFilename,
              };
              const subGid = await aria2Client.addUri([sub.url], subOpts);
              const iso = sub.iso639_2 ? toIso639_2(sub.iso639_2) : toIso639_2(sub.lang);
              subtitleTracksMeta.push({
                gid: subGid,
                lang: sub.lang,
                ...(iso !== 'und' ? { language: iso } : {}),
                ...(sub.label ? { label: sub.label } : {}),
                ext: sub.ext,
              });
              embedSubtitleUrls.push(sub.url);
            }
          } catch (subErr) {
            for (const rollbackGid of [
              videoGid,
              ...audioGids,
              ...subtitleTracksMeta.map((s) => s.gid),
            ]) {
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
            throw subErr;
          }
        }

        if (sidecarSubtitles.length > 0) {
          for (const sub of sidecarSubtitles) {
            let subFilename = `${finalStem}.${sub.lang}.${sub.ext}`;
            if (isTauriEnv) {
              const subRes = await resolveUniqueFilename(subFilename, targetDir, true);
              subFilename = subRes.uniqueName;
              if (subRes.reservationKey) localReservationKeys.push(subRes.reservationKey);
            }
            const subHeaders = getOriginScopedSubtitleHeaders(
              sub.url,
              cleanUrl,
              effectiveHeaders
            );
            const subOpts: Record<string, string | string[]> = {
              'check-certificate': 'true',
              ...(targetDir ? { dir: targetDir } : {}),
              ...(subHeaders.length > 0 ? { header: subHeaders } : {}),
              out: subFilename,
            };
            try {
              const subProxyOpts = await resolveAria2ProxyOptionsForUrl(sub.url);
              await aria2Client.addUri([sub.url], { ...subOpts, ...subProxyOpts });
            } catch (subErr) {
              console.warn(`Failed to enqueue sidecar subtitle (${sub.lang}):`, subErr);
            }
          }
        }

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
          for (let idx = 0; idx < subtitleTracksMeta.length; idx++) {
            metaUpdates[subtitleTracksMeta[idx].gid] = {
              sourceUrl: safeSourceUrl,
              title: sanitizedFilename,
              downloadUrl: embedSubtitleUrls[idx],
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
              ...(subtitleTracksMeta.length > 0 ? { subtitleTracks: subtitleTracksMeta } : {}),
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
              ...(subtitleTracksMeta.length > 0
                ? { companionSubtitleTracks: subtitleTracksMeta }
                : {}),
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
            for (let idx = 0; idx < subtitleTracksMeta.length; idx++) {
              const subMeta = subtitleTracksMeta[idx];
              const subHeaders = getOriginScopedSubtitleHeaders(
                embedSubtitleUrls[idx],
                cleanUrl,
                effectiveHeaders
              );
              await metaStore.set(subMeta.gid, {
                sourceUrl: safeSourceUrl,
                downloadUrl: embedSubtitleUrls[idx],
                headers: stripSensitiveHeaders(subHeaders),
                title: sanitizedFilename,
                ...(targetDir ? { dir: targetDir } : {}),
                companionVideoGid: videoGid,
                isCompanionSubtitle: true,
                companionGid: videoGid,
                ...(subMeta.language ? { audioLanguage: subMeta.language } : {}),
                ...(subMeta.label ? { audioLabel: subMeta.label } : {}),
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
        let resolvedHeadUrl = cleanUrl;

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
                resolvedHeadUrl = res.finalUrl || cleanUrl;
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

          if (!dir && !addOptions?.skipAutoRoute) {
            const reRoutedDir = resolveTargetDownloadDir({
              url: safeSourceUrl || resolvedHeadUrl,
              filename: finalFilename,
              autoRouteByCategory: get().autoRouteByCategory,
              categoryFolders: get().categoryFolders,
              folderRules: get().folderRules,
              defaultDownloadDir: get().defaultDownloadDir,
            });
            if (reRoutedDir) {
              targetDir = reRoutedDir;
              options['dir'] = reRoutedDir;
            }
          }
        }

        if (finalFilename) {
          const activeTemplate = get().filenameTemplate;
          if (!addOptions?.skipFilenameTemplate && activeTemplate && activeTemplate.trim()) {
            finalFilename = applyFilenameTemplate(activeTemplate, {
              filename: finalFilename,
              url: resolvedHeadUrl,
              sourceUrl: safeSourceUrl,
            });
          }
          if (isTauri()) {
            const sRes = await resolveUniqueFilename(finalFilename, targetDir, true);
            finalFilename = sRes.uniqueName;
            if (sRes.reservationKey) localReservationKeys.push(sRes.reservationKey);
          }
          options['out'] = finalFilename;
        }
        const proxiedUrl = await resolveAria2DownloadUrl(cleanUrl, effectiveHeaders);
        const singleProxyOpts = await resolveAria2ProxyOptionsForUrl(proxiedUrl);
        const gid = await aria2Client.addUri([proxiedUrl], { ...options, ...singleProxyOpts });
        openedGid = gid;

        if (requestedSubtitles.length > 0) {
          const singleStem = finalFilename
            ? splitFilenameStem(finalFilename)
            : 'download';
          for (const sub of requestedSubtitles) {
            let subFilename = `${singleStem}.${sub.lang}.${sub.ext}`;
            if (isTauri()) {
              const subRes = await resolveUniqueFilename(subFilename, targetDir, true);
              subFilename = subRes.uniqueName;
              if (subRes.reservationKey) localReservationKeys.push(subRes.reservationKey);
            }
            const subHeaders = getOriginScopedSubtitleHeaders(
              sub.url,
              cleanUrl,
              effectiveHeaders
            );
            const subOpts: Record<string, string | string[]> = {
              'check-certificate': 'true',
              ...(targetDir ? { dir: targetDir } : {}),
              ...(subHeaders.length > 0 ? { header: subHeaders } : {}),
              out: subFilename,
            };
            try {
              const subProxyOpts = await resolveAria2ProxyOptionsForUrl(sub.url);
              await aria2Client.addUri([sub.url], { ...subOpts, ...subProxyOpts });
            } catch (subErr) {
              console.warn(`Failed to enqueue sidecar subtitle (${sub.lang}):`, subErr);
            }
          }
        }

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
