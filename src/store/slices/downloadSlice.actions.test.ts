import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetMetaStoreForTesting } from './downloadSlice';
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
