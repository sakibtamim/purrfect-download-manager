import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { create, StoreApi } from 'zustand';
import {
  createDownloadSlice,
  DownloadDataSlice,
  _resetMetaStoreForTesting,
} from './downloadSlice';
import { createSettingsSlice, SettingsSlice } from './settingsSlice';
import { createUISlice, UISlice } from './uiSlice';
import { DownloadState } from '../types';
import { aria2Client } from '@/lib/aria2Client';
import {
  createDownloadTestStore,
  EMPTY_GLOBAL_STAT,
  installAria2CommandLog,
  makeTask,
  restoreWindow,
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

const originalWindow = (globalThis as unknown as { window?: unknown }).window;

beforeEach(() => {
  stubDefaultAria2();
});

afterEach(() => {
  restoreWindow(originalWindow);
  aria2Client.setUseMulticall(true);
});

describe('settingsSlice defaults', () => {
  it('initializes splitConnections to 32 and speedUnit to MBps by default', () => {
    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().splitConnections).toBe(32);
    expect(useTestStore.getState().speedUnit).toBe('MBps');
    expect(useTestStore.getState().dynamicConnections).toBe(true);
    expect(useTestStore.getState().closeToTray).toBe(true);
    expect(useTestStore.getState().minimizeToTray).toBe(false);
    expect(useTestStore.getState().freeMemoryInTray).toBe(false);
    expect(useTestStore.getState().startMinimized).toBe(false);
    expect(useTestStore.getState().showTaskbarProgress).toBe(true);
  });
});

describe('uiSlice defaults and viewMode switcher', () => {
  it('initializes viewMode to table and allows switching to cards', () => {
    const useTestStore = create<UISlice>()((set, get, api) =>
      createUISlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().viewMode).toBe('table');
    useTestStore.getState().setViewMode('cards');
    expect(useTestStore.getState().viewMode).toBe('cards');
  });
});

