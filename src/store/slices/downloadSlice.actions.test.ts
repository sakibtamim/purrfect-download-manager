import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetMetaStoreForTesting } from './downloadSlice';
import { getActiveHeaders, setActiveHeaders } from './downloadMetaCache';
import { aria2Client } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import { isPermissionGranted, sendNotification } from '@tauri-apps/plugin-notification';
import {
  createDownloadTestStore,
  getDeletedPaths,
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

describe('deleteDownload disk hygiene, mux stream cleanup, and directory removal', () => {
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

  it('deletes normal single file and control file with task directory when removeLocalFile is true', async () => {
    const mockDl = makeTask({
      gid: 'dl-1',
      status: 'active',
      totalLength: '100',
      completedLength: '50',
      dir: '/custom/storage',
      filePath: '/custom/storage/doc.pdf',
    });

    const useTestStore = createDownloadTestStore({ active: [mockDl] });

    setTauriWindow();
    expect(useTestStore.getState().active).toHaveLength(1);
    await useTestStore.getState().deleteDownload('dl-1', true);

    expect(invoke).toHaveBeenCalledWith('delete_downloaded_file', {
      path: '/custom/storage/doc.pdf',
      customDir: '/custom/storage',
    });
    expect(invoke).toHaveBeenCalledWith('delete_downloaded_file', {
      path: '/custom/storage/doc.pdf.aria2',
      customDir: '/custom/storage',
    });
    expect(useTestStore.getState().active).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['dl-1']).toBe(undefined);
  });

  it('cleans up intermediate video and audio stream fragments when deleting pending muxed download', async () => {
    const mockVideo = makeTask({
      gid: 'vid-m1',
      status: 'active',
      totalLength: '1000',
      completedLength: '500',
      dir: '/media/videos',
      filePath: '/media/videos/FullMovie.mp4',
    });
    const mockAudio = makeTask({
      gid: 'aud-m1',
      status: 'active',
      totalLength: '200',
      completedLength: '100',
      dir: '/media/videos',
      filePath: '/media/videos/FullMovie.audio.m4a',
    });

    const useTestStore = createDownloadTestStore({
      active: [mockVideo],
      pendingMuxes: [
        { videoGid: 'vid-m1', audioGid: 'aud-m1', finalFilename: 'FullMovie.mp4', status: 'waiting' },
      ],
    });

    setTauriWindow();
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([mockVideo, mockAudio]);

    await useTestStore.getState().deleteDownload('vid-m1', true);

    const invokedCalls = getDeletedPaths();
    expect(invokedCalls).toContain('/media/videos/FullMovie.mp4');
    expect(invokedCalls).toContain('/media/videos/FullMovie.video.mp4');
    expect(invokedCalls).toContain('/media/videos/FullMovie.audio.m4a');
    expect(invokedCalls).toContain('/media/videos/FullMovie.video.mp4.aria2');
    expect(invokedCalls).toContain('/media/videos/FullMovie.audio.m4a.aria2');
    expect(useTestStore.getState().pendingMuxes.some((m) => m.videoGid === 'vid-m1')).toBe(false);
  });

  it('cleans up multi-file folder when multi-file download is deleted with removeLocalFile is true', async () => {
    const mockTorrent = makeTask({
      gid: 'torrent-1',
      status: 'complete',
      totalLength: '5000',
      dir: '/downloads',
      files: [
        { path: '/downloads/Ubuntu-Release/ubuntu.iso', length: '4000', completedLength: '4000', uris: [] },
        { path: '/downloads/Ubuntu-Release/SHA256SUMS', length: '1000', completedLength: '1000', uris: [] },
      ],
    });

    const useTestStore = createDownloadTestStore({ completed: [mockTorrent] });

    setTauriWindow();
    await useTestStore.getState().deleteDownload('torrent-1', true);

    const invokedCalls = getDeletedPaths();
    expect(invokedCalls).toContain('/downloads/Ubuntu-Release/ubuntu.iso');
    expect(invokedCalls).toContain('/downloads/Ubuntu-Release/SHA256SUMS');
    expect(invokedCalls).toContain('/downloads/Ubuntu-Release');
    expect(useTestStore.getState().downloadMetadata['torrent-1']).toBeUndefined();
  });

  it('does not invoke delete_downloaded_file when removeLocalFile is false', async () => {
    const mockDl = makeTask({
      gid: 'dl-keep',
      status: 'complete',
      totalLength: '100',
      filePath: '/downloads/keep.txt',
    });

    const useTestStore = createDownloadTestStore({ completed: [mockDl] });

    expect(useTestStore.getState().completed).toHaveLength(1);
    await useTestStore.getState().deleteDownload('dl-keep', false);

    expect(invoke).not.toHaveBeenCalledWith('delete_downloaded_file', expect.anything());
    expect(useTestStore.getState().completed).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['dl-keep']).toBe(undefined);
  });

  it('cleans up multi-file folder when a download has a single file in a dedicated subfolder', async () => {
    const mockSingleFileTorrent = makeTask({
      gid: 'single-torrent',
      status: 'complete',
      totalLength: '2000',
      filePath: '/downloads/SingleRelease/movie.mkv',
    });

    const useTestStore = createDownloadTestStore({ completed: [mockSingleFileTorrent] });

    setTauriWindow();
    await useTestStore.getState().deleteDownload('single-torrent', true);

    const invokedCalls = getDeletedPaths();
    expect(invokedCalls).toContain('/downloads/SingleRelease/movie.mkv');
    expect(invokedCalls).toContain('/downloads/SingleRelease');
    expect(useTestStore.getState().completed).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['single-torrent']).toBeUndefined();
  });

  it('calls aria2 removeDownloadResult on active tasks to prevent task re-appearance in fetchDownloads', async () => {
    const mockActiveDl = makeTask({
      gid: 'active-task',
      status: 'active',
      totalLength: '1000',
      completedLength: '200',
      downloadSpeed: '100',
      filePath: '/downloads/file.bin',
    });

    const useTestStore = createDownloadTestStore({ active: [mockActiveDl] });
    await useTestStore.getState().deleteDownload('active-task', false);

    expect(aria2Client.remove).toHaveBeenCalledWith('active-task');
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('active-task');
    expect(useTestStore.getState().active).toEqual([]);
    expect(useTestStore.getState().downloadMetadata['active-task']).toBeUndefined();
  });

  it('cleans up completed and orphaned metadata records on clearCompletedDownloads without purging failed items', async () => {
    const removeResultSpy = vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    const purgeSpy = vi.spyOn(aria2Client, 'purgeDownloadResult').mockResolvedValue('OK');

    const metaStore = await seedMeta({
      'completed-gid-1': { title: 'file1.zip', sourceUrl: 'https://example.com/1', status: 'complete' },
      'orphaned-gid-2': { title: 'file2.zip', sourceUrl: 'https://example.com/2' },
      'failed-gid-3': { title: 'broken.zip', sourceUrl: 'https://example.com/3', status: 'error' },
    });

    const mockCompletedDl = makeTask({
      gid: 'completed-gid-1',
      status: 'complete',
      totalLength: '1000',
      filePath: '/downloads/file1.zip',
    });
    const mockFailedDl = makeTask({
      gid: 'failed-gid-3',
      status: 'error',
      totalLength: '500',
      completedLength: '100',
      filePath: '/downloads/broken.zip',
      errorMessage: 'Server returned 404',
    });

    const useTestStore = createDownloadTestStore({
      completed: [mockCompletedDl],
      failed: [mockFailedDl],
      downloadMetadata: {
        'completed-gid-1': { title: 'file1.zip' },
        'orphaned-gid-2': { title: 'file2.zip' },
        'failed-gid-3': { title: 'broken.zip' },
      },
    });

    await useTestStore.getState().clearCompletedDownloads();

    expect(purgeSpy).not.toHaveBeenCalled();
    expect(removeResultSpy).toHaveBeenCalledWith('completed-gid-1');
    expect(removeResultSpy).not.toHaveBeenCalledWith('failed-gid-3');
    expect(useTestStore.getState().downloadMetadata['completed-gid-1']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['orphaned-gid-2']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['failed-gid-3']).toEqual({
      title: 'broken.zip',
      sourceUrl: 'https://example.com/3',
    });
    expect(await metaStore.get('completed-gid-1')).toBeNull();
    expect(await metaStore.get('orphaned-gid-2')).toBeNull();
    expect(await metaStore.get('failed-gid-3')).not.toBeNull();
  });

  it('preserves in-flight pending mux downloads during clearCompletedDownloads', async () => {
    const metaStore = await seedMeta({
      'video-gid-100': { title: 'video.mp4', sourceUrl: 'https://youtube.com/v' },
      'audio-gid-100': { title: 'audio.m4a', sourceUrl: 'https://youtube.com/a' },
      'completed-clean-1': { title: 'other.iso' },
    });

    const mockCompletedVideo = makeTask({
      gid: 'video-gid-100',
      status: 'complete',
      totalLength: '2000',
      filePath: '/downloads/video.mp4',
    });
    const mockOtherCompleted = makeTask({
      gid: 'completed-clean-1',
      status: 'complete',
      totalLength: '500',
      filePath: '/downloads/other.iso',
    });

    const useTestStore = createDownloadTestStore({
      completed: [mockCompletedVideo, mockOtherCompleted],
      pendingMuxes: [
        {
          videoGid: 'video-gid-100',
          audioGid: 'audio-gid-100',
          finalFilename: 'video_final.mp4',
          status: 'muxing',
        },
      ],
      downloadMetadata: {
        'video-gid-100': { title: 'video.mp4' },
        'audio-gid-100': { title: 'audio.m4a' },
        'completed-clean-1': { title: 'other.iso' },
      },
    });

    await useTestStore.getState().clearCompletedDownloads();

    expect(useTestStore.getState().downloadMetadata['completed-clean-1']).toBeUndefined();
    expect(await metaStore.get('completed-clean-1')).toBeNull();

    expect(useTestStore.getState().downloadMetadata['video-gid-100']).toEqual({ title: 'video.mp4' });
    expect(useTestStore.getState().downloadMetadata['audio-gid-100']).toEqual({ title: 'audio.m4a' });
    expect(await metaStore.get('video-gid-100')).not.toBeNull();
    expect(await metaStore.get('audio-gid-100')).not.toBeNull();
  });
});

