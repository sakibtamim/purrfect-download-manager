import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetMetaStoreForTesting, CachedMeta, isGooglevideoUrl } from './downloadSlice';
import { aria2Client } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import {
  createDownloadTestStore,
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

describe('googlevideo range proxy integration', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    stubDefaultAria2();
  });

  afterEach(() => {
    restoreWindow(originalWindow);
    aria2Client.setUseMulticall(true);
  });

  it('isGooglevideoUrl matches googlevideo.com hosts and rejects lookalikes', () => {
    expect(isGooglevideoUrl('https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?itag=137')).toBe(true);
    expect(isGooglevideoUrl('https://googlevideo.com/videoplayback')).toBe(true);
    expect(isGooglevideoUrl('http://RR1.GOOGLEVIDEO.COM/videoplayback')).toBe(true);

    expect(isGooglevideoUrl('https://googlevideo.com.evil.com/videoplayback')).toBe(false);
    expect(isGooglevideoUrl('https://evilgooglevideo.com/videoplayback')).toBe(false);
    expect(isGooglevideoUrl('https://example.com/file.mp4')).toBe(false);
    expect(isGooglevideoUrl('ftp://rr1.googlevideo.com/file')).toBe(false);
    expect(isGooglevideoUrl('not-a-url')).toBe(false);
  });

  it('registers googlevideo URLs with range proxy in addDownload while preserving original downloadUrl in metaStore', async () => {
    const metaStore = await seedMeta({});
    setTauriWindow();

    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'check_downloaded_file_exists') return false;
      if (cmd === 'register_range_proxy_target') {
        const payload = args as { url: string; headers: string[] };
        if (payload.url.includes('itag=137')) return 'http://127.0.0.1:54321/stream/tok-video';
        if (payload.url.includes('itag=140')) return 'http://127.0.0.1:54321/stream/tok-audio';
      }
      return undefined;
    });

    const addUriCalls: Array<{ uris: string[]; options?: Record<string, unknown> }> = [];
    vi.spyOn(aria2Client, 'addDownloadGuarded').mockImplementation(async (params) => {
      addUriCalls.push({ uris: [params.url], options: { out: params.out, dir: params.dir } });
      return `gid-${addUriCalls.length}`;
    });

    const useTestStore = createDownloadTestStore();
    const videoUrl = 'https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?itag=137';
    const audioUrl = 'https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?itag=140';

    await useTestStore.getState().addDownload(
      videoUrl,
      ['User-Agent: Mozilla/5.0'],
      '/downloads',
      'test-video.mp4',
      audioUrl,
      undefined,
      'https://www.youtube.com/watch?v=test123',
      150_000_000
    );

    expect(addUriCalls).toHaveLength(2);
    expect(addUriCalls[0].uris).toEqual(['http://127.0.0.1:54321/stream/tok-video']);
    expect(addUriCalls[1].uris).toEqual(['http://127.0.0.1:54321/stream/tok-audio']);

    expect((await metaStore.get<CachedMeta>('gid-1'))?.downloadUrl).toBe(videoUrl);
    expect((await metaStore.get<CachedMeta>('gid-2'))?.downloadUrl).toBe(audioUrl);
  });

  it('rebinds stale loopback proxy URI via aria2Client.changeUri before unpause on resumeDownload', async () => {
    setTauriWindow();

    const originalGooglevideoUrl = 'https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?itag=22';
    const staleProxyUri = 'http://127.0.0.1:9999/stream/old';
    const freshProxyUri = 'http://127.0.0.1:54321/stream/fresh-tok';

    await seedMeta({
      'gid-stale': {
        totalLength: '10000000',
        completedLength: '2000000',
        downloadUrl: originalGooglevideoUrl,
        headers: ['User-Agent: Mozilla/5.0'],
        addedAt: Date.now(),
      },
    });

    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === 'register_range_proxy_target' ? freshProxyUri : undefined
    );

    const callOrder: string[] = [];
    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockImplementation(async () => {
      callOrder.push('changeOption');
      return 'OK';
    });
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockImplementation(async () => {
      callOrder.push('changeUri');
      return [1, 1];
    });
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause').mockImplementation(async () => {
      callOrder.push('unpause');
      return 'gid-stale';
    });

    const useTestStore = createDownloadTestStore({
      active: [
        {
          gid: 'gid-stale',
          status: 'paused',
          totalLength: '10000000',
          completedLength: '2000000',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [
            {
              path: '/downloads/video.mp4',
              length: '10000000',
              completedLength: '2000000',
              uris: [{ status: 'used', uri: staleProxyUri }],
            },
          ],
        },
      ],
    });

    await useTestStore.getState().resumeDownload('gid-stale');

    expect(changeOptionSpy).toHaveBeenCalledWith('gid-stale', { 'all-proxy': '' });
    expect(changeUriSpy).toHaveBeenCalledWith('gid-stale', 1, [staleProxyUri], [freshProxyUri]);
    expect(unpauseSpy).toHaveBeenCalledWith('gid-stale');
    expect(callOrder).toEqual(['changeOption', 'changeUri', 'unpause']);
  });

  it('fetchDownloads preserves original downloadUrl on completion and rebinds paused/waiting stale proxy URIs', async () => {
    setTauriWindow();

    const originalCompleteUrl = 'https://rr2---sn-abc.googlevideo.com/videoplayback?itag=137';
    const originalPausedUrl = 'https://rr3---sn-def.googlevideo.com/videoplayback?itag=140';
    const staleCompleteProxy = 'http://127.0.0.1:8888/stream/old-complete';
    const stalePausedProxy = 'http://127.0.0.1:8888/stream/old-paused';
    const freshPausedProxy = 'http://127.0.0.1:54321/stream/new-paused';

    const metaStore = await seedMeta({
      'gid-complete-proxy': {
        totalLength: '5000',
        completedLength: '5000',
        downloadUrl: originalCompleteUrl,
        addedAt: Date.now(),
      },
      'gid-paused-proxy': {
        totalLength: '9000',
        completedLength: '1000',
        downloadUrl: originalPausedUrl,
        headers: ['User-Agent: Mozilla/5.0'],
        addedAt: Date.now(),
      },
    });

    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'check_downloaded_file_exists') return true;
      if (cmd === 'register_range_proxy_target') return freshPausedProxy;
      return undefined;
    });

    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([
      {
        gid: 'gid-paused-proxy',
        status: 'paused',
        totalLength: '9000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [
          {
            path: '/downloads/audio.m4a',
            length: '9000',
            completedLength: '1000',
            uris: [{ status: 'used', uri: stalePausedProxy }],
          },
        ],
      },
    ]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      {
        gid: 'gid-complete-proxy',
        status: 'complete',
        totalLength: '5000',
        completedLength: '5000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [
          {
            path: '/downloads/video.mp4',
            length: '5000',
            completedLength: '5000',
            uris: [{ status: 'used', uri: staleCompleteProxy }],
          },
        ],
      },
    ]);
    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockResolvedValue('OK');
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    expect((await metaStore.get<CachedMeta>('gid-complete-proxy'))?.downloadUrl).toBe(
      originalCompleteUrl
    );
    expect(changeOptionSpy).toHaveBeenCalledWith('gid-paused-proxy', { 'all-proxy': '' });
    expect(changeUriSpy).toHaveBeenCalledTimes(1);
    expect(changeUriSpy).toHaveBeenCalledWith(
      'gid-paused-proxy',
      1,
      [stalePausedProxy],
      [freshPausedProxy]
    );
  });

  it('retries stale proxy rebinding on next resumeDownload if initial register_range_proxy_target fails', async () => {
    setTauriWindow();

    const originalUrl = 'https://rr4---sn-retry.googlevideo.com/videoplayback?itag=22';
    const staleProxy = 'http://127.0.0.1:7777/stream/old';
    const freshProxy = 'http://127.0.0.1:54321/stream/recovered';

    const metaStore = await seedMeta({
      'gid-retry-rebind': {
        totalLength: '10000',
        completedLength: '1000',
        downloadUrl: originalUrl,
        headers: [],
        addedAt: Date.now(),
      },
    });

    let shouldFail = true;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'register_range_proxy_target') {
        if (shouldFail) throw new Error('proxy temporarily unavailable');
        return freshProxy;
      }
      return undefined;
    });

    const changeOptionSpy = vi.spyOn(aria2Client, 'changeOption').mockResolvedValue('OK');
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);
    vi.spyOn(aria2Client, 'unpause').mockResolvedValue('gid-retry-rebind');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([
      {
        gid: 'gid-retry-rebind',
        status: 'active',
        totalLength: '10000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [
          {
            path: '/downloads/retry.mp4',
            length: '10000',
            completedLength: '1000',
            uris: [{ status: 'used', uri: staleProxy }],
          },
        ],
      },
    ]);

    const useTestStore = createDownloadTestStore({
      active: [
        {
          gid: 'gid-retry-rebind',
          status: 'paused',
          totalLength: '10000',
          completedLength: '1000',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [
            {
              path: '/downloads/retry.mp4',
              length: '10000',
              completedLength: '1000',
              uris: [{ status: 'used', uri: staleProxy }],
            },
          ],
        },
      ],
    });

    await useTestStore.getState().resumeDownload('gid-retry-rebind');
    expect(changeUriSpy).not.toHaveBeenCalled();
    expect(useTestStore.getState().engineStatus).toBe('connected');
    expect(
      useTestStore.getState().active.map((d) => ({ gid: d.gid, status: d.status }))
    ).toEqual([{ gid: 'gid-retry-rebind', status: 'active' }]);

    shouldFail = false;
    await useTestStore.getState().resumeDownload('gid-retry-rebind');
    expect(changeOptionSpy).toHaveBeenCalledWith('gid-retry-rebind', { 'all-proxy': '' });
    expect(changeUriSpy).toHaveBeenCalledTimes(1);
    expect(changeUriSpy).toHaveBeenCalledWith('gid-retry-rebind', 1, [staleProxy], [freshProxy]);
    expect((await metaStore.get<CachedMeta>('gid-retry-rebind'))?.downloadUrl).toBe(originalUrl);
  });

  it('redownload skips stale loopback proxy URIs when resolving download or source URLs', async () => {
    const realUrl = 'https://cdn.example.com/archive.tar.gz';
    const staleLoopback = 'http://127.0.0.1:9999/stream/dead-token';

    const metaStore = await seedMeta({
      'gid-redl': {
        totalLength: '2048',
        completedLength: '0',
        downloadUrl: staleLoopback,
        title: 'archive.tar.gz',
        dir: '/downloads',
        files: [
          {
            path: '/downloads/archive.tar.gz',
            length: '2048',
            completedLength: '0',
            uris: [
              { status: 'used', uri: staleLoopback },
              { status: 'waiting', uri: realUrl },
            ],
          },
        ],
        addedAt: Date.now(),
      },
    });

    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('gid-redl-new');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

    const useTestStore = createDownloadTestStore({
      failed: [
        {
          gid: 'gid-redl',
          status: 'error',
          totalLength: '2048',
          completedLength: '0',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [
            {
              path: '/downloads/archive.tar.gz',
              length: '2048',
              completedLength: '0',
              uris: [
                { status: 'used', uri: staleLoopback },
                { status: 'waiting', uri: realUrl },
              ],
            },
          ],
        },
      ],
    });

    await useTestStore.getState().redownload('gid-redl');

    expect(addUriSpy).toHaveBeenCalledTimes(1);
    expect(addUriSpy.mock.calls[0][0]).toEqual([realUrl]);
    expect((await metaStore.get<CachedMeta>('gid-redl-new'))?.downloadUrl).toBe(realUrl);
    expect(await metaStore.get('gid-redl')).toBeNull();
    expect(useTestStore.getState().downloadMetadata['gid-redl-new']?.title).toBe('archive.tar.gz');
  });
});
