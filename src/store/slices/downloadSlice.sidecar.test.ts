import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { aria2Client } from '@/lib/aria2Client';
import { ytdlpClient } from '@/lib/ytdlpClient';
import { _resetMetaStoreForTesting, getMetaStore, type CachedMeta } from './downloadSlice';
import {
  MAX_YTDLP_TRACKED_ENTRIES,
  activeYtdlpDownloads,
  bumpYtdlpRunToken,
  getYtdlpRunTokenCount,
  hasYtdlpRunToken,
  setActiveYtdlpDownload,
} from './download/runtimeState';
import {
  createDownloadTestStore,
  restoreWindow,
  seedMeta,
  setTauriWindow,
  stubDefaultAria2,
} from './downloadSliceTestHarness';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: vi.fn().mockResolvedValue(false),
  requestPermission: vi.fn().mockResolvedValue('denied'),
  sendNotification: vi.fn(),
}));

describe('downloadSlice native yt-dlp sidecar lifecycle', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetMetaStoreForTesting();
    stubDefaultAria2();
    setTauriWindow();
  });

  afterEach(() => {
    restoreWindow(originalWindow);
    vi.restoreAllMocks();
  });

  const createStore = () =>
    createDownloadTestStore({
      defaultDownloadDir: '/downloads',
    } as Partial<import('./downloadSliceTestHarness').DownloadTestStoreState>);

  it('dispatches manifest URLs to ytdlpClient.downloadMediaStream instead of aria2', async () => {
    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('aria-1');
    const streamSpy = vi
      .spyOn(ytdlpClient, 'downloadMediaStream')
      .mockResolvedValue({ code: 0, stdout: '', stderr: '', path: '/downloads/live.mp4' });
    vi.mocked(invoke).mockResolvedValue(false);

    const store = createStore();
    await store.getState().addDownload(
      'https://cdn.example.com/live/master.m3u8?token=abc',
      ['Referer: https://example.com/'],
      '/downloads',
      'live.mp4',
      undefined,
      undefined,
      'https://example.com/watch',
      undefined,
      undefined,
      { skipProgressWindow: true, formatId: 'hls-1080', streamProtocol: 'hls' }
    );

    expect(addUriSpy).not.toHaveBeenCalled();
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0][0]).toMatchObject({
      url: 'https://cdn.example.com/live/master.m3u8?token=abc',
      outputDir: '/downloads',
      filename: 'live.mp4',
      formatId: 'hls-1080',
    });

    await vi.waitFor(() => {
      const completed = store.getState().completed;
      expect(completed.some((d) => d.gid.startsWith('ytdlp:'))).toBe(true);
    });
  });

  it('rehydrates previously active/waiting ytdlp:* entries as paused on startup', async () => {
    await seedMeta({
      'ytdlp:crash-1': {
        engine: 'ytdlp',
        status: 'active',
        sourceUrl: 'https://example.com/watch',
        downloadUrl: 'https://cdn.example.com/live/master.m3u8',
        outputDir: '/downloads',
        filename: 'stream.mp4',
        title: 'stream.mp4',
        totalLength: '4096',
        completedLength: '1024',
        addedAt: 1000,
      },
      'ytdlp:wait-2': {
        engine: 'ytdlp',
        status: 'waiting',
        downloadUrl: 'https://cdn.example.com/live/manifest.mpd',
        outputDir: '/downloads',
        filename: 'dash.mp4',
        totalLength: '2048',
        completedLength: '0',
        addedAt: 2000,
      },
    });

    const store = createStore();
    await store.getState().fetchDownloads();

    const active = store.getState().active;
    const crash = active.find((d) => d.gid === 'ytdlp:crash-1');
    const waiting = active.find((d) => d.gid === 'ytdlp:wait-2');
    expect(crash?.status).toBe('paused');
    expect(waiting?.status).toBe('paused');

    const metaStore = await getMetaStore();
    expect((await metaStore.get<CachedMeta>('ytdlp:crash-1'))?.status).toBe('paused');
    expect((await metaStore.get<CachedMeta>('ytdlp:wait-2'))?.status).toBe('paused');
  });

  it('cancels active ytdlp:* task via cancel_sidecar_task and marks paused; deletes fragments on removeLocalFile', async () => {
    const cancelSpy = vi.spyOn(ytdlpClient, 'cancelSidecarTask').mockResolvedValue(true);
    let resolveStream!: (v: { code: number; stdout: string; stderr: string }) => void;
    vi.spyOn(ytdlpClient, 'downloadMediaStream').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStream = resolve;
        })
    );
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'delete_sidecar_fragments') return 3;
      return false;
    });

    const store = createStore();
    await store.getState().addDownload(
      'https://cdn.example.com/live/master.m3u8',
      [],
      '/downloads',
      'clip.mp4',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipProgressWindow: true }
    );

    const gid = store.getState().active.find((d) => d.gid.startsWith('ytdlp:'))?.gid;
    expect(gid).toBeTruthy();

    await store.getState().pauseDownload(gid!);
    expect(cancelSpy).toHaveBeenCalledWith(gid!.slice('ytdlp:'.length));
    expect(store.getState().active.find((d) => d.gid === gid)?.status).toBe('paused');

    // Late resolution after pause must not overwrite paused state
    resolveStream({ code: 0, stdout: '', stderr: '' });
    await Promise.resolve();

    await store.getState().deleteDownload(gid!, true);
    expect(invoke).toHaveBeenCalledWith('delete_sidecar_fragments', {
      path: '/downloads/clip.mp4',
      customDir: '/downloads',
    });
    expect(store.getState().active.find((d) => d.gid === gid)).toBeUndefined();
  });

  it('ignores stale run #1 settlement after pause+resume and treats double-resume as no-op', async () => {
    vi.spyOn(ytdlpClient, 'cancelSidecarTask').mockResolvedValue(true);
    let rejectRun1!: (err: Error) => void;
    let resolveRun2!: (v: { code: number; stdout: string; stderr: string }) => void;
    let callCount = 0;
    const streamSpy = vi.spyOn(ytdlpClient, 'downloadMediaStream').mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return new Promise((_res, rej) => {
          rejectRun1 = rej;
        });
      }
      return new Promise((res) => {
        resolveRun2 = res;
      });
    });

    const store = createStore();
    await store.getState().addDownload(
      'https://cdn.example.com/live/master.m3u8',
      [],
      '/downloads',
      'race.mp4',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipProgressWindow: true }
    );
    const gid = store.getState().active.find((d) => d.gid.startsWith('ytdlp:'))!.gid;

    // Double-resume while active is a no-op.
    await store.getState().resumeDownload(gid);
    expect(streamSpy).toHaveBeenCalledTimes(1);

    await store.getState().pauseDownload(gid);
    await store.getState().resumeDownload(gid);
    expect(streamSpy).toHaveBeenCalledTimes(2);

    // Late rejection from run #1 must NOT clobber active run #2.
    rejectRun1(new Error('network reset'));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.getState().active.find((d) => d.gid === gid)?.status).toBe('active');
    expect(store.getState().failed.find((d) => d.gid === gid)).toBeUndefined();

    resolveRun2({ code: 0, stdout: '', stderr: '' });
    await vi.waitFor(() => {
      expect(store.getState().completed.some((d) => d.gid === gid)).toBe(true);
    });
  });

  it('clears stale run promise after deleteDownload without resurrecting the deleted task', async () => {
    vi.spyOn(ytdlpClient, 'cancelSidecarTask').mockResolvedValue(true);
    let resolveRun!: (v: { code: number; stdout: string; stderr: string }) => void;
    vi.spyOn(ytdlpClient, 'downloadMediaStream').mockImplementation(
      () =>
        new Promise((res) => {
          resolveRun = res;
        })
    );
    vi.mocked(invoke).mockResolvedValue(0);

    const store = createStore();
    await store.getState().addDownload(
      'https://cdn.example.com/live/master.m3u8',
      [],
      '/downloads',
      'gone.mp4',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipProgressWindow: true }
    );
    const gid = store.getState().active.find((d) => d.gid.startsWith('ytdlp:'))!.gid;
    await store.getState().deleteDownload(gid, false);

    // Late completion after delete must NOT resurrect the task.
    resolveRun({ code: 0, stdout: '', stderr: '' });
    await new Promise((r) => setTimeout(r, 10));
    expect(store.getState().active.find((d) => d.gid === gid)).toBeUndefined();
    expect(store.getState().completed.find((d) => d.gid === gid)).toBeUndefined();
  });

  it('clearCompletedDownloads removes completed ytdlp:* entries without calling aria2 removeDownloadResult', async () => {
    const removeResultSpy = vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(ytdlpClient, 'downloadMediaStream').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
      path: '/downloads/done.mp4',
    });
    vi.mocked(invoke).mockResolvedValue(true);

    const store = createStore();
    await store.getState().addDownload(
      'https://cdn.example.com/live/master.m3u8',
      [],
      '/downloads',
      'done.mp4',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipProgressWindow: true }
    );
    let gid = '';
    await vi.waitFor(() => {
      const done = store.getState().completed.find((d) => d.gid.startsWith('ytdlp:'));
      expect(done).toBeTruthy();
      gid = done!.gid;
    });

    await store.getState().clearCompletedDownloads();
    expect(removeResultSpy).not.toHaveBeenCalledWith(gid);
    expect(store.getState().completed.find((d) => d.gid === gid)).toBeUndefined();
    expect(hasYtdlpRunToken(gid)).toBe(false);
    expect(activeYtdlpDownloads.has(gid)).toBe(false);
  });

  it('aborts spawning ytdlpClient.downloadMediaStream when cancelled during metaStore.save()', async () => {
    vi.spyOn(ytdlpClient, 'cancelSidecarTask').mockResolvedValue(true);
    const streamSpy = vi.spyOn(ytdlpClient, 'downloadMediaStream').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
      path: '/downloads/raced.mp4',
    });
    vi.mocked(invoke).mockResolvedValue(false);

    const metaStore = await getMetaStore();
    const originalSave = metaStore.save.bind(metaStore);
    let resolveSave!: () => void;
    let saveStarted!: () => void;
    const saveStartedPromise = new Promise<void>((res) => {
      saveStarted = res;
    });
    const saveSpy = vi.spyOn(metaStore, 'save').mockImplementationOnce(async () => {
      saveStarted();
      await new Promise<void>((res) => {
        resolveSave = res;
      });
      await originalSave();
    });

    const store = createStore();
    const addPromise = store.getState().addDownload(
      'https://cdn.example.com/live/race.m3u8',
      [],
      '/downloads',
      'raced.mp4',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipProgressWindow: true }
    );

    await saveStartedPromise;
    const gid = store.getState().active.find((d) => d.gid.startsWith('ytdlp:'))!.gid;
    await store.getState().pauseDownload(gid);
    resolveSave();
    await addPromise;

    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(hasYtdlpRunToken(gid)).toBe(false);
    expect(activeYtdlpDownloads.get(gid)?.status).toBe('paused');
    expect(store.getState().active.find((d) => d.gid === gid)?.status).toBe('paused');
    expect((await metaStore.get<CachedMeta>(gid))?.status).toBe('paused');
  });

  it('bounds activeYtdlpDownloads and ytdlpRunTokens to MAX_YTDLP_TRACKED_ENTRIES while preserving live entries', () => {
    const liveActiveGid = 'ytdlp:live-active';
    const liveWaitingGid = 'ytdlp:live-waiting';
    setActiveYtdlpDownload(liveActiveGid, {
      gid: liveActiveGid,
      status: 'active',
      totalLength: '100',
      completedLength: '10',
      downloadSpeed: '5',
      dir: '/downloads',
      files: [],
    });
    bumpYtdlpRunToken(liveActiveGid);

    setActiveYtdlpDownload(liveWaitingGid, {
      gid: liveWaitingGid,
      status: 'waiting',
      totalLength: '100',
      completedLength: '0',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [],
    });
    bumpYtdlpRunToken(liveWaitingGid);

    for (let i = 0; i < MAX_YTDLP_TRACKED_ENTRIES + 20; i++) {
      const gid = `ytdlp:done-${i}`;
      setActiveYtdlpDownload(gid, {
        gid,
        status: 'complete',
        totalLength: '100',
        completedLength: '100',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [],
      });
      bumpYtdlpRunToken(gid);
    }

    expect(activeYtdlpDownloads.size).toBeLessThanOrEqual(MAX_YTDLP_TRACKED_ENTRIES);
    expect(activeYtdlpDownloads.has(liveActiveGid)).toBe(true);
    expect(activeYtdlpDownloads.has(liveWaitingGid)).toBe(true);
    expect(activeYtdlpDownloads.has('ytdlp:done-0')).toBe(false);
    expect(activeYtdlpDownloads.has(`ytdlp:done-${MAX_YTDLP_TRACKED_ENTRIES + 19}`)).toBe(true);

    // Orphaned tokens above the cap are also pruned without dropping live entry tokens.
    for (let i = 0; i < MAX_YTDLP_TRACKED_ENTRIES + 20; i++) {
      bumpYtdlpRunToken(`ytdlp:orphan-${i}`);
    }
    expect(getYtdlpRunTokenCount()).toBeLessThanOrEqual(MAX_YTDLP_TRACKED_ENTRIES);
    expect(hasYtdlpRunToken(liveActiveGid)).toBe(true);
    expect(hasYtdlpRunToken(liveWaitingGid)).toBe(true);
    expect(hasYtdlpRunToken('ytdlp:orphan-0')).toBe(false);
  });
});
