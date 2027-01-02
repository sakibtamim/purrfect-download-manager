import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from './platform';
import { createId, decodeFilename, isPublicHttpUrl, isSafeHttpUrl } from './utils';
import {
  buildExtractInvokePayload,
  normalizeRangeProxyTarget,
  parsePlaylistOutput,
  parseVideoInfoOutput,
  parseYtdlpProgressLine,
  stripControlChars,
} from './ytdlpParsers';
import {
  DEFAULT_PLAYLIST_MAX_ITEMS,
  DownloadMediaStreamOptions,
  DownloadMediaStreamProgress,
  ExtractPlaylistInfoOptions,
  ExtractVideoInfoOptions,
  MAX_COOKIES_LENGTH,
  MAX_HEADER_FIELD_LENGTH,
  MAX_PLAYLIST_MAX_ITEMS,
  YtDlpPlaylistInfo,
  YtDlpVideoInfo,
} from './ytdlpTypes';

export type {
  DownloadMediaStreamOptions,
  DownloadMediaStreamProgress,
  ExtractPlaylistInfoOptions,
  ExtractVideoInfoOptions,
  ParsedYtdlpProgress,
  RawFormat,
  StreamProtocol,
  YtDlpAudioTrack,
  YtDlpFormat,
  YtDlpPlaylistEntry,
  YtDlpPlaylistInfo,
  YtDlpSubtitleTrack,
  YtDlpVideoInfo,
} from './ytdlpTypes';

export {
  getStreamProtocol,
  groupAudioTracksByLanguage,
  isDirectHttp,
  parseResolutionHeight,
  parseYtdlpProgressLine,
} from './ytdlpParsers';

function assertTauriRuntime(): void {
  if (typeof window !== 'undefined' && !isTauri()) {
    throw new Error('Requires the desktop app.');
  }
}

function createSidecarTaskId(prefix: string): string {
  return createId(prefix);
}

export async function cancelSidecarTask(taskId: string): Promise<boolean> {
  if (!taskId || typeof taskId !== 'string') return false;
  assertTauriRuntime();
  return invoke<boolean>('cancel_sidecar_task', { taskId: taskId.trim() });
}

export async function downloadMediaStream(
  options: DownloadMediaStreamOptions
): Promise<{ code: number; stdout: string; stderr: string; path?: string }> {
  const {
    url,
    outputDir,
    filename,
    formatId,
    rangeProxyTarget,
    headers,
    cookies,
    userAgent,
    referrer,
    subtitleLangs,
    includeAutoSubs,
    embedSubs,
    embedChapters,
    embedThumbnail,
    onProgress,
  } = options;
  const hasRangeProxyTarget = typeof rangeProxyTarget === 'string' && rangeProxyTarget.trim().length > 0;
  const urlValid = hasRangeProxyTarget ? isSafeHttpUrl(url) : isPublicHttpUrl(url);
  if (!urlValid) {
    throw new Error(
      hasRangeProxyTarget
        ? 'Invalid stream URL: only HTTP/HTTPS URLs are supported.'
        : 'Invalid stream URL: only public HTTP/HTTPS URLs are supported.'
    );
  }
  assertTauriRuntime();

  const safeFilename = filename && filename.trim() ? decodeFilename(filename) : undefined;
  const normalizedProxyToken = normalizeRangeProxyTarget(rangeProxyTarget);
  const taskId = options.taskId && options.taskId.trim() ? options.taskId.trim() : createSidecarTaskId('ytdlp');
  const authFields = buildExtractInvokePayload(url, { headers, cookies, userAgent, referrer });

  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<DownloadMediaStreamProgress>('ytdlp-download-progress', (event) => {
      if (event.payload?.taskId !== taskId) return;
      const parsed = event.payload.line ? parseYtdlpProgressLine(event.payload.line) : null;
      if (parsed) {
        onProgress?.({
          ...event.payload,
          ...(parsed.percent !== undefined ? { progress: parsed.percent } : {}),
          ...(parsed.downloadedBytes !== undefined ? { downloadedBytes: parsed.downloadedBytes } : {}),
          ...(parsed.totalBytes !== undefined ? { totalBytes: parsed.totalBytes } : {}),
          ...(parsed.speedBytesPerSec !== undefined ? { speedBytesPerSec: parsed.speedBytesPerSec } : {}),
        });
      } else {
        onProgress?.(event.payload);
      }
    });

    const output = await invoke<{ code: number; stdout: string; stderr: string; path?: string }>('ytdlp_download_media_stream', {
      taskId,
      streamUrl: url.trim(),
      outputDir,
      filename: safeFilename,
      formatId,
      rangeProxyTarget: normalizedProxyToken,
      ...(authFields.cookies ? { cookies: authFields.cookies } : {}),
      ...(authFields.userAgent ? { userAgent: authFields.userAgent } : {}),
      ...(authFields.referrer ? { referrer: authFields.referrer } : {}),
      ...(subtitleLangs && subtitleLangs.length > 0 ? { subtitleLangs } : {}),
      ...(includeAutoSubs ? { includeAutoSubs: true } : {}),
      ...(embedSubs ? { embedSubs: true } : {}),
      ...(embedChapters ? { embedChapters: true } : {}),
      ...(embedThumbnail ? { embedThumbnail: true } : {}),
    });

    if (output.code !== 0) {
      throw new Error(`yt-dlp download failed with code ${output.code}: ${output.stderr}`);
    }

    return {
      code: output.code ?? 0,
      stdout: output.stdout ?? '',
      stderr: output.stderr ?? '',
      ...(output.path ? { path: output.path } : {}),
    };
  } catch (error) {
    console.error('[yt-dlp] downloadMediaStream failed:', error);
    throw error;
  } finally {
    if (unlisten) {
      unlisten();
    }
  }
}