describe('downloadSlice metadata tracking', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    stubDefaultAria2();
  });

  it('stores sourceUrl and title in downloadMetadata on addDownload and clears on delete', async () => {
    let mockGidCounter = 1;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async () => `gid-${mockGidCounter++}`);

    const useTestStore = createDownloadTestStore();
    expect(useTestStore.getState().downloadMetadata).toEqual({});

    await useTestStore.getState().addDownload(
      'https://cdn.example.com/stream.mp4',
      [],
      '/tmp/downloads',
      'my-video.mp4',
      undefined,
      undefined,
      'https://youtube.com/watch?v=12345'
    );

    const meta = useTestStore.getState().downloadMetadata['gid-1'];
    expect(meta).toBeDefined();
    expect(meta?.sourceUrl).toBe('https://youtube.com/watch?v=12345');
    expect(meta?.title).toBe('my-video.mp4');

    await useTestStore.getState().deleteDownload('gid-1', false);
    expect(useTestStore.getState().downloadMetadata['gid-1']).toBeUndefined();
  });

  it('sanitizes path traversal in dual-stream muxed download filenames', async () => {
    const addUriCalls: { uris: string[]; options?: Record<string, unknown> }[] = [];
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (uris, options) => {
      addUriCalls.push({ uris, options: options as Record<string, unknown> });
      return `gid-${addUriCalls.length}`;
    });

    const useTestStore = createDownloadTestStore();

    await useTestStore.getState().addDownload(
      'https://video.example.com/video.mp4',
      [],
      '/tmp/downloads',
      '../../etc/cron.d/hack.mp4',
      'https://video.example.com/audio.m4a',
      undefined,
      'https://youtube.com/watch?v=exploit'
    );

    expect(addUriCalls.length).toBe(2);
    expect(addUriCalls[0].options?.['out']).toBe('hack.video.mp4');
    expect(addUriCalls[1].options?.['out']).toBe('hack.audio.m4a');
  });

  it('respects manual splitConnections up to 32 when dynamic scaling is disabled', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      capturedOptions = options as Record<string, unknown>;
      return 'gid-32';
    });

    const useTestStore = create<DownloadDataSlice & { splitConnections?: number; dynamicConnections?: boolean }>()(
      (set, get, api) => ({
        ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
        splitConnections: 32,
        dynamicConnections: false,
      })
    );

    await useTestStore.getState().addDownload(
      'https://cdn.example.com/gigabit-stream.bin',
      [],
      '/tmp/downloads',
      'gigabit.bin'
    );

    expect(capturedOptions?.['split']).toBe('32');
    expect(capturedOptions?.['max-connection-per-server']).toBe('16');
    expect(capturedOptions?.['min-split-size']).toBe('1M');
    expect(capturedOptions?.['stream-piece-selector']).toBe('inorder');
  });

  it('dynamically allocates 32 splits for YouTube streams', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      capturedOptions = options as Record<string, unknown>;
      return 'gid-yt';
    });

    const useTestStore = create<DownloadDataSlice & { splitConnections?: number; dynamicConnections?: boolean }>()(
      (set, get, api) => ({
        ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
        splitConnections: 16,
        dynamicConnections: true,
      })
    );

    await useTestStore.getState().addDownload(
      'https://rr1---sn-4g5ednks.googlevideo.com/videoplayback',
      [],
      '/tmp/downloads',
      'video.mp4',
      undefined,
      undefined,
      'https://www.youtube.com/watch?v=123'
    );

    expect(capturedOptions?.['split']).toBe('32');
    expect(capturedOptions?.['max-connection-per-server']).toBe('16');
    expect(capturedOptions?.['min-split-size']).toBe('1M');
    expect(capturedOptions?.['stream-piece-selector']).toBe('inorder');
    expect((capturedOptions?.['header'] as string[])?.some((h) => h.startsWith('User-Agent:'))).toBe(true);
  });

  it('allocates unthrottled 32 splits across all file sizes for line speed saturation', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      capturedOptions = options as Record<string, unknown>;
      return 'gid-size';
    });

    const useTestStore = create<DownloadDataSlice & { splitConnections?: number; dynamicConnections?: boolean }>()(
      (set, get, api) => ({
        ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
        splitConnections: 16,
        dynamicConnections: true,
      })
    );

    await useTestStore.getState().addDownload(
      'https://example.com/small.png',
      [],
      '/tmp/downloads',
      'small.png',
      undefined,
      undefined,
      undefined,
      1024 * 1024
    );
    expect(capturedOptions?.['split']).toBe('32');
    expect(capturedOptions?.['max-connection-per-server']).toBe('16');
    expect(capturedOptions?.['stream-piece-selector']).toBe('inorder');

    await useTestStore.getState().addDownload(
      'https://example.com/huge.iso',
      [],
      '/tmp/downloads',
      'huge.iso',
      undefined,
      undefined,
      undefined,
      1024 * 1024 * 1024
    );
    expect(capturedOptions?.['split']).toBe('32');
    expect(capturedOptions?.['max-connection-per-server']).toBe('16');
    expect(capturedOptions?.['stream-piece-selector']).toBe('inorder');
  });

  it('routes HLS manifest (.m3u8) to ytdlpClient instead of aria2', async () => {
    const { ytdlpClient } = await import('@/lib/ytdlpClient');
    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('gid-m3u8');
    const streamSpy = vi
      .spyOn(ytdlpClient, 'downloadMediaStream')
      .mockResolvedValue({ code: 0, stdout: '', stderr: '' });

    const useTestStore = createDownloadTestStore();

    await useTestStore.getState().addDownload(
      'https://manifest.googlevideo.com/playlist/index.m3u8',
      [],
      '/tmp',
      'video.m3u8'
    );

    expect(addUriSpy).not.toHaveBeenCalled();
    expect(streamSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://manifest.googlevideo.com/playlist/index.m3u8',
        outputDir: '/tmp',
        filename: 'video.m3u8',
      })
    );
    const ytdlpGid = Object.keys(useTestStore.getState().downloadMetadata).find((k) =>
      k.startsWith('ytdlp:')
    );
    expect(ytdlpGid).toBeTruthy();
    expect(useTestStore.getState().downloadMetadata[ytdlpGid!]?.title).toBe('video.m3u8');
  });

  it('initializes engineStatus to connecting and updates to connected on successful fetch', async () => {
    const useTestStore = createDownloadTestStore();

    expect(useTestStore.getState().engineStatus).toBe('connecting');
    expect(useTestStore.getState().engineError).toBeNull();

    await useTestStore.getState().fetchDownloads();

    expect(useTestStore.getState().engineStatus).toBe('connected');
    expect(useTestStore.getState().engineError).toBeNull();
  });

  it('surfaces engineStatus error when aria2 connection fails rather than silently swallowing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(aria2Client, 'tellActive').mockRejectedValue(
      new Error('fetch failed: Connection refused (127.0.0.1:6800)')
    );

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    expect(useTestStore.getState().engineStatus).toBe('error');
    expect(useTestStore.getState().engineError).toBe('fetch failed: Connection refused (127.0.0.1:6800)');
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to fetch aria2 status:',
      'fetch failed: Connection refused (127.0.0.1:6800)',
      expect.any(Error)
    );
  });

  it('allows updating engineStatus via setEngineStatus', () => {
    const useTestStore = createDownloadTestStore();

    useTestStore.getState().setEngineStatus('error', 'Port collision on 6800');
    expect(useTestStore.getState().engineStatus).toBe('error');
    expect(useTestStore.getState().engineError).toBe('Port collision on 6800');

    useTestStore.getState().setEngineStatus('connected');
    expect(useTestStore.getState().engineStatus).toBe('connected');
    expect(useTestStore.getState().engineError).toBeNull();
  });

  it('preserves prior descriptive engineError when fetchDownloads catches connection failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(aria2Client, 'tellActive').mockRejectedValue(new Error('generic fetch failed'));

    const useTestStore = createDownloadTestStore();
    useTestStore
      .getState()
      .setEngineStatus(
        'error',
        'Failed to find available port for aria2: all ports in range 6800-6820 are occupied'
      );

    await useTestStore.getState().fetchDownloads();

    expect(useTestStore.getState().engineStatus).toBe('error');
    expect(useTestStore.getState().engineError).toBe(
      'Failed to find available port for aria2: all ports in range 6800-6820 are occupied'
    );
  });
});