describe('refreshDownloadAddress', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    stubDefaultAria2();
  });

  afterEach(() => {
    restoreWindow(originalWindow);
    aria2Client.setUseMulticall(true);
  });

  it('refreshes a paused task in place via changeUri, updates headers, persists redacted headers, and unpauses', async () => {
    const metaStore = await seedMeta({
      'paused-1': {
        title: 'archive.zip',
        downloadUrl: 'https://cdn.example.com/old.zip?token=1',
        headers: ['Referer: https://example.com/'],
        dir: '/downloads',
        path: '/downloads/archive.zip',
        files: [
          {
            path: '/downloads/archive.zip',
            length: '1000',
            completedLength: '400',
            uris: [{ status: 'used', uri: 'https://cdn.example.com/old.zip?token=1' }],
          },
        ],
      },
    });
    setActiveHeaders('paused-1', [
      'Referer: https://example.com/',
      'Cookie: session=secret',
    ]);

    const pausedTask = makeTask({
      gid: 'paused-1',
      status: 'paused',
      totalLength: '1000',
      completedLength: '400',
      dir: '/downloads',
      files: [
        {
          path: '/downloads/archive.zip',
          length: '1000',
          completedLength: '400',
          uris: [{ status: 'used', uri: 'https://cdn.example.com/old.zip?token=1' }],
        },
      ],
    });

    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);
    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockResolvedValue('OK');
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause').mockResolvedValue('OK');

    const useTestStore = createDownloadTestStore({
      active: [pausedTask],
      downloadMetadata: {
        'paused-1': {
          title: 'archive.zip',
          downloadUrl: 'https://cdn.example.com/old.zip?token=1',
        },
      },
    });

    const nextGid = await useTestStore
      .getState()
      .refreshDownloadAddress('paused-1', 'https://cdn.example.com/new.zip?token=2', [
        'Referer: https://example.com/page',
        'Cookie: session=fresh',
        'Authorization: Bearer tok',
      ]);

    expect(nextGid).toBe('paused-1');
    expect(changeUriSpy).toHaveBeenCalledWith(
      'paused-1',
      1,
      ['https://cdn.example.com/old.zip?token=1'],
      ['https://cdn.example.com/new.zip?token=2']
    );
    expect(changeOptionSpy).toHaveBeenCalledWith('paused-1', {
      header: [
        'Referer: https://example.com/page',
        'Cookie: session=fresh',
        'Authorization: Bearer tok',
      ],
    });
    expect(unpauseSpy).toHaveBeenCalledWith('paused-1');
    expect(getActiveHeaders('paused-1')).toEqual([
      'Referer: https://example.com/page',
      'Cookie: session=fresh',
      'Authorization: Bearer tok',
    ]);

    const savedMeta = (await metaStore.get('paused-1')) as {
      downloadUrl?: string;
      headers?: string[];
    };
    expect(savedMeta.downloadUrl).toBe('https://cdn.example.com/new.zip?token=2');
    expect(savedMeta.headers).toEqual(['Referer: https://example.com/page']);
  });

  it('strips Cookie and Authorization headers when switching origins on a paused task', async () => {
    const metaStore = await seedMeta({
      'cross-1': {
        title: 'bundle.tar.gz',
        downloadUrl: 'https://origin-a.example.com/file.tar.gz',
        headers: ['Referer: https://origin-a.example.com/'],
      },
    });
    setActiveHeaders('cross-1', [
      'Referer: https://origin-a.example.com/',
      'Cookie: sid=topsecret',
      'Authorization: Bearer secret-jwt',
    ]);

    const task = makeTask({
      gid: 'cross-1',
      status: 'paused',
      files: [
        {
          path: '/downloads/bundle.tar.gz',
          length: '1000',
          completedLength: '200',
          uris: [{ status: 'used', uri: 'https://origin-a.example.com/file.tar.gz' }],
        },
      ],
    });

    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockResolvedValue('OK');

    const useTestStore = createDownloadTestStore({
      active: [task],
      downloadMetadata: {
        'cross-1': {
          title: 'bundle.tar.gz',
          downloadUrl: 'https://origin-a.example.com/file.tar.gz',
        },
      },
    });

    await useTestStore
      .getState()
      .refreshDownloadAddress('cross-1', 'https://origin-b.example.org/file.tar.gz');

    expect(changeOptionSpy).toHaveBeenCalledWith('cross-1', {
      header: ['Referer: https://origin-a.example.com/'],
    });
    expect(getActiveHeaders('cross-1')).toEqual(['Referer: https://origin-a.example.com/']);
    const saved = (await metaStore.get('cross-1')) as { headers?: string[] };
    expect(saved.headers).toEqual(['Referer: https://origin-a.example.com/']);
  });

  it('re-adds error/stopped task with continue flags without deleting local files and migrates metadata', async () => {
    const metaStore = await seedMeta({
      'err-1': {
        title: 'movie.mp4',
        sourceUrl: 'https://site.example.com/watch',
        downloadUrl: 'https://cdn1.example.com/movie.mp4?exp=1',
        dir: '/media',
        path: '/media/movie.mp4',
        totalLength: '5000',
        completedLength: '2500',
        status: 'error',
      },
    });
    setActiveHeaders('err-1', [
      'User-Agent: PDM/1.0',
      'Cookie: auth=secret',
    ]);

    const errorTask = makeTask({
      gid: 'err-1',
      status: 'error',
      totalLength: '5000',
      completedLength: '2500',
      dir: '/media',
      filePath: '/media/movie.mp4',
      files: [
        {
          path: '/media/movie.mp4',
          length: '5000',
          completedLength: '2500',
          uris: [{ status: 'used', uri: 'https://cdn1.example.com/movie.mp4?exp=1' }],
        },
      ],
    });

    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('new-gid-2');
    const removeResultSpy = vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

    setTauriWindow();
    const useTestStore = createDownloadTestStore({
      failed: [errorTask],
      pendingMuxes: [
        {
          videoGid: 'err-1',
          audioGid: 'aud-1',
          finalFilename: 'movie.mp4',
          status: 'waiting',
        },
      ],
      downloadMetadata: {
        'err-1': {
          title: 'movie.mp4',
          sourceUrl: 'https://site.example.com/watch',
          downloadUrl: 'https://cdn1.example.com/movie.mp4?exp=1',
        },
      },
    });

    const nextGid = await useTestStore
      .getState()
      .refreshDownloadAddress('err-1', 'https://cdn1.example.com/movie.mp4?exp=2');

    expect(nextGid).toBe('new-gid-2');
    expect(addUriSpy).toHaveBeenCalledWith(
      ['https://cdn1.example.com/movie.mp4?exp=2'],
      {
        dir: '/media',
        out: 'movie.mp4',
        continue: 'true',
        'auto-file-renaming': 'false',
        'allow-overwrite': 'false',
        header: ['User-Agent: PDM/1.0', 'Cookie: auth=secret'],
      }
    );
    expect(removeResultSpy).toHaveBeenCalledWith('err-1');
    expect(getDeletedPaths()).toEqual([]);

    expect(useTestStore.getState().downloadMetadata['err-1']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['new-gid-2']).toEqual({
      title: 'movie.mp4',
      sourceUrl: 'https://site.example.com/watch',
      downloadUrl: 'https://cdn1.example.com/movie.mp4?exp=2',
    });
    expect(useTestStore.getState().pendingMuxes[0]?.videoGid).toBe('new-gid-2');
    expect(getActiveHeaders('err-1')).toBeUndefined();
    expect(getActiveHeaders('new-gid-2')).toEqual([
      'User-Agent: PDM/1.0',
      'Cookie: auth=secret',
    ]);

    expect(await metaStore.get('err-1')).toBeNull();
    const migrated = (await metaStore.get('new-gid-2')) as {
      downloadUrl?: string;
      headers?: string[];
      status?: string;
    };
    expect(migrated.downloadUrl).toBe('https://cdn1.example.com/movie.mp4?exp=2');
    expect(migrated.headers).toEqual(['User-Agent: PDM/1.0']);
    expect(migrated.status).toBe('waiting');
  });

  it('rejects non-HTTP(S) URLs and loopback range-proxy URLs', async () => {
    const task = makeTask({ gid: 'p-1', status: 'paused' });
    const useTestStore = createDownloadTestStore({ active: [task] });

    await expect(
      useTestStore.getState().refreshDownloadAddress('p-1', 'file:///etc/passwd')
    ).rejects.toThrow(/HTTP\/HTTPS/i);

    await expect(
      useTestStore.getState().refreshDownloadAddress('p-1', 'javascript:alert(1)')
    ).rejects.toThrow(/HTTP\/HTTPS/i);

    await expect(
      useTestStore
        .getState()
        .refreshDownloadAddress('p-1', 'http://127.0.0.1:41234/stream/abc123')
    ).rejects.toThrow(/range-proxy/i);
  });

  it('clears aria2 headers via empty string BEFORE changeUri on cache-miss cross-origin refresh', async () => {
    await seedMeta({
      'miss-1': {
        title: 'file.bin',
        downloadUrl: 'https://origin-a.example.com/file.bin',
        headers: [],
      },
    });
    // Intentionally do NOT call setActiveHeaders to simulate restart/cache eviction

    const task = makeTask({
      gid: 'miss-1',
      status: 'paused',
      files: [
        {
          path: '/downloads/file.bin',
          length: '1000',
          completedLength: '250',
          uris: [{ status: 'used', uri: 'https://origin-a.example.com/file.bin' }],
        },
      ],
    });

    const callOrder: string[] = [];
    const changeOptionSpy = vi
      .spyOn(aria2Client, 'changeOption')
      .mockImplementation(async () => {
        callOrder.push('changeOption');
        return 'OK';
      });
    const changeUriSpy = vi
      .spyOn(aria2Client, 'changeUri')
      .mockImplementation(async () => {
        callOrder.push('changeUri');
        return [1, 1];
      });
    const unpauseSpy = vi
      .spyOn(aria2Client, 'unpause')
      .mockImplementation(async () => {
        callOrder.push('unpause');
        return 'OK';
      });

    const useTestStore = createDownloadTestStore({
      active: [task],
      downloadMetadata: {
        'miss-1': {
          title: 'file.bin',
          downloadUrl: 'https://origin-a.example.com/file.bin',
        },
      },
    });

    await useTestStore
      .getState()
      .refreshDownloadAddress('miss-1', 'https://origin-b.example.org/file.bin');

    expect(changeOptionSpy).toHaveBeenCalledWith('miss-1', { header: '' });
    expect(changeUriSpy).toHaveBeenCalled();
    expect(unpauseSpy).toHaveBeenCalled();
    expect(callOrder).toEqual(['changeOption', 'changeUri', 'unpause']);
  });

  it('aborts changeUri and unpause if changeOption fails', async () => {
    const task = makeTask({
      gid: 'fail-opt-1',
      status: 'paused',
      files: [
        {
          path: '/downloads/file.bin',
          length: '1000',
          completedLength: '100',
          uris: [{ status: 'used', uri: 'https://origin-a.example.com/file.bin' }],
        },
      ],
    });

    vi.spyOn(aria2Client, 'changeOption').mockRejectedValue(new Error('RPC header error'));
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri');
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause');

    const useTestStore = createDownloadTestStore({
      active: [task],
      downloadMetadata: {
        'fail-opt-1': { downloadUrl: 'https://origin-a.example.com/file.bin' },
      },
    });

    await expect(
      useTestStore
        .getState()
        .refreshDownloadAddress('fail-opt-1', 'https://origin-b.example.org/file.bin')
    ).rejects.toThrow('RPC header error');
    expect(changeUriSpy).not.toHaveBeenCalled();
    expect(unpauseSpy).not.toHaveBeenCalled();
  });

  it('keeps explicitly supplied extraHeaders on cross-origin refresh in memory only', async () => {
    const metaStore = await seedMeta({
      'explicit-1': {
        title: 'data.zip',
        downloadUrl: 'https://origin-a.example.com/data.zip',
      },
    });
    const task = makeTask({
      gid: 'explicit-1',
      status: 'paused',
      files: [
        {
          path: '/downloads/data.zip',
          length: '1000',
          completedLength: '100',
          uris: [{ status: 'used', uri: 'https://origin-a.example.com/data.zip' }],
        },
      ],
    });

    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockResolvedValue('OK');
    const useTestStore = createDownloadTestStore({
      active: [task],
      downloadMetadata: {
        'explicit-1': { downloadUrl: 'https://origin-a.example.com/data.zip' },
      },
    });

    await useTestStore
      .getState()
      .refreshDownloadAddress('explicit-1', 'https://origin-b.example.org/data.zip', [
        'Referer: https://origin-b.example.org/',
        'Cookie: new_session=xyz',
      ]);

    expect(changeOptionSpy).toHaveBeenCalledWith('explicit-1', {
      header: ['Referer: https://origin-b.example.org/', 'Cookie: new_session=xyz'],
    });
    expect(getActiveHeaders('explicit-1')).toEqual([
      'Referer: https://origin-b.example.org/',
      'Cookie: new_session=xyz',
    ]);
    const saved = (await metaStore.get('explicit-1')) as { headers?: string[] };
    expect(saved.headers).toEqual(['Referer: https://origin-b.example.org/']);
  });

  it('sanitizes traversal out filename and atomically migrates selectedDownloadId before fetchDownloads', async () => {
    const errorTask = makeTask({
      gid: 'sel-err-1',
      status: 'error',
      dir: '/downloads',
      files: [
        {
          path: '/downloads/..',
          length: '500',
          completedLength: '100',
          uris: [{ status: 'used', uri: 'https://cdn.example.com/a.bin' }],
        },
      ],
    });

    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('sel-new-2');
    const useTestStore = createDownloadTestStore({
      failed: [errorTask],
      downloadMetadata: {
        'sel-err-1': {
          title: '../../evil\nname.bin',
          downloadUrl: 'https://cdn.example.com/a.bin',
        },
      },
    });
    (useTestStore as unknown as { setState: (p: Record<string, unknown>) => void }).setState({
      selectedDownloadId: 'sel-err-1',
    });

    let selectedDuringFetch: unknown;
    const origFetch = useTestStore.getState().fetchDownloads;
    vi.spyOn(useTestStore.getState(), 'fetchDownloads').mockImplementation(async () => {
      selectedDuringFetch = (
        useTestStore.getState() as unknown as { selectedDownloadId?: string | null }
      ).selectedDownloadId;
      return origFetch();
    });

    const nextGid = await useTestStore
      .getState()
      .refreshDownloadAddress('sel-err-1', 'https://cdn.example.com/b.bin');

    expect(nextGid).toBe('sel-new-2');
    expect(addUriSpy).toHaveBeenCalledWith(
      ['https://cdn.example.com/b.bin'],
      expect.objectContaining({
        dir: '/downloads',
        out: 'evilname.bin',
        continue: 'true',
        'auto-file-renaming': 'false',
        'allow-overwrite': 'false',
      })
    );
    expect(selectedDuringFetch).toBe('sel-new-2');
  });
});

