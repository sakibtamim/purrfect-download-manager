import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getMetaStore, _resetMetaStoreForTesting, CachedMeta } from './downloadSlice';
import { aria2Client, Aria2Download } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import { isPermissionGranted, sendNotification } from '@tauri-apps/plugin-notification';
import { getActiveHeaders } from './downloadMetaCache';
import {
  createDownloadTestStore,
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

describe('Persistent completed download rehydration across app restarts', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    vi.mocked(sendNotification).mockClear();
    stubDefaultAria2();
  });

  afterEach(() => {
    restoreWindow(originalWindow);
    aria2Client.setUseMulticall(true);
  });

  it('rehydrates completed downloads from metaStore when aria2Client.tellStopped returns []', async () => {
    await seedMeta({
      'persisted-gid-1': {
        status: 'complete',
        totalLength: '10485760',
        completedLength: '10485760',
        title: 'archive.tar.gz',
        path: '/downloads/archive.tar.gz',
        dir: '/downloads',
        sourceUrl: 'https://example.com/archive.tar.gz',
        addedAt: 1700000000000,
        files: [
          {
            path: '/downloads/archive.tar.gz',
            length: '10485760',
            completedLength: '10485760',
            uris: [{ status: 'used', uri: 'https://example.com/archive.tar.gz' }],
          },
        ],
      },
      'incomplete-gid-2': {
        status: 'active',
        totalLength: '10000',
        completedLength: '5000',
        title: 'incomplete.iso',
        path: '/downloads/incomplete.iso',
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      gid: 'persisted-gid-1',
      status: 'complete',
      totalLength: '10485760',
      completedLength: '10485760',
      downloadSpeed: '0',
      dir: '/downloads',
      addedAt: 1700000000000,
    });
    expect(completed[0].files[0].path).toBe('/downloads/archive.tar.gz');

    const meta = useTestStore.getState().downloadMetadata['persisted-gid-1'];
    expect(meta?.title).toBe('archive.tar.gz');
    expect(meta?.sourceUrl).toBe('https://example.com/archive.tar.gz');
    expect(useTestStore.getState().active).toEqual([]);
    expect(useTestStore.getState().downloadMetadata['incomplete-gid-2']).toBeUndefined();
  });

  it('rehydrates completed downloads matching totalLength === completedLength when status field was omitted', async () => {
    await seedMeta({
      'legacy-gid-1': {
        totalLength: '5000',
        completedLength: '5000',
        title: 'legacy.bin',
        path: '/downloads/legacy.bin',
        dir: '/downloads',
        addedAt: 1700000001000,
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(1);
    expect(completed[0].gid).toBe('legacy-gid-1');
    expect(completed[0].status).toBe('complete');
    expect(completed[0].files[0].path).toBe('/downloads/legacy.bin');
  });

  it('preserves both live aria2 completed downloads and persisted rehydrated downloads without duplicates', async () => {
    await seedMeta({
      'persisted-gid-1': {
        status: 'complete',
        totalLength: '2000',
        completedLength: '2000',
        title: 'persisted.pdf',
        path: '/downloads/persisted.pdf',
        dir: '/downloads',
        addedAt: 1000,
      },
      'live-gid-2': {
        status: 'complete',
        totalLength: '4000',
        completedLength: '4000',
        title: 'live.pdf',
        path: '/downloads/live.pdf',
        dir: '/downloads',
        addedAt: 2000,
      },
    });

    const liveDl = makeTask({
      gid: 'live-gid-2',
      status: 'complete',
      totalLength: '4000',
      filePath: '/downloads/live.pdf',
      addedAt: 2000,
    });
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([liveDl]);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(2);
    const gids = completed.map((d) => d.gid);
    expect(gids).toEqual(['live-gid-2', 'persisted-gid-1']);
    expect(new Set(gids).size).toBe(2);
  });

  it('successfully deletes a rehydrated download and removes it from metaStore', async () => {
    const metaStore = await seedMeta({
      'to-delete-gid': {
        status: 'complete',
        totalLength: '8000',
        completedLength: '8000',
        title: 'remove-me.iso',
        path: '/downloads/remove-me.iso',
        dir: '/downloads',
        addedAt: 1500,
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    expect(useTestStore.getState().completed.map((d) => d.gid)).toEqual(['to-delete-gid']);

    setTauriWindow();
    await useTestStore.getState().deleteDownload('to-delete-gid', true);

    expect(invoke).toHaveBeenCalledWith('delete_downloaded_file', {
      path: '/downloads/remove-me.iso',
      customDir: '/downloads',
    });
    expect(await metaStore.get('to-delete-gid')).toBeNull();
    expect(useTestStore.getState().completed).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['to-delete-gid']).toBeUndefined();
  });

  it('persists status: complete, dir, files, path, and title to metaStore when a live download completes', async () => {
    const completedAria2Task: Aria2Download = {
      gid: 'live-task-1',
      status: 'complete',
      totalLength: '123456',
      completedLength: '123456',
      downloadSpeed: '0',
      dir: '/media/downloads',
      files: [
        {
          path: '/media/downloads/song.flac',
          length: '123456',
          completedLength: '123456',
          uris: [{ status: 'used', uri: 'https://example.com/song.flac' }],
        },
      ],
    };
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([completedAria2Task]);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>('live-task-1');
    expect(cached).toMatchObject({
      status: 'complete',
      dir: '/media/downloads',
      path: '/media/downloads/song.flac',
      title: 'song.flac',
    });
    expect(cached?.files).toHaveLength(1);
    expect(cached?.files?.[0].path).toBe('/media/downloads/song.flac');
  });

  it('retains completed downloads in metaStore with fileMissing: true when file does not exist on disk in Tauri environment', async () => {
    const metaStore = await seedMeta({
      'missing-1': {
        status: 'complete',
        totalLength: '10000000',
        completedLength: '10000000',
        title: 'deleted-movie.mp4',
        path: '/downloads/deleted-movie.mp4',
        dir: '/downloads',
        sourceUrl: 'https://example.com/deleted-movie.mp4',
      },
      'existing-1': {
        status: 'complete',
        totalLength: '20000000',
        completedLength: '20000000',
        title: 'real-movie.mp4',
        path: '/downloads/real-movie.mp4',
        dir: '/downloads',
        sourceUrl: 'https://example.com/real-movie.mp4',
      },
    });

    setTauriWindow();
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'check_downloaded_file_exists') {
        return (args as { path: string }).path.includes('real-movie.mp4');
      }
      return undefined;
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(2);
    expect(completed.find((d) => d.gid === 'missing-1')?.fileMissing).toBe(true);
    expect(completed.find((d) => d.gid === 'existing-1')?.fileMissing).toBe(false);

    const cachedMissing = await metaStore.get<{ fileMissing?: boolean }>('missing-1');
    expect(cachedMissing?.fileMissing).toBe(true);

    const addSpy = vi.spyOn(aria2Client, 'addDownloadGuarded').mockResolvedValue('new-gid-99');
    await useTestStore.getState().redownload('missing-1');
    expect(addSpy).toHaveBeenCalled();
    expect(await metaStore.get('missing-1')).toBeNull();
  });

  it('rehydrates cancelled downloads into the failed list with status removed across app restarts', async () => {
    await seedMeta({
      'cancelled-gid-1': {
        status: 'removed',
        totalLength: '50000',
        completedLength: '12000',
        title: 'cancelled-installer.exe',
        sourceUrl: 'https://example.com/cancelled.exe',
        addedAt: 1600000000000,
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const failed = useTestStore.getState().failed;
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      gid: 'cancelled-gid-1',
      status: 'removed',
      errorMessage: 'Download was cancelled',
    });
    expect(useTestStore.getState().downloadMetadata['cancelled-gid-1']?.title).toBe(
      'cancelled-installer.exe'
    );
  });

  it('updates muxProgress on video cards while actively muxing', async () => {
    const mockVideo = makeTask({
      gid: 'vid-mux-1',
      status: 'complete',
      totalLength: '2000',
      filePath: '/downloads/Clip.video.mp4',
    });
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([mockVideo]);

    const useTestStore = createDownloadTestStore({
      pendingMuxes: [
        {
          videoGid: 'vid-mux-1',
          audioGid: 'aud-mux-1',
          finalFilename: 'Clip.mp4',
          status: 'muxing',
          progress: 68,
        },
      ],
    });

    await useTestStore.getState().fetchDownloads();

    const active = useTestStore.getState().active;
    expect(active).toHaveLength(1);
    expect(active[0].status).toBe('muxing');
    expect(active[0].muxProgress).toBe(68);
  });

  it('redownload uses direct downloadUrl over webpage sourceUrl and passes preserved headers', async () => {
    const metaStore = await seedMeta({
      'corrupt-or-webpage-gid': {
        status: 'complete',
        totalLength: '867',
        completedLength: '867',
        title: 'movie.mkv',
        path: '/downloads/movie.mkv',
        dir: '/downloads',
        sourceUrl: 'http://new.circleftp.net/content/106296',
        downloadUrl: 'http://new.circleftp.net/download/movie.mkv',
        headers: ['Cookie: session=secret123', 'Referer: http://new.circleftp.net/content/106296'],
        isCorrupted: true,
        fileMissing: true,
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const addSpy = vi.spyOn(aria2Client, 'addDownloadGuarded').mockResolvedValue('new-gid-101');
    await useTestStore.getState().redownload('corrupt-or-webpage-gid');

    expect(addSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://new.circleftp.net/download/movie.mkv',
        headers: expect.arrayContaining([
          'Cookie: session=secret123',
          'Referer: http://new.circleftp.net/content/106296',
        ]),
      })
    );
    expect(await metaStore.get('corrupt-or-webpage-gid')).toBeNull();
  });

  it('detects HTML trap: flags binary/media files under 4KB as corrupt and missing', async () => {
    vi.mocked(aria2Client.tellStopped).mockResolvedValueOnce([
      {
        gid: 'html-trap-gid',
        status: 'complete',
        totalLength: '867',
        completedLength: '867',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [
          {
            path: '/downloads/blockbuster.mkv',
            length: '867',
            completedLength: '867',
            uris: [{ status: 'used', uri: 'http://new.circleftp.net/content/106296' }],
          },
        ],
      },
    ]);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const trapDl = useTestStore.getState().completed.find((d) => d.gid === 'html-trap-gid');
    expect(trapDl?.fileCorrupt).toBe(true);
    expect(trapDl?.fileMissing).toBe(true);

    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>('html-trap-gid');
    expect(cached?.isCorrupted).toBe(true);
    expect(cached?.fileMissing).toBe(true);
  });

  it('addDownload stores downloadUrl and headers in metaStore', async () => {
    const metaStore = await getMetaStore();
    vi.spyOn(aria2Client, 'addDownloadGuarded').mockResolvedValue('new-gid-meta-check');

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().addDownload(
      'https://example.com/stream/file.zip',
      ['Authorization: Bearer test-token', 'X-Custom-Header: value'],
      '/downloads',
      'archive.zip',
      undefined,
      undefined,
      'https://example.com/downloads/page/123'
    );

    const cached = await metaStore.get<CachedMeta>('new-gid-meta-check');
    expect(cached?.downloadUrl).toBe('https://example.com/stream/file.zip');
    expect(cached?.sourceUrl).toBe('https://example.com/downloads/page/123');
    expect(cached?.headers).toEqual(['X-Custom-Header: value']);
    expect(getActiveHeaders('new-gid-meta-check')).toEqual([
      'Authorization: Bearer test-token',
      'X-Custom-Header: value',
    ]);
    expect(cached?.title).toBe('archive.zip');
  });

  it('fetchDownloads enforces strict mutual exclusivity and deduplication across active, completed, and failed', async () => {
    const activeItem = makeTask({
      gid: 'overlap-gid-1',
      status: 'active',
      totalLength: '1000',
      completedLength: '500',
      downloadSpeed: '100',
      filePath: '/downloads/active.zip',
    });
    const completedItem = makeTask({
      gid: 'overlap-gid-2',
      status: 'complete',
      totalLength: '2000',
      filePath: '/downloads/completed.zip',
    });
    const failedItem = makeTask({
      gid: 'overlap-gid-3',
      status: 'error',
      totalLength: '3000',
      completedLength: '0',
      filePath: '/downloads/failed.zip',
    });

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([activeItem, activeItem]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({ gid: 'overlap-gid-1', status: 'complete', totalLength: '1000', filePath: '/downloads/active.zip' }),
      completedItem,
      completedItem,
      makeTask({ gid: 'overlap-gid-2', status: 'removed', totalLength: '2000', filePath: '/downloads/completed.zip' }),
      failedItem,
      failedItem,
    ]);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const { active, completed, failed } = useTestStore.getState();
    expect(active.map((d) => d.gid)).toEqual(['overlap-gid-1']);
    expect(completed.map((d) => d.gid)).toEqual(['overlap-gid-2']);
    expect(failed.map((d) => d.gid)).toEqual(['overlap-gid-3']);

    const allGids = [...active, ...completed, ...failed].map((d) => d.gid);
    expect(allGids.length).toBe(new Set(allGids).size);
  });

  it('fetchDownloads does not rehydrate a removed download into completed when totalLength equals completedLength', async () => {
    await seedMeta({
      'cancelled-867-gid': {
        status: 'removed',
        title: 'cancelled-file.zip',
        totalLength: '867',
        completedLength: '867',
        addedAt: Date.now(),
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const { completed, failed } = useTestStore.getState();
    expect(completed.some((d) => d.gid === 'cancelled-867-gid')).toBe(false);
    expect(failed.some((d) => d.gid === 'cancelled-867-gid')).toBe(true);
  });
});
