import type { Aria2Download } from '@/lib/aria2Client';
import { ytdlpClient } from '@/lib/ytdlpClient';
import type { CachedMeta } from '../muxRunner';
import { getActiveHeaders, setActiveHeaders, stripSensitiveHeaders } from '../downloadMetaCache';
import {
  YTDLP_GID_PREFIX,
  activeYtdlpDownloads,
  bumpYtdlpRunToken,
  extractYtdlpTaskId,
  getMetaStore,
  isCurrentYtdlpRunToken,
  setActiveYtdlpDownload,
  type DownloadSliceContext,
} from './runtimeState';

const PROGRESS_FLUSH_INTERVAL_MS = 250;

export interface StartYtdlpSidecarParams {
  ctx: DownloadSliceContext;
  gid: string;
  url: string;
  sourceUrl?: string;
  outputDir: string;
  filename?: string;
  formatId?: string;
  headers: string[];
  fileSize?: number;
  addedAt: number;
  subtitleLangs?: string[];
  includeAutoSubs?: boolean;
  embedSubs?: boolean;
  embedChapters?: boolean;
  embedThumbnail?: boolean;
}

export async function startYtdlpSidecarDownload(params: StartYtdlpSidecarParams): Promise<void> {
  const {
    ctx,
    gid,
    url,
    sourceUrl,
    outputDir,
    filename,
    formatId,
    headers,
    fileSize,
    addedAt,
    subtitleLangs,
    includeAutoSubs,
    embedSubs,
    embedChapters,
    embedThumbnail,
  } = params;
  const { set, get, bumpMutationGeneration } = ctx;
  const taskId = extractYtdlpTaskId(gid);
  const normDir = outputDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const initialPath = filename ? (normDir ? `${normDir}/${filename}` : filename) : '';
  const effectiveHeaders = headers.length > 0 ? headers : getActiveHeaders(gid) ?? [];

  if (effectiveHeaders.length > 0) {
    setActiveHeaders(gid, effectiveHeaders);
  }
  const runToken = bumpYtdlpRunToken(gid);

  const initialDl: Aria2Download = {
    gid,
    status: 'active',
    totalLength: fileSize && fileSize > 0 ? String(fileSize) : '0',
    completedLength: '0',
    downloadSpeed: '0',
    dir: outputDir,
    files: [
      {
        path: initialPath,
        length: fileSize && fileSize > 0 ? String(fileSize) : '0',
        completedLength: '0',
        uris: [{ status: 'used', uri: url }],
      },
    ],
    addedAt,
  };
  setActiveYtdlpDownload(gid, initialDl);

  const persistedMeta: CachedMeta = {
    engine: 'ytdlp',
    status: 'active',
    sourceUrl,
    downloadUrl: url,
    formatId,
    ...(subtitleLangs && subtitleLangs.length > 0 ? { subtitleLangs } : {}),
    ...(includeAutoSubs ? { includeAutoSubs: true } : {}),
    ...(embedSubs ? { embedSubs: true } : {}),
    ...(embedChapters ? { embedChapters: true } : {}),
    ...(embedThumbnail ? { embedThumbnail: true } : {}),
    outputDir,
    filename,
    title: filename,
    dir: outputDir,
    path: initialPath || undefined,
    headers: stripSensitiveHeaders(effectiveHeaders),
    totalLength: initialDl.totalLength,
    completedLength: '0',
    downloadSpeed: '0',
    addedAt,
    files: initialDl.files,
  };

  bumpMutationGeneration();
  set((state) => ({
    downloadMetadata: {
      ...state.downloadMetadata,
      [gid]: {
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(filename ? { title: filename } : {}),
        downloadUrl: url,
      },
    },
    active: [
      initialDl,
      ...(state.active || []).filter((d) => d.gid !== gid),
    ],
    failed: (state.failed || []).filter((d) => d.gid !== gid),
  }));

  try {
    const metaStore = await getMetaStore();
    await metaStore.set(gid, persistedMeta);
    await metaStore.save();
  } catch (err) {
    console.warn('Failed to persist ytdlp download metadata:', err);
  }

  if (!isCurrentYtdlpRunToken(gid, runToken)) {
    return;
  }

  let lastFlushMs = 0;

  void ytdlpClient
    .downloadMediaStream({
      taskId,
      url,
      outputDir,
      filename,
      formatId,
      headers: effectiveHeaders,
      subtitleLangs,
      includeAutoSubs,
      embedSubs,
      embedChapters,
      embedThumbnail,
      onProgress: (p) => {
        if (!isCurrentYtdlpRunToken(gid, runToken)) return;
        const current = activeYtdlpDownloads.get(gid);
        if (!current || current.status !== 'active') return;
        const nextTotal =
          p.totalBytes !== undefined && p.totalBytes > 0
            ? String(p.totalBytes)
            : current.totalLength;
        const nextDone =
          p.downloadedBytes !== undefined && p.downloadedBytes >= 0
            ? String(p.downloadedBytes)
            : current.completedLength;
        const nextSpeed =
          p.speedBytesPerSec !== undefined && p.speedBytesPerSec >= 0
            ? String(p.speedBytesPerSec)
            : current.downloadSpeed;

        const updated: Aria2Download = {
          ...current,
          totalLength: nextTotal,
          completedLength: nextDone,
          downloadSpeed: nextSpeed,
          files: current.files.map((f, idx) =>
            idx === 0 ? { ...f, length: nextTotal, completedLength: nextDone } : f
          ),
        };
        setActiveYtdlpDownload(gid, updated);

        const now = Date.now();
        if (now - lastFlushMs >= PROGRESS_FLUSH_INTERVAL_MS) {
          lastFlushMs = now;
          set((state) => ({
            active: (state.active || []).map((d) => (d.gid === gid ? updated : d)),
          }));
        }
      },
    })
    .then(async (result) => {
      if (!isCurrentYtdlpRunToken(gid, runToken)) {
        return;
      }
      const current = activeYtdlpDownloads.get(gid) || initialDl;
      const finalPath = result.path || current.files?.[0]?.path || initialPath;
      const completedLength =
        current.totalLength !== '0' ? current.totalLength : current.completedLength;
      const completedDl: Aria2Download = {
        ...current,
        status: 'complete',
        downloadSpeed: '0',
        completedLength,
        totalLength: completedLength,
        files: [
          {
            path: finalPath,
            length: completedLength,
            completedLength,
            uris: [{ status: 'used', uri: url }],
          },
        ],
      };
      setActiveYtdlpDownload(gid, completedDl);
      try {
        const metaStore = await getMetaStore();
        const existing = await metaStore.get<CachedMeta>(gid);
        await metaStore.set(gid, {
          ...(existing ?? persistedMeta),
          engine: 'ytdlp',
          status: 'complete',
          path: finalPath || undefined,
          totalLength: completedLength,
          completedLength,
          downloadSpeed: '0',
          files: completedDl.files,
        });
        await metaStore.save();
      } catch (err) {
        console.warn('Failed to persist completed ytdlp metadata:', err);
      }
      await get().fetchDownloads();
    })
    .catch(async (err) => {
      if (!isCurrentYtdlpRunToken(gid, runToken)) {
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.toLowerCase().includes('cancelled')) {
        const current = activeYtdlpDownloads.get(gid) || initialDl;
        const pausedDl: Aria2Download = {
          ...current,
          status: 'paused',
          downloadSpeed: '0',
        };
        setActiveYtdlpDownload(gid, pausedDl);
        try {
          const metaStore = await getMetaStore();
          const existing = await metaStore.get<CachedMeta>(gid);
          await metaStore.set(gid, {
            ...(existing ?? persistedMeta),
            engine: 'ytdlp',
            status: 'paused',
            downloadSpeed: '0',
            totalLength: pausedDl.totalLength,
            completedLength: pausedDl.completedLength,
          });
          await metaStore.save();
        } catch (metaErr) {
          console.warn('Failed to persist paused ytdlp metadata:', metaErr);
        }
        await get().fetchDownloads();
        return;
      }

      const current = activeYtdlpDownloads.get(gid) || initialDl;
      const failedDl: Aria2Download = {
        ...current,
        status: 'error',
        downloadSpeed: '0',
        errorMessage: errMsg,
      };
      setActiveYtdlpDownload(gid, failedDl);
      try {
        const metaStore = await getMetaStore();
        const existing = await metaStore.get<CachedMeta>(gid);
        await metaStore.set(gid, {
          ...(existing ?? persistedMeta),
          engine: 'ytdlp',
          status: 'error',
          downloadSpeed: '0',
          totalLength: failedDl.totalLength,
          completedLength: failedDl.completedLength,
        });
        await metaStore.save();
      } catch (metaErr) {
        console.warn('Failed to persist failed ytdlp metadata:', metaErr);
      }
      await get().fetchDownloads();
    });
}

export function makeYtdlpGid(taskId: string): string {
  return `${YTDLP_GID_PREFIX}${taskId}`;
}