export async function extractPlaylistInfo(
  playlistUrl: string,
  options?: ExtractPlaylistInfoOptions
): Promise<YtDlpPlaylistInfo> {
  if (!isPublicHttpUrl(playlistUrl)) {
    throw new Error('Invalid playlist URL: only public HTTP/HTTPS URLs are supported.');
  }
  assertTauriRuntime();

  const rawMaxItems = options?.maxItems;
  if (rawMaxItems !== undefined) {
    if (typeof rawMaxItems !== 'number' || !Number.isInteger(rawMaxItems)) {
      throw new Error(`Invalid maxItems: must be an integer between 1 and ${MAX_PLAYLIST_MAX_ITEMS}.`);
    }
  }
  const maxItems = rawMaxItems ?? DEFAULT_PLAYLIST_MAX_ITEMS;
  if (maxItems < 1 || maxItems > MAX_PLAYLIST_MAX_ITEMS) {
    throw new Error(`Invalid maxItems: must be an integer between 1 and ${MAX_PLAYLIST_MAX_ITEMS}.`);
  }

  const payload: {
    url: string;
    maxItems: number;
    cookies?: string;
    userAgent?: string;
    referer?: string;
  } = {
    url: playlistUrl.trim(),
    maxItems,
  };

  if (options?.cookies) {
    const cleaned = stripControlChars(options.cookies);
    if (cleaned) payload.cookies = cleaned.slice(0, MAX_COOKIES_LENGTH);
  }
  if (options?.userAgent) {
    const cleaned = stripControlChars(options.userAgent);
    if (cleaned) payload.userAgent = cleaned.slice(0, MAX_HEADER_FIELD_LENGTH);
  }
  if (options?.referer) {
    const cleaned = stripControlChars(options.referer).slice(0, MAX_HEADER_FIELD_LENGTH);
    if (cleaned && isSafeHttpUrl(cleaned)) payload.referer = cleaned;
  }

  const stdout = await invoke<string>('ytdlp_extract_playlist', payload);
  return parsePlaylistOutput(stdout, playlistUrl, maxItems);
}

export const ytdlpClient = {
  /**
   * Extracts direct video stream URLs and metadata from a given URL using yt-dlp.
   */
  async extractVideoInfo(videoUrl: string, options?: ExtractVideoInfoOptions): Promise<YtDlpVideoInfo> {
    if (!isPublicHttpUrl(videoUrl)) {
      throw new Error('Invalid video URL: only public HTTP/HTTPS URLs are supported.');
    }
    assertTauriRuntime();

    try {
      const stdout = await invoke<string>(
        'ytdlp_extract_info',
        buildExtractInvokePayload(videoUrl, options)
      );

      return parseVideoInfoOutput(stdout);
    } catch (error) {
      console.error('[yt-dlp] Extraction failed:', error);
      throw error;
    }
  },
  extractPlaylistInfo,
  downloadMediaStream,
  cancelSidecarTask,
};
