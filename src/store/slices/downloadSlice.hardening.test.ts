import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getMetaStore, _resetMetaStoreForTesting, CachedMeta } from './downloadSlice';
import { PendingMux } from '../types';
import { aria2Client } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  MAX_REBOUND_PROXY_GIDS,
  recordReboundProxyGid,
  hasReboundProxyGid,
  getReboundProxyGidCount,
  clearReboundProxyGids,
} from './rangeProxyHelpers';
import {
  createDownloadTestStore,
  EMPTY_GLOBAL_STAT,
  getDeletedPaths,
  installAria2CommandLog,
  makeTask,
  restoreWindow,
  seedMeta,
  setTauriWindow,
  stubDefaultAria2,
} from './downloadSliceTestHarness';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    unminimize: vi.fn().mockResolvedValue(undefined),
    show: vi.fn().mockResolvedValue(undefined),
    setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
    setFocus: vi.fn().mockResolvedValue(undefined),
    requestUserAttention: vi.fn().mockResolvedValue(undefined),
  }),
  UserAttentionType: { Critical: 1, Informational: 2 },
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: vi.fn().mockResolvedValue(true),
  requestPermission: vi.fn().mockResolvedValue('granted'),
  sendNotification: vi.fn(),
}));

describe('Phase 2 security, concurrency, and lifecycle hardening', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(listen).mockResolvedValue(vi.fn());
    stubDefaultAria2();
  });

  afterEach(() => {
    restoreWindow(originalWindow);
    aria2Client.setUseMulticall(true);
  });

  it('removes pendingMuxes by composite identity even after immutable updates in cancelDownload and deleteDownload', async () => {
    const originalMux: PendingMux = {
      videoGid: 'vid-imm-1',
      audioGid: 'aud-imm-1',
      finalFilename: 'Imm.mp4',
      status: 'waiting',
    };

    const useTestStore = createDownloadTestStore({
      pendingMuxes: [originalMux],
      active: [
        makeTask({
          gid: 'vid-imm-1',
          totalLength: '1000',
          completedLength: '200',
          filePath: '/downloads/Imm.video.mp4',
        }),
      ],
    });

    vi.spyOn(aria2Client, 'remove').mockImplementationOnce(async () => {
      useTestStore.setState({
        pendingMuxes: [{ ...originalMux, status: 'muxing', progress: 42 }],
      });
      return 'OK';
    });

    await useTestStore.getState().cancelDownload('vid-imm-1');
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);

    const originalMux2: PendingMux = {
      videoGid: 'vid-imm-2',
      audioGid: 'aud-imm-2',
      finalFilename: 'Imm2.mp4',
      status: 'waiting',
    };
    useTestStore.setState({
      pendingMuxes: [originalMux2],
      active: [
        makeTask({
          gid: 'vid-imm-2',
          totalLength: '1000',
          completedLength: '200',
          filePath: '/downloads/Imm2.video.mp4',
        }),
      ],
    });
    vi.spyOn(aria2Client, 'remove').mockImplementationOnce(async () => {
      useTestStore.setState({
        pendingMuxes: [{ ...originalMux2, status: 'muxing', progress: 77 }],
      });
      return 'OK';
    });

    await useTestStore.getState().deleteDownload('vid-imm-2', false);
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
  });

  it('coalesces concurrent fetchDownloads calls and does not resurrect deleted downloads or clobber metadata', async () => {
    await seedMeta({
      'gid-del': {
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        title: 'deleted.zip',
        path: '/downloads/deleted.zip',
        dir: '/downloads',
        addedAt: 1000,
      },
    });

    let snapshotCall = 0;
    let resolveFirstSnapshot!: () => void;
    const firstSnapshotGate = new Promise<void>((res) => {
      resolveFirstSnapshot = res;
    });

    vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockImplementation(async () => {
      snapshotCall++;
      if (snapshotCall === 1) await firstSnapshotGate;
      return { active: [], waiting: [], stopped: [], stats: { ...EMPTY_GLOBAL_STAT } };
    });

    const useTestStore = createDownloadTestStore();
    const firstFetch = useTestStore.getState().fetchDownloads();
    const deletePromise = useTestStore.getState().deleteDownload('gid-del', false);
    useTestStore.setState((s) => ({
      downloadMetadata: {
        ...s.downloadMetadata,
        'gid-added-concurrently': { title: 'fresh.bin', sourceUrl: 'https://example.com/fresh' },
      },
    }));

    resolveFirstSnapshot();
    await Promise.all([firstFetch, deletePromise]);

    expect(snapshotCall).toBeGreaterThanOrEqual(2);
    expect(snapshotCall).toBeLessThanOrEqual(3);
    expect(useTestStore.getState().completed.some((d) => d.gid === 'gid-del')).toBe(false);
    expect(useTestStore.getState().downloadMetadata['gid-del']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['gid-added-concurrently']).toEqual({
      title: 'fresh.bin',
      sourceUrl: 'https://example.com/fresh',
    });
  });

  it('never probes hardcoded /mnt/WDC240/ path during fetchDownloads', async () => {
    await seedMeta({
      'gid-no-wdc': {
        status: 'complete',
        totalLength: '5000',
        completedLength: '5000',
        title: 'movie.mkv',
        dir: '/downloads',
        addedAt: Date.now(),
      },
    });

    setTauriWindow();
    const checkedPaths: string[] = [];
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'check_downloaded_file_exists') {
        checkedPaths.push((args as { path: string }).path);
        return false;
      }
      return undefined;
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    expect(checkedPaths.some((p) => p.includes('/mnt/WDC240'))).toBe(false);
  });

  it('bounds reboundProxyGids to MAX_REBOUND_PROXY_GIDS (500) and prunes on cancel/delete/clearCompleted', async () => {
    clearReboundProxyGids();
    for (let i = 0; i < MAX_REBOUND_PROXY_GIDS + 25; i++) {
      recordReboundProxyGid(`gid-${i}`);
    }
    expect(getReboundProxyGidCount()).toBe(MAX_REBOUND_PROXY_GIDS);
    expect(hasReboundProxyGid('gid-0')).toBe(false);
    expect(hasReboundProxyGid(`gid-${MAX_REBOUND_PROXY_GIDS + 24}`)).toBe(true);

    const useTestStore = createDownloadTestStore({
      completed: [
        makeTask({
          gid: `gid-${MAX_REBOUND_PROXY_GIDS + 24}`,
          status: 'complete',
          totalLength: '100',
          files: [],
        }),
      ],
    });

    await useTestStore.getState().clearCompletedDownloads();
    expect(hasReboundProxyGid(`gid-${MAX_REBOUND_PROXY_GIDS + 24}`)).toBe(false);

    recordReboundProxyGid('gid-cancel-prune');
    await useTestStore.getState().cancelDownload('gid-cancel-prune');
    expect(hasReboundProxyGid('gid-cancel-prune')).toBe(false);

    recordReboundProxyGid('gid-delete-prune');
    await useTestStore.getState().deleteDownload('gid-delete-prune', false);
    expect(hasReboundProxyGid('gid-delete-prune')).toBe(false);
  });

  it('rejects non-HTTP(S) URLs, sanitizes headers, and rolls back video + prior audio GIDs if a track addUri fails', async () => {
    const useTestStore = createDownloadTestStore();

    await expect(
      useTestStore.getState().addDownload('javascript:alert(1)', [], '/downloads', 'bad.mp4')
    ).rejects.toThrow(/HTTP\/HTTPS/i);

    let addCount = 0;
    let firstHeaders: string[] = [];
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      addCount++;
      if (addCount === 1) {
        firstHeaders = (options as { header?: string[] }).header || [];
        return 'vid-rollback';
      }
      if (addCount === 2) return 'aud-rollback-0';
      throw new Error('RPC failure on track 2');
    });

    const cmdLog = installAria2CommandLog();

    await expect(
      useTestStore.getState().addDownload(
        'https://cdn.example.com/v.mp4',
        ['User-Agent: CleanAgent\r\n', 'Host: evil.com', 'Connection: close'],
        '/downloads',
        'Film.mp4',
        undefined,
        undefined,
        'https://example.com/watch',
        1000,
        [
          { url: 'https://cdn.example.com/a0.m4a', language: 'eng', label: 'English', isDefault: true },
          { url: 'https://cdn.example.com/a1.m4a', language: 'hin', label: 'Hindi', isDefault: false },
        ]
      )
    ).rejects.toThrow('RPC failure on track 2');

    expect({
      sanitizedHeaders: firstHeaders,
      removed: cmdLog.opsFor('remove'),
      removedResults: cmdLog.opsFor('removeDownloadResult'),
    }).toEqual({
      sanitizedHeaders: ['User-Agent: CleanAgent'],
      removed: ['vid-rollback', 'aud-rollback-0'],
      removedResults: ['vid-rollback', 'aud-rollback-0'],
    });
  });

  it('does not delete unrelated .video.* or .audio.* sibling files when deleting a non-muxed download', async () => {
    const useTestStore = createDownloadTestStore({
      completed: [
        makeTask({
          gid: 'plain-mp4',
          status: 'complete',
          totalLength: '5000',
          filePath: '/downloads/Movie.mp4',
        }),
      ],
    });

    setTauriWindow();
    await useTestStore.getState().deleteDownload('plain-mp4', true);

    const deletedPaths = getDeletedPaths();
    expect(deletedPaths).toContain('/downloads/Movie.mp4');
    expect(deletedPaths).toContain('/downloads/Movie.mp4.aria2');
    expect(deletedPaths).not.toContain('/downloads/Movie.video.mp4');
    expect(deletedPaths).not.toContain('/downloads/Movie.audio.m4a');
  });

  it('reserves filenames across concurrent addDownload calls in Tauri mode to prevent output collisions', async () => {
    await getMetaStore();
    setTauriWindow();

    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === 'check_downloaded_file_exists' ? false : undefined
    );

    const outNames: string[] = [];
    let addSeq = 0;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      addSeq++;
      outNames.push((options as { out?: string }).out || '');
      return `gid-conc-${addSeq}`;
    });

    const useTestStore = createDownloadTestStore();
    await Promise.all([
      useTestStore.getState().addDownload('https://example.com/file.zip', [], '/downloads', 'file.zip'),
      useTestStore.getState().addDownload('https://example.com/file.zip', [], '/downloads', 'file.zip'),
    ]);

    expect(outNames.sort()).toEqual(['file (1).zip', 'file.zip']);
  });

  it('persists dir in metaStore on addDownload for both single and multi-track downloads', async () => {
    const metaStore = await getMetaStore();
    let seq = 0;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async () => `gid-dir-${++seq}`);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().addDownload(
      'https://cdn.example.com/custom.zip',
      [],
      '/mnt/ExternalDrive/CustomDownloads',
      'custom.zip'
    );
    expect((await metaStore.get<CachedMeta>('gid-dir-1'))?.dir).toBe(
      '/mnt/ExternalDrive/CustomDownloads'
    );

    await useTestStore.getState().addDownload(
      'https://cdn.example.com/video.mp4',
      [],
      '/mnt/ExternalDrive/Videos',
      'CustomVideo.mp4',
      'https://cdn.example.com/audio.m4a',
      undefined,
      'https://www.youtube.com/watch?v=customdir'
    );
    expect((await metaStore.get<CachedMeta>('gid-dir-2'))?.dir).toBe('/mnt/ExternalDrive/Videos');
    expect((await metaStore.get<CachedMeta>('gid-dir-3'))?.dir).toBe('/mnt/ExternalDrive/Videos');
  });

  it('YouTube redownload stages replaceGid and preserves the original entry when cancelled', async () => {
    const metaStore = await seedMeta({
      'yt-old-gid': {
        status: 'complete',
        totalLength: '10000',
        completedLength: '10000',
        title: 'Clip.mp4',
        path: '/downloads/Clip.mp4',
        dir: '/downloads',
        sourceUrl: 'https://www.youtube.com/watch?v=keepme',
        downloadUrl: 'https://rr1.googlevideo.com/videoplayback?itag=18',
        addedAt: 1000,
      },
    });

    const { ytdlpClient } = await import('@/lib/ytdlpClient');
    vi.spyOn(ytdlpClient, 'extractVideoInfo').mockResolvedValue({
      title: 'Clip',
      thumbnail: '',
      url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
      fileSize: 10000,
      duration: 60,
      ext: 'mp4',
      formats: [
        {
          format_id: '18',
          ext: 'mp4',
          resolution: '640x360',
          fileSize: 10000,
          url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
        },
      ],
    });

    const useTestStore = createDownloadTestStore({
      completed: [
        makeTask({
          gid: 'yt-old-gid',
          status: 'complete',
          totalLength: '10000',
          filePath: '/downloads/Clip.mp4',
        }),
      ],
      downloadMetadata: {
        'yt-old-gid': { sourceUrl: 'https://www.youtube.com/watch?v=keepme', title: 'Clip.mp4' },
      },
    });

    await useTestStore.getState().redownload('yt-old-gid');
    expect(useTestStore.getState().stagedDownload?.replaceGid).toBe('yt-old-gid');
    expect(useTestStore.getState().completed.some((d) => d.gid === 'yt-old-gid')).toBe(true);
    expect(await metaStore.get('yt-old-gid')).not.toBeNull();

    await useTestStore.getState().clearStagedDownload();
    expect(useTestStore.getState().stagedDownload).toBeNull();
    expect(useTestStore.getState().completed.some((d) => d.gid === 'yt-old-gid')).toBe(true);
    expect(await metaStore.get('yt-old-gid')).not.toBeNull();
  });
});