describe('Unified dual-stream encapsulation and tandem controls', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    aria2Client.setUseMulticall(false);
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    _resetMetaStoreForTesting();
  });

  it('filters companion audio tasks out of active/completed and combines metrics onto the video card', async () => {
    const mockVideo = makeTask({
      gid: 'vid-1',
      status: 'active',
      totalLength: '1000',
      completedLength: '500',
      downloadSpeed: '200',
      filePath: '/downloads/Movie.video.mp4',
    });
    const mockAudio = makeTask({
      gid: 'aud-1',
      status: 'active',
      totalLength: '500',
      completedLength: '250',
      downloadSpeed: '100',
      filePath: '/downloads/Movie.audio.m4a',
    });

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([mockVideo, mockAudio]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({
      downloadSpeed: '950',
      numActive: '2',
      numWaiting: '0',
      numStopped: '0',
    });

    const useTestStore = createDownloadTestStore({
      pendingMuxes: [
        { videoGid: 'vid-1', audioGid: 'aud-1', finalFilename: 'Movie.mp4', status: 'waiting' },
      ],
    });

    await useTestStore.getState().fetchDownloads();

    const active = useTestStore.getState().active;
    expect(active.map((d) => d.gid)).toEqual(['vid-1']);

    const videoDl = active[0];
    expect({
      totalLength: Number(videoDl.totalLength),
      completedLength: Number(videoDl.completedLength),
      downloadSpeed: Number(videoDl.downloadSpeed),
      normalizedPath: videoDl.files[0].path,
    }).toEqual({
      totalLength: Number(mockVideo.totalLength) + Number(mockAudio.totalLength),
      completedLength: Number(mockVideo.completedLength) + Number(mockAudio.completedLength),
      downloadSpeed: Number(mockVideo.downloadSpeed) + Number(mockAudio.downloadSpeed),
      normalizedPath: '/downloads/Movie.mp4',
    });
  });

  it('sets status to muxing when video and audio are completed and mux is active', async () => {
    const mockVideo = makeTask({
      gid: 'vid-2',
      status: 'complete',
      totalLength: '2000',
      filePath: '/downloads/Clip.video.mp4',
    });
    const mockAudio = makeTask({
      gid: 'aud-2',
      status: 'complete',
      totalLength: '500',
      filePath: '/downloads/Clip.audio.m4a',
    });

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([mockVideo, mockAudio]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({
      ...EMPTY_GLOBAL_STAT,
      numStopped: '2',
    });

    const useTestStore = createDownloadTestStore({
      pendingMuxes: [
        { videoGid: 'vid-2', audioGid: 'aud-2', finalFilename: 'Clip.mp4', status: 'muxing' },
      ],
    });

    await useTestStore.getState().fetchDownloads();

    const active = useTestStore.getState().active;
    expect(active).toHaveLength(1);
    expect(active[0].gid).toBe('vid-2');
    expect(active[0].status).toBe('muxing');
    expect(active[0].files[0].path).toBe('/downloads/Clip.mp4');
  });

  it('pauses, resumes, cancels, and deletes companion audio tasks in tandem with video tasks', async () => {
    const cmdLog = installAria2CommandLog();
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ ...EMPTY_GLOBAL_STAT });

    const useTestStore = createDownloadTestStore({
      pendingMuxes: [
        { videoGid: 'vid-3', audioGid: 'aud-3', finalFilename: 'Tandem.mp4', status: 'waiting' },
      ],
    });

    await useTestStore.getState().pauseDownload('vid-3');
    await useTestStore.getState().resumeDownload('vid-3');
    await useTestStore.getState().cancelDownload('vid-3');

    expect({
      paused: cmdLog.opsFor('pause'),
      resumed: cmdLog.opsFor('unpause'),
      removed: cmdLog.opsFor('remove'),
      muxRemaining: useTestStore.getState().pendingMuxes.some((m) => m.videoGid === 'vid-3'),
    }).toEqual({
      paused: ['vid-3', 'aud-3'],
      resumed: ['vid-3', 'aud-3'],
      removed: ['vid-3', 'aud-3'],
      muxRemaining: false,
    });
  });
});