describe('setDownloadSpeedLimit and moveDownloadPosition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMetaStoreForTesting();
    stubDefaultAria2();
  });

  it('normalizes and persists maxDownloadLimit when setDownloadSpeedLimit succeeds', async () => {
    const dl = makeTask({ gid: 'lim-1', status: 'active' });
    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockResolvedValue('OK');
    const useTestStore = createDownloadTestStore({ active: [dl] });

    await useTestStore.getState().setDownloadSpeedLimit('lim-1', ' 0524288 ');

    expect(changeOptionSpy).toHaveBeenCalledWith('lim-1', { 'max-download-limit': '524288' });
    expect(useTestStore.getState().downloadMetadata['lim-1']?.maxDownloadLimit).toBe('524288');

    const { getMetaStore } = await import('./download/runtimeState');
    const metaStore = await getMetaStore();
    const persisted = await metaStore.get<{ maxDownloadLimit?: string }>('lim-1');
    expect(persisted?.maxDownloadLimit).toBe('524288');
  });

  it('rejects invalid speed limit strings and propagates RPC errors', async () => {
    const dl = makeTask({ gid: 'lim-2', status: 'active' });
    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockRejectedValue(new Error('RPC fail'));
    const useTestStore = createDownloadTestStore({ active: [dl] });

    await expect(useTestStore.getState().setDownloadSpeedLimit('lim-2', '-100')).rejects.toThrow(
      /non-negative integer/i
    );
    await expect(useTestStore.getState().setDownloadSpeedLimit('lim-2', '12.5')).rejects.toThrow(
      /non-negative integer/i
    );
    await expect(useTestStore.getState().setDownloadSpeedLimit('lim-2', 'abc')).rejects.toThrow(
      /non-negative integer/i
    );
    await expect(
      useTestStore.getState().setDownloadSpeedLimit('lim-2', '999999999999999999999')
    ).rejects.toThrow(/non-negative integer/i);
    expect(changeOptionSpy).not.toHaveBeenCalled();

    await expect(useTestStore.getState().setDownloadSpeedLimit('lim-2', '0')).rejects.toThrow('RPC fail');
    expect(changeOptionSpy).toHaveBeenCalledWith('lim-2', { 'max-download-limit': '0' });
    expect(useTestStore.getState().downloadMetadata['lim-2']?.maxDownloadLimit).toBeUndefined();
  });

  it('preserves maxDownloadLimit when refreshDownloadAddress migrates a stopped download', async () => {
    const dl = makeTask({ gid: 'lim-old', status: 'error' });
    await seedMeta({
      'lim-old': {
        totalLength: '100',
        completedLength: '50',
        maxDownloadLimit: '262144',
      },
    });
    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('lim-new');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

    const useTestStore = createDownloadTestStore({
      failed: [dl],
      downloadMetadata: {
        'lim-old': {
          downloadUrl: 'https://cdn.example.com/old.bin',
          maxDownloadLimit: '262144',
        },
      },
    });

    const newGid = await useTestStore
      .getState()
      .refreshDownloadAddress('lim-old', 'https://cdn.example.com/new.bin');

    expect(newGid).toBe('lim-new');
    expect(addUriSpy).toHaveBeenCalledWith(
      ['https://cdn.example.com/new.bin'],
      expect.objectContaining({
        'max-download-limit': '262144',
      })
    );
    expect(useTestStore.getState().downloadMetadata['lim-new']?.maxDownloadLimit).toBe('262144');

    const { getMetaStore } = await import('./download/runtimeState');
    const metaStore = await getMetaStore();
    const persisted = await metaStore.get<{ maxDownloadLimit?: string }>('lim-new');
    expect(persisted?.maxDownloadLimit).toBe('262144');
  });

  it('truncates position, calls changePosition, and refreshes downloads in moveDownloadPosition', async () => {
    const changePosSpy = vi.spyOn(aria2Client, 'changePosition').mockResolvedValue(1);
    const useTestStore = createDownloadTestStore({ active: [] });
    const fetchSpy = vi.spyOn(useTestStore.getState(), 'fetchDownloads').mockResolvedValue(undefined);

    await expect(useTestStore.getState().moveDownloadPosition('q-1', Number.NaN, 'POS_SET')).rejects.toThrow(
      /finite number/i
    );
    expect(changePosSpy).not.toHaveBeenCalled();

    const pos = await useTestStore.getState().moveDownloadPosition('q-1', -1.9, 'POS_CUR');
    expect(pos).toBe(1);
    expect(changePosSpy).toHaveBeenCalledWith('q-1', -1, 'POS_CUR');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('remaps matching subtitleTracks entry when refreshDownloadAddress migrates a stopped download', async () => {
    const subDl = makeTask({ gid: 'sub-old', status: 'error' });
    await seedMeta({
      'sub-old': {
        totalLength: '1024',
        completedLength: '0',
      },
    });
    vi.spyOn(aria2Client, 'addUri').mockResolvedValue('sub-new');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

    const useTestStore = createDownloadTestStore({
      failed: [subDl],
      pendingMuxes: [
        {
          videoGid: 'vid-1',
          audioGid: 'aud-1',
          finalFilename: 'Movie.mp4',
          status: 'waiting',
          audioTracks: [{ gid: 'aud-1', language: 'eng', label: 'English' }],
          subtitleTracks: [
            { gid: 'sub-old', lang: 'en', language: 'eng', label: 'English', ext: 'srt' },
            { gid: 'sub-keep', lang: 'es', language: 'spa', label: 'Spanish', ext: 'srt' },
          ],
        },
      ],
      downloadMetadata: {
        'sub-old': {
          downloadUrl: 'https://cdn.example.com/old.srt',
        },
      },
    });

    const newGid = await useTestStore
      .getState()
      .refreshDownloadAddress('sub-old', 'https://cdn.example.com/new.srt');

    expect(newGid).toBe('sub-new');
    const updatedMux = useTestStore.getState().pendingMuxes[0];
    expect(updatedMux.videoGid).toBe('vid-1');
    expect(updatedMux.audioGid).toBe('aud-1');
    expect(updatedMux.subtitleTracks?.map((t) => t.gid)).toEqual(['sub-new', 'sub-keep']);
  });

  it('rejects synthetic ytdlp:* GIDs in refreshDownloadAddress, setDownloadSpeedLimit, and moveDownloadPosition', async () => {
    const addUriSpy = vi.spyOn(aria2Client, 'addUri');
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri');
    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption');
    const changePosSpy = vi.spyOn(aria2Client, 'changePosition');

    const useTestStore = createDownloadTestStore({
      active: [makeTask({ gid: 'ytdlp:abc-123', status: 'paused' })],
    });

    await expect(
      useTestStore.getState().refreshDownloadAddress('ytdlp:abc-123', 'https://cdn.example.com/new.mp4')
    ).rejects.toThrow(/yt-dlp/i);
    await expect(
      useTestStore.getState().setDownloadSpeedLimit('ytdlp:abc-123', '1024')
    ).rejects.toThrow(/yt-dlp/i);
    await expect(
      useTestStore.getState().moveDownloadPosition('ytdlp:abc-123', 0, 'POS_SET')
    ).rejects.toThrow(/yt-dlp/i);

    expect(addUriSpy).not.toHaveBeenCalled();
    expect(changeUriSpy).not.toHaveBeenCalled();
    expect(changeOptionSpy).not.toHaveBeenCalled();
    expect(changePosSpy).not.toHaveBeenCalled();
  });

  it('fails closed in refreshDownloadAddress when resolve_aria2_proxy_options throws', async () => {
    const originalWindow = (globalThis as unknown as { window?: unknown }).window;
    setTauriWindow();
    try {
      vi.mocked(invoke).mockImplementation(async (cmd) => {
        if (cmd === 'resolve_aria2_proxy_options') {
          throw new Error('Proxy resolver unavailable');
        }
        return undefined;
      });
      const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('never');
      const useTestStore = createDownloadTestStore({
        failed: [makeTask({ gid: 'proxy-fail-old', status: 'error' })],
        downloadMetadata: {
          'proxy-fail-old': { downloadUrl: 'https://cdn.example.com/old.bin' },
        },
      });

      await expect(
        useTestStore
          .getState()
          .refreshDownloadAddress('proxy-fail-old', 'https://cdn.example.com/new.bin')
      ).rejects.toThrow(/Proxy resolver unavailable/);
      expect(addUriSpy).not.toHaveBeenCalled();
    } finally {
      restoreWindow(originalWindow);
    }
  });
});
