import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { create, StoreApi } from 'zustand';
import {
  createDownloadSlice,
  DownloadDataSlice,
  getMetaStore,
  _resetMetaStoreForTesting,
  CachedMeta,
  isGooglevideoUrl,
  buildMuxFfmpegArgs,
  getMuxAudioTracks,
  getMuxAudioGids,
} from './downloadSlice';
import { createSettingsSlice, SettingsSlice } from './settingsSlice';
import { createUISlice, UISlice } from './uiSlice';
import { DownloadState, PendingMux, StagedDownload } from '../types';
import { aria2Client, Aria2Download } from '@/lib/aria2Client';
import { UserAttentionType } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isPermissionGranted, sendNotification } from '@tauri-apps/plugin-notification';
import {
  getActiveHeaders,
} from './downloadMetaCache';
import {
  MAX_REBOUND_PROXY_GIDS,
  recordReboundProxyGid,
  hasReboundProxyGid,
  getReboundProxyGidCount,
  clearReboundProxyGids,
} from './rangeProxyHelpers';
import fs from 'fs';
import path from 'path';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

const mockWindow = {
  unminimize: vi.fn().mockResolvedValue(undefined),
  show: vi.fn().mockResolvedValue(undefined),
  setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
  setFocus: vi.fn().mockResolvedValue(undefined),
  requestUserAttention: vi.fn().mockResolvedValue(undefined),
};

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => mockWindow,
  UserAttentionType: {
    Critical: 1,
    Informational: 2,
  },
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: vi.fn().mockResolvedValue(true),
  requestPermission: vi.fn().mockResolvedValue('granted'),
  sendNotification: vi.fn(),
}));

beforeEach(() => {
  aria2Client.setUseMulticall(false);
  vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'purgeDownloadResult').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'pause').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'unpause').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);
  vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
  vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
  vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
  vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({
    downloadSpeed: '0',
    numActive: '0',
    numWaiting: '0',
    numStopped: '0',
  });
  vi.spyOn(aria2Client, 'getGlobalOption').mockResolvedValue({});
  globalThis.fetch = vi.fn().mockRejectedValue(new Error('Unexpected real network call in downloadSlice.test.ts'));
});

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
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
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });
  });

  it('stores sourceUrl and title in downloadMetadata on addDownload and clears on delete', async () => {
    let mockGidCounter = 1;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async () => `gid-${mockGidCounter++}`);
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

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

    // Simulate deleteDownload
    await useTestStore.getState().deleteDownload('gid-1', false);
    expect(useTestStore.getState().downloadMetadata['gid-1']).toBeUndefined();
  });

  it('sanitizes path traversal in dual-stream muxed download filenames', async () => {
    const addUriCalls: { uris: string[]; options?: Record<string, unknown> }[] = [];
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (uris, options) => {
      addUriCalls.push({ uris, options: options as Record<string, unknown> });
      return `gid-${addUriCalls.length}`;
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: []
    }));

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

    const useTestStore = create<DownloadDataSlice & { splitConnections?: number; dynamicConnections?: boolean }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      splitConnections: 32,
      dynamicConnections: false,
    }));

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

    const useTestStore = create<DownloadDataSlice & { splitConnections?: number; dynamicConnections?: boolean }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      splitConnections: 16,
      dynamicConnections: true,
    }));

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
    expect((capturedOptions?.['header'] as string[])?.some(h => h.startsWith('User-Agent:'))).toBe(true);
  });

  it('allocates unthrottled 32 splits across all file sizes for line speed saturation', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      capturedOptions = options as Record<string, unknown>;
      return 'gid-size';
    });

    const useTestStore = create<DownloadDataSlice & { splitConnections?: number; dynamicConnections?: boolean }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      splitConnections: 16,
      dynamicConnections: true,
    }));

    // Small file (< 5MB) -> 32 connections for maximum BDIX / line speed saturation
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

    // Huge file (> 500MB) -> 32 connections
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

  it('logs warning when attempting to add HLS manifest (.m3u8)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(aria2Client, 'addUri').mockResolvedValue('gid-m3u8');

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().addDownload(
      'https://manifest.googlevideo.com/playlist/index.m3u8',
      [],
      '/tmp',
      'video.m3u8'
    );

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Attempted to download HLS manifest directly with aria2:'),
      'https://manifest.googlevideo.com/playlist/index.m3u8'
    );
    expect(useTestStore.getState().downloadMetadata['gid-m3u8']?.title).toBe('video.m3u8');
  });

  it('initializes engineStatus to connecting and updates to connected on successful fetch', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().engineStatus).toBe('connecting');
    expect(useTestStore.getState().engineError).toBeNull();

    await useTestStore.getState().fetchDownloads();

    expect(useTestStore.getState().engineStatus).toBe('connected');
    expect(useTestStore.getState().engineError).toBeNull();
  });

  it('surfaces engineStatus error when aria2 connection fails rather than silently swallowing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(aria2Client, 'tellActive').mockRejectedValue(new Error('fetch failed: Connection refused (127.0.0.1:6800)'));

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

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
    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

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

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    useTestStore.getState().setEngineStatus('error', 'Failed to find available port for aria2: all ports in range 6800-6820 are occupied');

    await useTestStore.getState().fetchDownloads();

    expect(useTestStore.getState().engineStatus).toBe('error');
    expect(useTestStore.getState().engineError).toBe('Failed to find available port for aria2: all ports in range 6800-6820 are occupied');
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
    const mockVideo = {
      gid: 'vid-1',
      status: 'active' as const,
      totalLength: '1000',
      completedLength: '500',
      downloadSpeed: '200',
      dir: '/downloads',
      files: [{ path: '/downloads/Movie.video.mp4', length: '1000', completedLength: '500', uris: [] }]
    };
    const mockAudio = {
      gid: 'aud-1',
      status: 'active' as const,
      totalLength: '500',
      completedLength: '250',
      downloadSpeed: '100',
      dir: '/downloads',
      files: [{ path: '/downloads/Movie.audio.m4a', length: '500', completedLength: '250', uris: [] }]
    };

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([mockVideo, mockAudio]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '300', numActive: '2', numWaiting: '0', numStopped: '0' });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [{
        videoGid: 'vid-1',
        audioGid: 'aud-1',
        finalFilename: 'Movie.mp4',
        status: 'waiting'
      }]
    }));

    await useTestStore.getState().fetchDownloads();

    const active = useTestStore.getState().active;
    // Audio task must be completely hidden!
    expect(active.some(d => d.gid === 'aud-1')).toBe(false);
    expect(active.length).toBe(1);

    const videoDl = active[0];
    expect(videoDl.gid).toBe('vid-1');
    // Combined metrics
    expect(videoDl.totalLength).toBe('1500'); // 1000 + 500
    expect(videoDl.completedLength).toBe('750'); // 500 + 250
    expect(videoDl.downloadSpeed).toBe('300'); // 200 + 100
    // Normalized file path ends with finalFilename (Movie.mp4, NOT .video.mp4)
    expect(videoDl.files[0].path).toBe('/downloads/Movie.mp4');
  });

  it('sets status to muxing when video and audio are completed and mux is active', async () => {
    const mockVideo = {
      gid: 'vid-2',
      status: 'complete' as const,
      totalLength: '2000',
      completedLength: '2000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/Clip.video.mp4', length: '2000', completedLength: '2000', uris: [] }]
    };
    const mockAudio = {
      gid: 'aud-2',
      status: 'complete' as const,
      totalLength: '500',
      completedLength: '500',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/Clip.audio.m4a', length: '500', completedLength: '500', uris: [] }]
    };

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([mockVideo, mockAudio]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '2' });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [{
        videoGid: 'vid-2',
        audioGid: 'aud-2',
        finalFilename: 'Clip.mp4',
        status: 'muxing'
      }]
    }));

    await useTestStore.getState().fetchDownloads();

    // Actively muxing downloads stay in active downloads with status "muxing"
    const active = useTestStore.getState().active;
    expect(active.length).toBe(1);
    expect(active[0].gid).toBe('vid-2');
    expect(active[0].status).toBe('muxing');
    expect(active[0].files[0].path).toBe('/downloads/Clip.mp4');
  });

  it('pauses, resumes, cancels, and deletes companion audio tasks in tandem with video tasks', async () => {
    const pauseSpy = vi.spyOn(aria2Client, 'pause').mockResolvedValue('OK');
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause').mockResolvedValue('OK');
    const removeSpy = vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [{
        videoGid: 'vid-3',
        audioGid: 'aud-3',
        finalFilename: 'Tandem.mp4',
        status: 'waiting'
      }]
    }));

    // Pause
    await useTestStore.getState().pauseDownload('vid-3');
    expect(pauseSpy).toHaveBeenCalledWith('vid-3');
    expect(pauseSpy).toHaveBeenCalledWith('aud-3');

    // Resume
    await useTestStore.getState().resumeDownload('vid-3');
    expect(unpauseSpy).toHaveBeenCalledWith('vid-3');
    expect(unpauseSpy).toHaveBeenCalledWith('aud-3');

    // Cancel
    await useTestStore.getState().cancelDownload('vid-3');
    expect(removeSpy).toHaveBeenCalledWith('vid-3');
    expect(removeSpy).toHaveBeenCalledWith('aud-3');
    expect(useTestStore.getState().pendingMuxes.some(m => m.videoGid === 'vid-3')).toBe(false);
  });
});

describe('stageDownload and clearStagedDownload window elevation lifecycle', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
  });

  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
  });

  afterAll(() => {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
  });

  const sampleStaged: StagedDownload = {
    url: 'https://example.com/archive.tar.gz',
    filename: 'archive.tar.gz',
    headers: ['User-Agent: Mozilla/5.0'],
  };

  it('stores stagedDownload and clears state in non-Tauri environment', async () => {
    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().stagedDownload).toBeNull();

    await useTestStore.getState().stageDownload(sampleStaged);
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);

    await useTestStore.getState().clearStagedDownload();
    expect(useTestStore.getState().stagedDownload).toBeNull();
  });

  it('unminimizes, shows, focuses, and elevates window without revoking alwaysOnTop while staged', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().stageDownload(sampleStaged);

    expect(invoke).toHaveBeenCalledWith('raise_window');
    expect(mockWindow.unminimize).toHaveBeenCalledTimes(1);
    expect(mockWindow.show).toHaveBeenCalledTimes(1);
    expect(mockWindow.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(mockWindow.setFocus).toHaveBeenCalledTimes(1);
    expect(mockWindow.requestUserAttention).toHaveBeenCalledWith(UserAttentionType.Critical);

    // Crucial check: setAlwaysOnTop(false) MUST NOT be called while download is still staged!
    expect(mockWindow.setAlwaysOnTop).not.toHaveBeenCalledWith(false);
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
  });

  it('resets alwaysOnTop to false when clearStagedDownload is called', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().stageDownload(sampleStaged);
    expect(mockWindow.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(mockWindow.setAlwaysOnTop).not.toHaveBeenCalledWith(false);

    await useTestStore.getState().clearStagedDownload();
    expect(mockWindow.setAlwaysOnTop).toHaveBeenCalledWith(false);
    expect(useTestStore.getState().stagedDownload).toBeNull();
  });

  it('handles requestUserAttention rejection gracefully without throwing or blocking staging', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };
    mockWindow.requestUserAttention.mockRejectedValueOnce(new Error('Unsupported platform'));

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await expect(useTestStore.getState().stageDownload(sampleStaged)).resolves.not.toThrow();
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
    expect(mockWindow.setAlwaysOnTop).toHaveBeenCalledWith(true);
  });

  it('handles window unminimize/focus failures gracefully without throwing', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };
    mockWindow.unminimize.mockRejectedValueOnce(new Error('Compositor error'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await expect(useTestStore.getState().stageDownload(sampleStaged)).resolves.not.toThrow();
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
    expect(warnSpy).toHaveBeenCalledWith('Failed to focus window', expect.any(Error));
  });

  it('handles invoke(raise_window) failure gracefully and continues window elevation', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };
    vi.mocked(invoke).mockRejectedValueOnce(new Error('KWin DBus unavailable'));

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await expect(useTestStore.getState().stageDownload(sampleStaged)).resolves.not.toThrow();
    expect(mockWindow.unminimize).toHaveBeenCalledTimes(1);
    expect(mockWindow.show).toHaveBeenCalledTimes(1);
    expect(mockWindow.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
  });
});

describe('deleteDownload disk hygiene, mux stream cleanup, and directory removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    vi.mocked(sendNotification).mockClear();
    vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });
  });

  it('deletes normal single file and control file with task directory when removeLocalFile is true', async () => {
    const mockDl = {
      gid: 'dl-1',
      status: 'active' as const,
      totalLength: '100',
      completedLength: '50',
      downloadSpeed: '0',
      dir: '/custom/storage',
      files: [{ path: '/custom/storage/doc.pdf', length: '100', completedLength: '50', uris: [] }]
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        active: [mockDl]
      };
    });

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    expect(useTestStore.getState().active).toHaveLength(1);
    await useTestStore.getState().deleteDownload('dl-1', true);

    expect(invoke).toHaveBeenCalledWith('delete_downloaded_file', {
      path: '/custom/storage/doc.pdf',
      customDir: '/custom/storage'
    });
    expect(invoke).toHaveBeenCalledWith('delete_downloaded_file', {
      path: '/custom/storage/doc.pdf.aria2',
      customDir: '/custom/storage'
    });
    expect(useTestStore.getState().active).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['dl-1']).toBe(undefined);
  });

  it('cleans up intermediate video and audio stream fragments when deleting pending muxed download', async () => {
    const mockVideo = {
      gid: 'vid-m1',
      status: 'active' as const,
      totalLength: '1000',
      completedLength: '500',
      downloadSpeed: '0',
      dir: '/media/videos',
      files: [{ path: '/media/videos/FullMovie.mp4', length: '1000', completedLength: '500', uris: [] }]
    };
    const mockAudio = {
      gid: 'aud-m1',
      status: 'active' as const,
      totalLength: '200',
      completedLength: '100',
      downloadSpeed: '0',
      dir: '/media/videos',
      files: [{ path: '/media/videos/FullMovie.audio.m4a', length: '200', completedLength: '100', uris: [] }]
    };

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        active: [mockVideo],
        pendingMuxes: [{
          videoGid: 'vid-m1',
          audioGid: 'aud-m1',
          finalFilename: 'FullMovie.mp4',
          status: 'waiting'
        }]
      };
    });

    // Provide companion audio in allDownloads lookup
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([mockVideo, mockAudio]);

    await useTestStore.getState().deleteDownload('vid-m1', true);

    const invokedCalls = vi.mocked(invoke).mock.calls
      .filter(call => call[0] === 'delete_downloaded_file')
      .map(call => (call[1] as { path: string; customDir: string }).path);

    expect(invokedCalls).toContain('/media/videos/FullMovie.mp4');
    expect(invokedCalls).toContain('/media/videos/FullMovie.video.mp4');
    expect(invokedCalls).toContain('/media/videos/FullMovie.audio.m4a');
    expect(invokedCalls).toContain('/media/videos/FullMovie.video.mp4.aria2');
    expect(invokedCalls).toContain('/media/videos/FullMovie.audio.m4a.aria2');
    expect(useTestStore.getState().pendingMuxes.some(m => m.videoGid === 'vid-m1')).toBe(false);
  });

  it('cleans up multi-file folder when multi-file download is deleted with removeLocalFile is true', async () => {
    const mockTorrent = {
      gid: 'torrent-1',
      status: 'complete' as const,
      totalLength: '5000',
      completedLength: '5000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [
        { path: '/downloads/Ubuntu-Release/ubuntu.iso', length: '4000', completedLength: '4000', uris: [] },
        { path: '/downloads/Ubuntu-Release/SHA256SUMS', length: '1000', completedLength: '1000', uris: [] }
      ]
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        completed: [mockTorrent]
      };
    });

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    await useTestStore.getState().deleteDownload('torrent-1', true);

    const invokedCalls = vi.mocked(invoke).mock.calls
      .filter(call => call[0] === 'delete_downloaded_file')
      .map(call => (call[1] as { path: string; customDir: string }).path);

    expect(invokedCalls).toContain('/downloads/Ubuntu-Release/ubuntu.iso');
    expect(invokedCalls).toContain('/downloads/Ubuntu-Release/SHA256SUMS');
    expect(invokedCalls).toContain('/downloads/Ubuntu-Release');
    expect(useTestStore.getState().downloadMetadata['torrent-1']).toBeUndefined();
  });

  it('does not invoke delete_downloaded_file when removeLocalFile is false', async () => {
    const mockDl = {
      gid: 'dl-keep',
      status: 'complete' as const,
      totalLength: '100',
      completedLength: '100',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/keep.txt', length: '100', completedLength: '100', uris: [] }]
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        completed: [mockDl]
      };
    });

    expect(useTestStore.getState().completed).toHaveLength(1);
    await useTestStore.getState().deleteDownload('dl-keep', false);

    expect(invoke).not.toHaveBeenCalledWith('delete_downloaded_file', expect.anything());
    expect(useTestStore.getState().completed).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['dl-keep']).toBe(undefined);
  });

  it('cleans up multi-file folder when a download has a single file in a dedicated subfolder', async () => {
    const mockSingleFileTorrent = {
      gid: 'single-torrent',
      status: 'complete' as const,
      totalLength: '2000',
      completedLength: '2000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [
        { path: '/downloads/SingleRelease/movie.mkv', length: '2000', completedLength: '2000', uris: [] }
      ]
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        completed: [mockSingleFileTorrent]
      };
    });

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    await useTestStore.getState().deleteDownload('single-torrent', true);

    const invokedCalls = vi.mocked(invoke).mock.calls
      .filter(call => call[0] === 'delete_downloaded_file')
      .map(call => (call[1] as { path: string; customDir: string }).path);

    expect(invokedCalls).toContain('/downloads/SingleRelease/movie.mkv');
    expect(invokedCalls).toContain('/downloads/SingleRelease');
    expect(useTestStore.getState().completed).toHaveLength(0);
    expect(useTestStore.getState().downloadMetadata['single-torrent']).toBeUndefined();
  });

  it('calls aria2 removeDownloadResult on active tasks to prevent task re-appearance in fetchDownloads', async () => {
    const mockActiveDl = {
      gid: 'active-task',
      status: 'active' as const,
      totalLength: '1000',
      completedLength: '200',
      downloadSpeed: '100',
      dir: '/downloads',
      files: [{ path: '/downloads/file.bin', length: '1000', completedLength: '200', uris: [] }]
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        active: [mockActiveDl]
      };
    });

    await useTestStore.getState().deleteDownload('active-task', false);

    expect(aria2Client.remove).toHaveBeenCalledWith('active-task');
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('active-task');
    expect(useTestStore.getState().active).toEqual([]);
    expect(useTestStore.getState().downloadMetadata['active-task']).toBeUndefined();
  });

  it('cleans up completed and orphaned metadata records on clearCompletedDownloads without purging failed items', async () => {
    const removeResultSpy = vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    const purgeSpy = vi.spyOn(aria2Client, 'purgeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });

    const metaStore = await getMetaStore();
    await metaStore.set('completed-gid-1', { title: 'file1.zip', sourceUrl: 'https://example.com/1', status: 'complete' });
    await metaStore.set('orphaned-gid-2', { title: 'file2.zip', sourceUrl: 'https://example.com/2' });
    await metaStore.set('failed-gid-3', { title: 'broken.zip', sourceUrl: 'https://example.com/3', status: 'error' });
    await metaStore.save();

    const mockCompletedDl: Aria2Download = {
      gid: 'completed-gid-1',
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/file1.zip', length: '1000', completedLength: '1000', uris: [] }],
    };

    const mockFailedDl: Aria2Download = {
      gid: 'failed-gid-3',
      status: 'error',
      totalLength: '500',
      completedLength: '100',
      downloadSpeed: '0',
      dir: '/downloads',
      errorMessage: 'Server returned 404',
      files: [{ path: '/downloads/broken.zip', length: '500', completedLength: '100', uris: [] }],
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        completed: [mockCompletedDl],
        failed: [mockFailedDl],
        downloadMetadata: {
          'completed-gid-1': { title: 'file1.zip' },
          'orphaned-gid-2': { title: 'file2.zip' },
          'failed-gid-3': { title: 'broken.zip' },
        },
      };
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
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });

    const metaStore = await getMetaStore();
    await metaStore.set('video-gid-100', { title: 'video.mp4', sourceUrl: 'https://youtube.com/v' });
    await metaStore.set('audio-gid-100', { title: 'audio.m4a', sourceUrl: 'https://youtube.com/a' });
    await metaStore.set('completed-clean-1', { title: 'other.iso' });
    await metaStore.save();

    const mockCompletedVideo: Aria2Download = {
      gid: 'video-gid-100',
      status: 'complete',
      totalLength: '2000',
      completedLength: '2000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/video.mp4', length: '2000', completedLength: '2000', uris: [] }],
    };

    const mockOtherCompleted: Aria2Download = {
      gid: 'completed-clean-1',
      status: 'complete',
      totalLength: '500',
      completedLength: '500',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/other.iso', length: '500', completedLength: '500', uris: [] }],
    };

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        completed: [mockCompletedVideo, mockOtherCompleted],
        pendingMuxes: [
          { videoGid: 'video-gid-100', audioGid: 'audio-gid-100', finalFilename: 'video_final.mp4', status: 'muxing' },
        ],
        downloadMetadata: {
          'video-gid-100': { title: 'video.mp4' },
          'audio-gid-100': { title: 'audio.m4a' },
          'completed-clean-1': { title: 'other.iso' },
        },
      };
    });

    await useTestStore.getState().clearCompletedDownloads();

    // The clean completed download was removed
    expect(useTestStore.getState().downloadMetadata['completed-clean-1']).toBeUndefined();
    expect(await metaStore.get('completed-clean-1')).toBeNull();

    // The in-flight pending mux video and audio downloads were preserved
    expect(useTestStore.getState().downloadMetadata['video-gid-100']).toEqual({ title: 'video.mp4' });
    expect(useTestStore.getState().downloadMetadata['audio-gid-100']).toEqual({ title: 'audio.m4a' });
    expect(await metaStore.get('video-gid-100')).not.toBeNull();
    expect(await metaStore.get('audio-gid-100')).not.toBeNull();
  });
});

describe('Persistent completed download rehydration across app restarts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    vi.mocked(sendNotification).mockClear();
    vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });
  });

  it('rehydrates completed downloads from metaStore when aria2Client.tellStopped returns []', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('persisted-gid-1', {
      status: 'complete',
      totalLength: '10485760',
      completedLength: '10485760',
      title: 'archive.tar.gz',
      path: '/downloads/archive.tar.gz',
      dir: '/downloads',
      sourceUrl: 'https://example.com/archive.tar.gz',
      addedAt: 1700000000000,
      files: [{
        path: '/downloads/archive.tar.gz',
        length: '10485760',
        completedLength: '10485760',
        uris: [{ status: 'used', uri: 'https://example.com/archive.tar.gz' }],
      }],
    });
    // Incomplete download in metaStore should NOT be rehydrated
    await metaStore.set('incomplete-gid-2', {
      status: 'active',
      totalLength: '10000',
      completedLength: '5000',
      title: 'incomplete.iso',
      path: '/downloads/incomplete.iso',
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(1);
    expect(completed[0].gid).toBe('persisted-gid-1');
    expect(completed[0].status).toBe('complete');
    expect(completed[0].totalLength).toBe('10485760');
    expect(completed[0].completedLength).toBe('10485760');
    expect(completed[0].downloadSpeed).toBe('0');
    expect(completed[0].dir).toBe('/downloads');
    expect(completed[0].files[0].path).toBe('/downloads/archive.tar.gz');
    expect(completed[0].addedAt).toBe(1700000000000);

    const meta = useTestStore.getState().downloadMetadata['persisted-gid-1'];
    expect(meta).toBeDefined();
    expect(meta?.title).toBe('archive.tar.gz');
    expect(meta?.sourceUrl).toBe('https://example.com/archive.tar.gz');

    // Incomplete task must not be in active or completed
    expect(useTestStore.getState().active).toEqual([]);
    expect(useTestStore.getState().downloadMetadata['incomplete-gid-2']).toBeUndefined();
  });

  it('rehydrates completed downloads matching totalLength === completedLength when status field was omitted', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('legacy-gid-1', {
      totalLength: '5000',
      completedLength: '5000',
      title: 'legacy.bin',
      path: '/downloads/legacy.bin',
      dir: '/downloads',
      addedAt: 1700000001000,
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(1);
    expect(completed[0].gid).toBe('legacy-gid-1');
    expect(completed[0].status).toBe('complete');
    expect(completed[0].files[0].path).toBe('/downloads/legacy.bin');
  });

  it('preserves both live aria2 completed downloads and persisted rehydrated downloads without duplicates', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('persisted-gid-1', {
      status: 'complete',
      totalLength: '2000',
      completedLength: '2000',
      title: 'persisted.pdf',
      path: '/downloads/persisted.pdf',
      dir: '/downloads',
      addedAt: 1000,
    });
    await metaStore.set('live-gid-2', {
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      title: 'live.pdf',
      path: '/downloads/live.pdf',
      dir: '/downloads',
      addedAt: 2000,
    });
    await metaStore.save();

    const liveDl: Aria2Download = {
      gid: 'live-gid-2',
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/live.pdf', length: '4000', completedLength: '4000', uris: [] }],
      addedAt: 2000,
    };
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([liveDl]);

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    expect(completed).toHaveLength(2);
    // Verified no duplicate GIDs
    const gids = completed.map(d => d.gid);
    expect(gids).toContain('live-gid-2');
    expect(gids).toContain('persisted-gid-1');
    expect(new Set(gids).size).toBe(2);

    // Verified chronological sorting (addedAt descending: 2000 before 1000)
    expect(completed[0].gid).toBe('live-gid-2');
    expect(completed[1].gid).toBe('persisted-gid-1');
  });

  it('successfully deletes a rehydrated download and removes it from metaStore', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('to-delete-gid', {
      status: 'complete',
      totalLength: '8000',
      completedLength: '8000',
      title: 'remove-me.iso',
      path: '/downloads/remove-me.iso',
      dir: '/downloads',
      addedAt: 1500,
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    // Rehydrate first
    await useTestStore.getState().fetchDownloads();
    expect(useTestStore.getState().completed).toHaveLength(1);
    expect(useTestStore.getState().completed[0].gid).toBe('to-delete-gid');

    // Delete with removeLocalFile = true
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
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
      files: [{
        path: '/media/downloads/song.flac',
        length: '123456',
        completedLength: '123456',
        uris: [{ status: 'used', uri: 'https://example.com/song.flac' }],
      }],
    };
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([completedAria2Task]);

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const metaStore = await getMetaStore();
    interface PersistedTaskMeta {
      status?: string;
      dir?: string;
      path?: string;
      title?: string;
      files?: { path: string }[];
    }
    const cached = await metaStore.get<PersistedTaskMeta>('live-task-1');
    expect(cached).toBeDefined();
    expect(cached?.status).toBe('complete');
    expect(cached?.dir).toBe('/media/downloads');
    expect(cached?.path).toBe('/media/downloads/song.flac');
    expect(cached?.title).toBe('song.flac');
    expect(cached?.files).toHaveLength(1);
    expect(cached?.files?.[0].path).toBe('/media/downloads/song.flac');
  });

  it('retains completed downloads in metaStore with fileMissing: true when file does not exist on disk in Tauri environment', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('missing-1', {
      status: 'complete',
      totalLength: '10000000',
      completedLength: '10000000',
      title: 'deleted-movie.mp4',
      path: '/downloads/deleted-movie.mp4',
      dir: '/downloads',
      sourceUrl: 'https://example.com/deleted-movie.mp4',
    });
    await metaStore.set('existing-1', {
      status: 'complete',
      totalLength: '20000000',
      completedLength: '20000000',
      title: 'real-movie.mp4',
      path: '/downloads/real-movie.mp4',
      dir: '/downloads',
      sourceUrl: 'https://example.com/real-movie.mp4',
    });
    await metaStore.save();

    const originalWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };

    try {

      vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === 'check_downloaded_file_exists') {
          const p = (args as { path: string }).path;
          return p.includes('real-movie.mp4');
        }
        return undefined;
      });

      const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
        createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
      );

      await useTestStore.getState().fetchDownloads();

      // missing-1 is retained in completed list with fileMissing: true
      const completed = useTestStore.getState().completed;
      expect(completed).toHaveLength(2);
      const missingDl = completed.find(d => d.gid === 'missing-1');
      const existingDl = completed.find(d => d.gid === 'existing-1');
      expect(missingDl).toBeDefined();
      expect(missingDl?.fileMissing).toBe(true);
      expect(existingDl).toBeDefined();
      expect(existingDl?.fileMissing).toBe(false);

      // Verify metaStore retained the record with fileMissing: true
      const cachedMissing = await metaStore.get<{ fileMissing?: boolean }>('missing-1');
      expect(cachedMissing).not.toBeNull();
      expect(cachedMissing?.fileMissing).toBe(true);

      // Test redownload action for the missing file
      const addSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('new-gid-99');
      await useTestStore.getState().redownload('missing-1');
      expect(addSpy).toHaveBeenCalled();
      // After redownload, old missing record is cleaned up
      expect(await metaStore.get('missing-1')).toBeNull();
    } finally {
      (globalThis as unknown as { window?: unknown }).window = originalWindow;
    }
  });

  it('rehydrates cancelled downloads into the failed list with status removed across app restarts', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('cancelled-gid-1', {
      status: 'removed',
      totalLength: '50000',
      completedLength: '12000',
      title: 'cancelled-installer.exe',
      sourceUrl: 'https://example.com/cancelled.exe',
      addedAt: 1600000000000,
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const failed = useTestStore.getState().failed;
    expect(failed).toHaveLength(1);
    expect(failed[0].gid).toBe('cancelled-gid-1');
    expect(failed[0].status).toBe('removed');
    expect(failed[0].errorMessage).toBe('Download was cancelled');
    expect(useTestStore.getState().downloadMetadata['cancelled-gid-1']?.title).toBe('cancelled-installer.exe');
  });

  it('updates muxProgress on video cards while actively muxing', async () => {
    const mockVideo = {
      gid: 'vid-mux-1',
      status: 'complete' as const,
      totalLength: '2000',
      completedLength: '2000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/Clip.video.mp4', length: '2000', completedLength: '2000', uris: [] }]
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([mockVideo]);

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [{
        videoGid: 'vid-mux-1',
        audioGid: 'aud-mux-1',
        finalFilename: 'Clip.mp4',
        status: 'muxing',
        progress: 68
      }]
    }));

    await useTestStore.getState().fetchDownloads();

    const active = useTestStore.getState().active;
    expect(active).toHaveLength(1);
    expect(active[0].status).toBe('muxing');
    expect(active[0].muxProgress).toBe(68);
  });

  it('redownload uses direct downloadUrl over webpage sourceUrl and passes preserved headers', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('corrupt-or-webpage-gid', {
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
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const addSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('new-gid-101');
    await useTestStore.getState().redownload('corrupt-or-webpage-gid');

    expect(addSpy).toHaveBeenCalledWith(
      ['http://new.circleftp.net/download/movie.mkv'],
      expect.objectContaining({
        header: expect.arrayContaining([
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

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const completed = useTestStore.getState().completed;
    const trapDl = completed.find(d => d.gid === 'html-trap-gid');
    expect(trapDl).toBeDefined();
    expect(trapDl?.fileCorrupt).toBe(true);
    expect(trapDl?.fileMissing).toBe(true);

    const metaStore = await getMetaStore();
    const cached = await metaStore.get<CachedMeta>('html-trap-gid');
    expect(cached?.isCorrupted).toBe(true);
    expect(cached?.fileMissing).toBe(true);
  });

  it('addDownload stores downloadUrl and headers in metaStore', async () => {
    const metaStore = await getMetaStore();
    vi.spyOn(aria2Client, 'addUri').mockResolvedValue('new-gid-meta-check');

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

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
    expect(cached).toBeDefined();
    expect(cached?.downloadUrl).toBe('https://example.com/stream/file.zip');
    expect(cached?.sourceUrl).toBe('https://example.com/downloads/page/123');
    // Sensitive auth headers are stripped before persisting to download-meta.json
    expect(cached?.headers).toEqual(['X-Custom-Header: value']);
    expect(getActiveHeaders('new-gid-meta-check')).toEqual([
      'Authorization: Bearer test-token',
      'X-Custom-Header: value',
    ]);
    expect(cached?.title).toBe('archive.zip');
  });

  it('fetchDownloads enforces strict mutual exclusivity and deduplication across active, completed, and failed', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([
      {
        gid: 'overlap-gid-1',
        status: 'active',
        totalLength: '1000',
        completedLength: '500',
        downloadSpeed: '100',
        dir: '/downloads',
        files: [{ path: '/downloads/active.zip', length: '1000', completedLength: '500', uris: [] }],
      },
      {
        gid: 'overlap-gid-1',
        status: 'active',
        totalLength: '1000',
        completedLength: '500',
        downloadSpeed: '100',
        dir: '/downloads',
        files: [{ path: '/downloads/active.zip', length: '1000', completedLength: '500', uris: [] }],
      },
    ]);

    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      {
        gid: 'overlap-gid-1',
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/active.zip', length: '1000', completedLength: '1000', uris: [] }],
      },
      {
        gid: 'overlap-gid-2',
        status: 'complete',
        totalLength: '2000',
        completedLength: '2000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/completed.zip', length: '2000', completedLength: '2000', uris: [] }],
      },
      {
        gid: 'overlap-gid-2',
        status: 'complete',
        totalLength: '2000',
        completedLength: '2000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/completed.zip', length: '2000', completedLength: '2000', uris: [] }],
      },
      {
        gid: 'overlap-gid-2',
        status: 'removed',
        totalLength: '2000',
        completedLength: '2000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/completed.zip', length: '2000', completedLength: '2000', uris: [] }],
      },
      {
        gid: 'overlap-gid-3',
        status: 'error',
        totalLength: '3000',
        completedLength: '0',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/failed.zip', length: '3000', completedLength: '0', uris: [] }],
      },
      {
        gid: 'overlap-gid-3',
        status: 'error',
        totalLength: '3000',
        completedLength: '0',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/failed.zip', length: '3000', completedLength: '0', uris: [] }],
      },
    ]);

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const { active, completed, failed } = useTestStore.getState();

    // overlap-gid-1 must be deduplicated and only in active
    expect(active.filter(d => d.gid === 'overlap-gid-1').length).toBe(1);
    expect(completed.some(d => d.gid === 'overlap-gid-1')).toBe(false);
    expect(failed.some(d => d.gid === 'overlap-gid-1')).toBe(false);

    // overlap-gid-2 must be deduplicated and only in completed
    expect(completed.filter(d => d.gid === 'overlap-gid-2').length).toBe(1);
    expect(failed.some(d => d.gid === 'overlap-gid-2')).toBe(false);

    // overlap-gid-3 must be deduplicated and only in failed
    expect(failed.filter(d => d.gid === 'overlap-gid-3').length).toBe(1);

    // Mutual exclusivity assertion
    const allGids = [...active.map(d => d.gid), ...completed.map(d => d.gid), ...failed.map(d => d.gid)];
    const uniqueGids = new Set(allGids);
    expect(allGids.length).toBe(3);
    expect(allGids.length).toBe(uniqueGids.size);
  });

  it('fetchDownloads does not rehydrate a removed download into completed when totalLength equals completedLength', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);

    const metaStore = await getMetaStore();
    await metaStore.set('cancelled-867-gid', {
      status: 'removed',
      title: 'cancelled-file.zip',
      totalLength: '867',
      completedLength: '867',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();

    const { completed, failed } = useTestStore.getState();
    expect(completed.some(d => d.gid === 'cancelled-867-gid')).toBe(false);
    expect(failed.some(d => d.gid === 'cancelled-867-gid')).toBe(true);
  });

  it('fetchDownloads reconstructs pendingMuxes from metaStore across page reload', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([
      {
        gid: 'reconstruct-vid',
        status: 'active',
        totalLength: '2000',
        completedLength: '1000',
        downloadSpeed: '50',
        dir: '/downloads',
        files: [{ path: '/downloads/movie.video.mp4', length: '2000', completedLength: '1000', uris: [] }],
      },
      {
        gid: 'reconstruct-aud',
        status: 'active',
        totalLength: '500',
        completedLength: '250',
        downloadSpeed: '10',
        dir: '/downloads',
        files: [{ path: '/downloads/movie.audio.m4a', length: '500', completedLength: '250', uris: [] }],
      },
    ]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);

    const metaStore = await getMetaStore();
    await metaStore.set('reconstruct-vid', {
      companionGid: 'reconstruct-aud',
      muxFinalFilename: 'movie.mp4',
      totalLength: '2000',
      completedLength: '1000',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [], // Empty initially (e.g. fresh reload)
    }));

    await useTestStore.getState().fetchDownloads();

    const { active } = useTestStore.getState();
    // Video should be in active list, and companion audio filtered out
    expect(active.some(d => d.gid === 'reconstruct-vid')).toBe(true);
    expect(active.some(d => d.gid === 'reconstruct-aud')).toBe(false);
  });

  it('correctly assigns video and audio roles when audio task appears first in allDownloads', async () => {
    const audioTask: Aria2Download = {
      gid: 'audio-task-first',
      status: 'active',
      totalLength: '1000',
      completedLength: '500',
      downloadSpeed: '50',
      dir: '/downloads',
      files: [{ path: '/downloads/my-video.audio.m4a', length: '1000', completedLength: '500', uris: [] }],
    };
    const videoTask: Aria2Download = {
      gid: 'video-task-second',
      status: 'active',
      totalLength: '4000',
      completedLength: '2000',
      downloadSpeed: '200',
      dir: '/downloads',
      files: [{ path: '/downloads/my-video.video.mp4', length: '4000', completedLength: '2000', uris: [] }],
    };

    // Notice audio task is first in tellActive array!
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([audioTask, videoTask]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);

    const metaStore = await getMetaStore();
    await metaStore.set('video-task-second', {
      companionAudioGid: 'audio-task-first',
      companionGid: 'audio-task-first',
      muxFinalFilename: 'my-video.mp4',
      totalLength: '4000',
      completedLength: '2000',
      addedAt: 1000,
    });
    await metaStore.set('audio-task-first', {
      companionVideoGid: 'video-task-second',
      isCompanionAudio: true,
      companionGid: 'video-task-second',
      muxFinalFilename: 'my-video.mp4',
      totalLength: '1000',
      completedLength: '500',
      addedAt: 1000,
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();

    const { active, completed, failed, pendingMuxes } = useTestStore.getState();

    // Verify pendingMuxes has exactly 1 entry with correct video and audio role assignment
    expect(pendingMuxes).toHaveLength(1);
    expect(pendingMuxes[0].videoGid).toBe('video-task-second');
    expect(pendingMuxes[0].audioGid).toBe('audio-task-first');
    expect(pendingMuxes[0].finalFilename).toBe('my-video.mp4');

    // Video should be in active list, and companion audio filtered out from all UI lists
    expect(active).toHaveLength(1);
    expect(active[0].gid).toBe('video-task-second');
    expect(active.some(d => d.gid === 'audio-task-first')).toBe(false);
    expect(completed.some(d => d.gid === 'audio-task-first')).toBe(false);
    expect(failed.some(d => d.gid === 'audio-task-first')).toBe(false);

    // Aggregated video progress: total and completed lengths and speeds combined
    expect(active[0].totalLength).toBe('5000');
    expect(active[0].completedLength).toBe('2500');
    expect(active[0].downloadSpeed).toBe('250');
    expect(active[0].files[0].path).toBe('/downloads/my-video.mp4');
  });

  it('backward compatibility: correctly assigns video and audio roles when audio task appears first with legacy metadata', async () => {
    const audioTask: Aria2Download = {
      gid: 'legacy-aud-1',
      status: 'active',
      totalLength: '1500',
      completedLength: '750',
      downloadSpeed: '30',
      dir: '/downloads',
      files: [{ path: '/downloads/legacy.audio.m4a', length: '1500', completedLength: '750', uris: [] }],
    };
    const videoTask: Aria2Download = {
      gid: 'legacy-vid-1',
      status: 'active',
      totalLength: '6000',
      completedLength: '3000',
      downloadSpeed: '120',
      dir: '/downloads',
      files: [{ path: '/downloads/legacy.video.mp4', length: '6000', completedLength: '3000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([audioTask, videoTask]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);

    const metaStore = await getMetaStore();
    // Legacy metadata only has companionGid and muxFinalFilename (no companionAudioGid / companionVideoGid)
    await metaStore.set('legacy-vid-1', {
      companionGid: 'legacy-aud-1',
      muxFinalFilename: 'legacy.mp4',
      downloadUrl: 'https://rr1---sn.googlevideo.com/videoplayback?itag=137',
      totalLength: '6000',
      completedLength: '3000',
      addedAt: 2000,
    });
    await metaStore.set('legacy-aud-1', {
      companionGid: 'legacy-vid-1',
      muxFinalFilename: 'legacy.mp4',
      downloadUrl: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140',
      totalLength: '1500',
      completedLength: '750',
      addedAt: 2000,
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();

    const { active, pendingMuxes } = useTestStore.getState();
    expect(pendingMuxes).toHaveLength(1);
    expect(pendingMuxes[0].videoGid).toBe('legacy-vid-1');
    expect(pendingMuxes[0].audioGid).toBe('legacy-aud-1');
    expect(active).toHaveLength(1);
    expect(active[0].gid).toBe('legacy-vid-1');
    expect(active.some(d => d.gid === 'legacy-aud-1')).toBe(false);
  });

  it('addDownload stores companionAudioGid on video task and companionVideoGid/isCompanionAudio on audio task', async () => {
    let callCount = 0;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async () => {
      callCount++;
      return callCount === 1 ? 'yt-vid-gid' : 'yt-aud-gid';
    });

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().addDownload(
      'https://rr1---sn.googlevideo.com/videoplayback?itag=137',
      [],
      '/downloads',
      'YouTube Video.mp4',
      'https://rr1---sn.googlevideo.com/videoplayback?itag=140',
      undefined,
      'https://www.youtube.com/watch?v=abcdef'
    );

    const metaStore = await getMetaStore();
    const vidMeta = await metaStore.get<CachedMeta>('yt-vid-gid');
    const audMeta = await metaStore.get<CachedMeta>('yt-aud-gid');

    expect(vidMeta).toBeDefined();
    expect(vidMeta?.companionAudioGid).toBe('yt-aud-gid');
    expect(vidMeta?.companionGid).toBe('yt-aud-gid');
    expect(vidMeta?.muxFinalFilename).toBe('YouTube Video.mp4');

    expect(audMeta).toBeDefined();
    expect(audMeta?.companionVideoGid).toBe('yt-vid-gid');
    expect(audMeta?.isCompanionAudio).toBe(true);
    expect(audMeta?.companionGid).toBe('yt-vid-gid');
    expect(audMeta?.muxFinalFilename).toBe('YouTube Video.mp4');
  });

  it('resolves pendingMuxes when completed downloads fallback to metaStore if files exist on disk', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([
      {
        gid: 'fallback-vid-gid',
        status: 'active',
        totalLength: '8000',
        completedLength: '8000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/clip.video.mp4', length: '8000', completedLength: '8000', uris: [] }],
      },
      {
        gid: 'fallback-aud-gid',
        status: 'active',
        totalLength: '2000',
        completedLength: '2000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/clip.audio.m4a', length: '2000', completedLength: '2000', uris: [] }],
      },
    ]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);

    const metaStore = await getMetaStore();
    await metaStore.set('fallback-vid-gid', {
      status: 'complete',
      totalLength: '8000',
      completedLength: '8000',
      path: '/downloads/clip.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'fallback-aud-gid',
      companionGid: 'fallback-aud-gid',
      muxFinalFilename: 'clip.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('fallback-aud-gid', {
      status: 'complete',
      totalLength: '2000',
      completedLength: '2000',
      path: '/downloads/clip.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'fallback-vid-gid',
      isCompanionAudio: true,
      companionGid: 'fallback-vid-gid',
      muxFinalFilename: 'clip.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === 'ffmpeg_mux') {
        return new Promise<number>(() => {});
      }
      return Promise.resolve(undefined);
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();

    const pendingMuxes = useTestStore.getState().pendingMuxes;
    expect(pendingMuxes).toHaveLength(1);
    expect(pendingMuxes[0].videoGid).toBe('fallback-vid-gid');
    expect(pendingMuxes[0].audioGid).toBe('fallback-aud-gid');
    expect(pendingMuxes[0].status).toBe('muxing');
  });

  it('resolves a unique output path and muxes when finalPath already exists on disk instead of deleting unmuxed streams', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('premerged-vid', {
      status: 'complete',
      totalLength: '5000',
      completedLength: '5000',
      path: '/downloads/premerged.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'premerged-aud',
      companionGid: 'premerged-aud',
      muxFinalFilename: 'already-merged.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('premerged-aud', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/premerged.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'premerged-vid',
      isCompanionAudio: true,
      companionGid: 'premerged-vid',
      muxFinalFilename: 'already-merged.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const originalWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {},
    };

    try {
      vi.mocked(invoke).mockImplementation(async (cmd, args) => {
        if (cmd === 'check_downloaded_file_exists') {
          const p = (args as { path: string }).path;
          if (p === '/downloads/already-merged.mp4') return true;
          if (p === '/downloads/already-merged (1).mp4') return false;
          return true;
        }
        if (cmd === 'ffmpeg_mux') {
          return 0;
        }
        return undefined;
      });

      const videoTask: Aria2Download = {
        gid: 'premerged-vid',
        status: 'complete',
        totalLength: '5000',
        completedLength: '5000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/premerged.video.mp4', length: '5000', completedLength: '5000', uris: [] }],
      };
      const audioTask: Aria2Download = {
        gid: 'premerged-aud',
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/premerged.audio.m4a', length: '1000', completedLength: '1000', uris: [] }],
      };

      vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);
      vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
      vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);

      const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
        ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
        pendingMuxes: [],
      }));

      await useTestStore.getState().fetchDownloads();
      await new Promise(r => setTimeout(r, 20));

      // FFmpeg mux MUST have been invoked with the disambiguated unique output path
      expect(invoke).toHaveBeenCalledWith('ffmpeg_mux', expect.objectContaining({
        vPath: '/downloads/premerged.video.mp4',
        finalPath: '/downloads/already-merged (1).mp4',
      }));

      // Pending muxes cleaned up after mux completes
      expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
      // Completed list should have the video with the unique finalPath
      const completed = useTestStore.getState().completed;
      expect(completed.some(c => c.gid === 'premerged-vid')).toBe(true);
      expect(completed.find(c => c.gid === 'premerged-vid')?.files[0].path).toBe('/downloads/already-merged (1).mp4');
      // Companion metadata cleaned up
      const vidMeta = await metaStore.get<CachedMeta>('premerged-vid');
      expect(vidMeta?.companionAudioGid).toBeUndefined();
      expect(vidMeta?.companionGid).toBeUndefined();
      expect(vidMeta?.muxFinalFilename).toBeUndefined();
      expect(await metaStore.get('premerged-aud')).toBeNull();
    } finally {
      (globalThis as unknown as { window?: unknown }).window = originalWindow;
    }
  });

  it('cleans up pendingMuxes and companion metadata on ffmpeg failure to prevent infinite notification loops', async () => {
    const videoTask: Aria2Download = {
      gid: 'fail-vid-1',
      status: 'complete',
      totalLength: '5000',
      completedLength: '5000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/fail.video.mp4', length: '5000', completedLength: '5000', uris: [] }],
    };
    const audioTask: Aria2Download = {
      gid: 'fail-aud-1',
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/fail.audio.m4a', length: '1000', completedLength: '1000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);

    const metaStore = await getMetaStore();
    await metaStore.set('fail-vid-1', {
      status: 'complete',
      totalLength: '5000',
      completedLength: '5000',
      path: '/downloads/fail.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'fail-aud-1',
      companionGid: 'fail-aud-1',
      muxFinalFilename: 'fail.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('fail-aud-1', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/fail.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'fail-vid-1',
      isCompanionAudio: true,
      companionGid: 'fail-vid-1',
      muxFinalFilename: 'fail.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();

    // Allow ffmpeg async promise to settle
    await new Promise(r => setTimeout(r, 50));

    // Must be removed from pendingMuxes so it never loops
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);

    // Metadata must have companion fields stripped
    const vidMeta = await metaStore.get<CachedMeta>('fail-vid-1');
    const audMeta = await metaStore.get<CachedMeta>('fail-aud-1');
    expect(vidMeta?.companionAudioGid).toBeUndefined();
    expect(vidMeta?.companionGid).toBeUndefined();
    expect(vidMeta?.muxFinalFilename).toBeUndefined();
    expect(audMeta?.companionVideoGid).toBeUndefined();
    expect(audMeta?.companionGid).toBeUndefined();
    expect(audMeta?.muxFinalFilename).toBeUndefined();
  });
});

describe('FFmpeg muxing via Rust ffmpeg_mux IPC and progress events', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    vi.mocked(sendNotification).mockClear();
    vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });
  });

  it('invokes ffmpeg_mux with Unicode finalPath, tracks taskId-filtered ffmpeg-progress, and cleans up listener', async () => {
    const videoTask: Aria2Download = {
      gid: 'vid-utf8',
      status: 'complete',
      totalLength: '6000',
      completedLength: '6000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/অজ্ঞাতনামা.video.mp4', length: '6000', completedLength: '6000', uris: [] }],
    };
    const audioTask: Aria2Download = {
      gid: 'aud-utf8',
      status: 'complete',
      totalLength: '2000',
      completedLength: '2000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/অজ্ঞাতনামা.audio.m4a', length: '2000', completedLength: '2000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);

    const metaStore = await getMetaStore();
    await metaStore.set('vid-utf8', {
      status: 'complete',
      totalLength: '6000',
      completedLength: '6000',
      path: '/downloads/অজ্ঞাতনামা.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'aud-utf8',
      muxFinalFilename: 'অজ্ঞাতনামা.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('aud-utf8', {
      status: 'complete',
      totalLength: '2000',
      completedLength: '2000',
      path: '/downloads/অজ্ঞাতনামা.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'vid-utf8',
      isCompanionAudio: true,
      muxFinalFilename: 'অজ্ঞাতনামা.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const unlistenSpy = vi.fn();
    const progressRef: { cb?: (event: { payload: { taskId: string; line: string } }) => void } = {};
    vi.mocked(listen).mockImplementation(async (_eventName, cb) => {
      progressRef.cb = cb as (event: { payload: { taskId: string; line: string } }) => void;
      return unlistenSpy;
    });

    let resolveMux!: (code: number) => void;
    let capturedMuxArgs: Record<string, unknown> | null = null;
    vi.mocked(invoke).mockImplementation((cmd, args) => {
      if (cmd === 'ffmpeg_mux') {
        capturedMuxArgs = args as Record<string, unknown>;
        return new Promise<number>((res) => {
          resolveMux = res;
        });
      }
      return Promise.resolve(undefined);
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();
    await new Promise(r => setTimeout(r, 10));

    expect(listen).toHaveBeenCalledWith('ffmpeg-progress', expect.any(Function));
    expect(capturedMuxArgs).not.toBeNull();
    expect(capturedMuxArgs).toEqual({
      taskId: expect.any(String),
      vPath: '/downloads/অজ্ঞাতনামা.video.mp4',
      audioInputs: [{ path: '/downloads/অজ্ঞাতনামা.audio.m4a', isDefault: true }],
      finalPath: '/downloads/অজ্ঞাতনামা.mp4',
    });

    const taskId = capturedMuxArgs!.taskId as string;

    // Event for a different taskId must be ignored
    progressRef.cb?.({ payload: { taskId: 'unrelated-task', line: 'total_size=4000' } });
    expect(useTestStore.getState().pendingMuxes[0].progress).toBeUndefined();

    // Matching taskId updates progress (4000 / 8000 = 50%, 6000 / 8000 = 75%)
    progressRef.cb?.({ payload: { taskId, line: 'total_size=4000' } });
    expect(useTestStore.getState().pendingMuxes[0].progress).toBe(50);

    progressRef.cb?.({ payload: { taskId, line: 'total_size=6000' } });
    expect(useTestStore.getState().pendingMuxes[0].progress).toBe(75);

    resolveMux(0);
    await new Promise(r => setTimeout(r, 20));

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    const completed = useTestStore.getState().completed;
    expect(completed.some(c => c.gid === 'vid-utf8')).toBe(true);
    expect(completed.find(c => c.gid === 'vid-utf8')?.files[0].path).toBe('/downloads/অজ্ঞাতনামা.mp4');
    expect(sendNotification).toHaveBeenCalledWith({
      title: 'Download Complete',
      body: '1 file(s) finished downloading.',
    });
    expect(sendNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Video Processing Complete' })
    );
  });

  it('normalizes language codes to ISO-639-2 and strips CR/LF/NUL from track labels before invoking ffmpeg_mux', async () => {
    const videoTask: Aria2Download = {
      gid: 'vid-sanitize',
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/vid.video.mp4', length: '4000', completedLength: '4000', uris: [] }],
    };
    const audioTask: Aria2Download = {
      gid: 'aud-sanitize',
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/aud.audio.m4a', length: '1000', completedLength: '1000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);

    const metaStore = await getMetaStore();
    await metaStore.set('vid-sanitize', {
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      path: '/downloads/vid.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'aud-sanitize',
      muxFinalFilename: 'merged.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('aud-sanitize', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/aud.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'vid-sanitize',
      isCompanionAudio: true,
      audioLanguage: 'hi-IN',
      audioLabel: 'Hindi\r\nInjected\0',
      isDefaultAudio: true,
      muxFinalFilename: 'merged.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'ffmpeg_mux' ? 0 : undefined));

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();
    await new Promise(r => setTimeout(r, 20));

    expect(invoke).toHaveBeenCalledWith('ffmpeg_mux', {
      taskId: expect.any(String),
      vPath: '/downloads/vid.video.mp4',
      audioInputs: [
        {
          path: '/downloads/aud.audio.m4a',
          language: 'hin',
          label: 'HindiInjected',
          isDefault: true,
        },
      ],
      finalPath: '/downloads/merged.mp4',
    });
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(useTestStore.getState().completed.find(c => c.gid === 'vid-sanitize')?.files[0].path).toBe('/downloads/merged.mp4');
  });

  it('handles non-zero exit code from ffmpeg_mux and purges pending mux state', async () => {
    const videoTask: Aria2Download = {
      gid: 'vid-fail-code',
      status: 'complete',
      totalLength: '3000',
      completedLength: '3000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/fail.video.mp4', length: '3000', completedLength: '3000', uris: [] }],
    };
    const audioTask: Aria2Download = {
      gid: 'aud-fail-code',
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/fail.audio.m4a', length: '1000', completedLength: '1000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);

    const metaStore = await getMetaStore();
    await metaStore.set('vid-fail-code', {
      status: 'complete',
      totalLength: '3000',
      completedLength: '3000',
      path: '/downloads/fail.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'aud-fail-code',
      muxFinalFilename: 'fail.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('aud-fail-code', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/fail.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'vid-fail-code',
      isCompanionAudio: true,
      muxFinalFilename: 'fail.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const unlistenSpy = vi.fn();
    vi.mocked(listen).mockResolvedValue(unlistenSpy);
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'ffmpeg_mux' ? 1 : undefined));

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();
    await new Promise(r => setTimeout(r, 20));

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    const vidMeta = await metaStore.get<CachedMeta>('vid-fail-code');
    expect(vidMeta?.muxFinalFilename).toBeUndefined();
  });

  it('prevents duplicate ffmpeg_mux invocations when concurrent fetchDownloads() calls run for the same pending mux', async () => {
    const videoTask: Aria2Download = {
      gid: 'vid-concurrent',
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/concurrent.video.mp4', length: '4000', completedLength: '4000', uris: [] }],
    };
    const audioTask: Aria2Download = {
      gid: 'aud-concurrent',
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/concurrent.audio.m4a', length: '1000', completedLength: '1000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);

    const metaStore = await getMetaStore();
    await metaStore.set('vid-concurrent', {
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      path: '/downloads/concurrent.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'aud-concurrent',
      muxFinalFilename: 'concurrent.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('aud-concurrent', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/concurrent.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'vid-concurrent',
      isCompanionAudio: true,
      muxFinalFilename: 'concurrent.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    let resolveMux!: (code: number) => void;
    let muxInvokeCount = 0;
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === 'ffmpeg_mux') {
        muxInvokeCount++;
        return new Promise<number>((res) => {
          resolveMux = res;
        });
      }
      return Promise.resolve(undefined);
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await Promise.all([
      useTestStore.getState().fetchDownloads(),
      useTestStore.getState().fetchDownloads(),
    ]);
    await new Promise(r => setTimeout(r, 10));

    expect(muxInvokeCount).toBe(1);
    expect(useTestStore.getState().pendingMuxes[0]?.status).toBe('muxing');
    expect(useTestStore.getState().active.some(a => a.gid === 'vid-concurrent' && a.status === 'muxing')).toBe(true);
    expect(useTestStore.getState().completed.some(c => c.gid === 'vid-concurrent')).toBe(false);

    resolveMux(0);
    await new Promise(r => setTimeout(r, 20));

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    const completed = useTestStore.getState().completed;
    expect(completed.some(c => c.gid === 'vid-concurrent')).toBe(true);
    expect(completed.find(c => c.gid === 'vid-concurrent')?.files[0].path).toBe('/downloads/concurrent.mp4');
  });

  it('cleans up listener and pendingMuxes when ffmpeg_mux IPC rejects', async () => {
    const videoTask: Aria2Download = {
      gid: 'vid-ipc-reject',
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/ipc-reject.video.mp4', length: '4000', completedLength: '4000', uris: [] }],
    };
    const audioTask: Aria2Download = {
      gid: 'aud-ipc-reject',
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [{ path: '/downloads/ipc-reject.audio.m4a', length: '1000', completedLength: '1000', uris: [] }],
    };

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([videoTask, audioTask]);

    const metaStore = await getMetaStore();
    await metaStore.set('vid-ipc-reject', {
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      path: '/downloads/ipc-reject.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'aud-ipc-reject',
      muxFinalFilename: 'ipc-reject.mp4',
      addedAt: Date.now(),
    });
    await metaStore.set('aud-ipc-reject', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/ipc-reject.audio.m4a',
      dir: '/downloads',
      companionVideoGid: 'vid-ipc-reject',
      isCompanionAudio: true,
      muxFinalFilename: 'ipc-reject.mp4',
      addedAt: Date.now(),
    });
    await metaStore.save();

    const unlistenSpy = vi.fn();
    vi.mocked(listen).mockResolvedValue(unlistenSpy);
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'ffmpeg_mux') {
        throw new Error('ffmpeg sidecar unavailable');
      }
      return undefined;
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();
    await new Promise(r => setTimeout(r, 20));

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
  });

  it('ensures src-tauri/capabilities/default.json has zero shell:allow-execute or shell:allow-spawn wildcards (args: true)', () => {
    const capPath = path.resolve(process.cwd(), 'src-tauri/capabilities/default.json');
    const raw = fs.readFileSync(capPath, 'utf-8');
    const capabilities = JSON.parse(raw) as {
      permissions: Array<string | { identifier: string; allow?: Array<Record<string, unknown>> }>;
    };

    const shellWildcardPerms = capabilities.permissions.filter((p) => {
      if (typeof p === 'string') {
        return p === 'shell:allow-execute' || p === 'shell:allow-spawn';
      }
      if (
        typeof p === 'object' &&
        p !== null &&
        (p.identifier === 'shell:allow-execute' || p.identifier === 'shell:allow-spawn')
      ) {
        return !p.allow || p.allow.some((entry) => entry.args === true);
      }
      return false;
    });

    expect(shellWildcardPerms).toEqual([]);
  });
});

describe('googlevideo range proxy integration', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });
  });

  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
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
    const metaStore = await getMetaStore();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const invokeMock = vi.mocked(invoke);
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'check_downloaded_file_exists') return false;
      if (cmd === 'register_range_proxy_target') {
        const payload = args as { url: string; headers: string[] };
        if (payload.url.includes('itag=137')) {
          return 'http://127.0.0.1:54321/stream/tok-video';
        }
        if (payload.url.includes('itag=140')) {
          return 'http://127.0.0.1:54321/stream/tok-audio';
        }
      }
      return undefined;
    });

    const addUriCalls: Array<{ uris: string[]; options?: Record<string, unknown> }> = [];
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (uris, options) => {
      addUriCalls.push({ uris, options: options as Record<string, unknown> });
      return `gid-${addUriCalls.length}`;
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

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

    const videoMeta = await metaStore.get<CachedMeta>('gid-1');
    const audioMeta = await metaStore.get<CachedMeta>('gid-2');
    expect(videoMeta?.downloadUrl).toBe(videoUrl);
    expect(audioMeta?.downloadUrl).toBe(audioUrl);
  });

  it('rebinds stale loopback proxy URI via aria2Client.changeUri before unpause on resumeDownload', async () => {
    const metaStore = await getMetaStore();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const originalGooglevideoUrl = 'https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?itag=22';
    const staleProxyUri = 'http://127.0.0.1:9999/stream/old';
    const freshProxyUri = 'http://127.0.0.1:54321/stream/fresh-tok';

    await metaStore.set('gid-stale', {
      totalLength: '10000000',
      completedLength: '2000000',
      downloadUrl: originalGooglevideoUrl,
      headers: ['User-Agent: Mozilla/5.0'],
      addedAt: Date.now(),
    });
    await metaStore.save();

    const invokeMock = vi.mocked(invoke);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'register_range_proxy_target') {
        return freshProxyUri;
      }
      return undefined;
    });

    const callOrder: string[] = [];
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockImplementation(async () => {
      callOrder.push('changeUri');
      return [1, 1];
    });
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause').mockImplementation(async () => {
      callOrder.push('unpause');
      return 'gid-stale';
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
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
    }));

    await useTestStore.getState().resumeDownload('gid-stale');

    expect(changeUriSpy).toHaveBeenCalledWith('gid-stale', 1, [staleProxyUri], [freshProxyUri]);
    expect(unpauseSpy).toHaveBeenCalledWith('gid-stale');
    expect(callOrder).toEqual(['changeUri', 'unpause']);
  });

  it('fetchDownloads preserves original downloadUrl on completion and rebinds paused/waiting stale proxy URIs', async () => {
    const metaStore = await getMetaStore();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const originalCompleteUrl = 'https://rr2---sn-abc.googlevideo.com/videoplayback?itag=137';
    const originalPausedUrl = 'https://rr3---sn-def.googlevideo.com/videoplayback?itag=140';
    const staleCompleteProxy = 'http://127.0.0.1:8888/stream/old-complete';
    const stalePausedProxy = 'http://127.0.0.1:8888/stream/old-paused';
    const freshPausedProxy = 'http://127.0.0.1:54321/stream/new-paused';

    await metaStore.set('gid-complete-proxy', {
      totalLength: '5000',
      completedLength: '5000',
      downloadUrl: originalCompleteUrl,
      addedAt: Date.now(),
    });
    await metaStore.set('gid-paused-proxy', {
      totalLength: '9000',
      completedLength: '1000',
      downloadUrl: originalPausedUrl,
      headers: ['User-Agent: Mozilla/5.0'],
      addedAt: Date.now(),
    });
    await metaStore.save();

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
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();

    const completedMeta = await metaStore.get<CachedMeta>('gid-complete-proxy');
    expect(completedMeta?.downloadUrl).toBe(originalCompleteUrl);
    expect(changeUriSpy).toHaveBeenCalledTimes(1);
    expect(changeUriSpy).toHaveBeenCalledWith(
      'gid-paused-proxy',
      1,
      [stalePausedProxy],
      [freshPausedProxy]
    );
  });

  it('retries stale proxy rebinding on next resumeDownload if initial register_range_proxy_target fails', async () => {
    const metaStore = await getMetaStore();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const originalUrl = 'https://rr4---sn-retry.googlevideo.com/videoplayback?itag=22';
    const staleProxy = 'http://127.0.0.1:7777/stream/old';
    const freshProxy = 'http://127.0.0.1:54321/stream/recovered';

    await metaStore.set('gid-retry-rebind', {
      totalLength: '10000',
      completedLength: '1000',
      downloadUrl: originalUrl,
      headers: [],
      addedAt: Date.now(),
    });
    await metaStore.save();

    let shouldFail = true;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'register_range_proxy_target') {
        if (shouldFail) {
          throw new Error('proxy temporarily unavailable');
        }
        return freshProxy;
      }
      return undefined;
    });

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

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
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
    }));

    // First resumeDownload: proxy registration fails -> fallback URL is not loopback -> must NOT call changeUri or poison reboundProxyGids
    await useTestStore.getState().resumeDownload('gid-retry-rebind');
    expect(changeUriSpy).not.toHaveBeenCalled();
    expect(useTestStore.getState().engineStatus).toBe('connected');
    expect(useTestStore.getState().active[0]?.gid).toBe('gid-retry-rebind');

    // Second resumeDownload: proxy registration succeeds -> must rebind stale URI via changeUri
    shouldFail = false;
    await useTestStore.getState().resumeDownload('gid-retry-rebind');
    expect(changeUriSpy).toHaveBeenCalledTimes(1);
    expect(changeUriSpy).toHaveBeenCalledWith('gid-retry-rebind', 1, [staleProxy], [freshProxy]);
    const persisted = await metaStore.get<CachedMeta>('gid-retry-rebind');
    expect(persisted?.downloadUrl).toBe(originalUrl);
  });

  it('redownload skips stale loopback proxy URIs when resolving download or source URLs', async () => {
    const metaStore = await getMetaStore();
    const realUrl = 'https://cdn.example.com/archive.tar.gz';
    const staleLoopback = 'http://127.0.0.1:9999/stream/dead-token';

    await metaStore.set('gid-redl', {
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
    });
    await metaStore.save();

    const addUriSpy = vi.spyOn(aria2Client, 'addUri').mockResolvedValue('gid-redl-new');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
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
    }));

    await useTestStore.getState().redownload('gid-redl');

    expect(addUriSpy).toHaveBeenCalledTimes(1);
    expect(addUriSpy.mock.calls[0][0]).toEqual([realUrl]);
    const newMeta = await metaStore.get<CachedMeta>('gid-redl-new');
    expect(newMeta?.downloadUrl).toBe(realUrl);
    expect(await metaStore.get('gid-redl')).toBeNull();
    expect(useTestStore.getState().downloadMetadata['gid-redl-new']?.title).toBe('archive.tar.gz');
  });
});

describe('multi-audio stream muxing, language metadata, and lifecycle', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    vi.mocked(sendNotification).mockClear();
    vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' });
  });

  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
  });

  it('buildMuxFfmpegArgs preserves legacy args for untagged single-audio and adds ISO-639-2/T metadata for regional/multi-audio', () => {
    // 1. Legacy untagged single-audio
    expect(
      buildMuxFfmpegArgs({
        vPath: '/dl/legacy.video.mp4',
        audioInputs: [{ path: '/dl/legacy.audio.m4a', isDefault: true }],
        finalPath: '/dl/legacy.mp4',
      })
    ).toEqual([
      '-nostdin', '-nostats', '-loglevel', 'error', '-y', '-progress', 'pipe:1',
      '-i', '/dl/legacy.video.mp4',
      '-i', '/dl/legacy.audio.m4a',
      '-c:v', 'copy', '-c:a', 'copy',
      '/dl/legacy.mp4',
    ]);

    // 2. Single-audio regional movie (Hindi) — overrides hardcoded eng mdhd atom
    expect(
      buildMuxFfmpegArgs({
        vPath: '/dl/roundup.video.mp4',
        audioInputs: [{ path: '/dl/roundup.audio.0.hin.m4a', language: 'hi', label: 'Hindi', isDefault: true }],
        finalPath: '/dl/roundup.mp4',
      })
    ).toEqual([
      '-nostdin', '-nostats', '-loglevel', 'error', '-y', '-progress', 'pipe:1',
      '-i', '/dl/roundup.video.mp4',
      '-i', '/dl/roundup.audio.0.hin.m4a',
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'copy',
      '-disposition:a:0', 'default',
      '-metadata:s:a:0', 'language=hin',
      '-metadata:s:a:0', 'title=Hindi',
      '/dl/roundup.mp4',
    ]);

    // 3. Multi-audio (Hindi default + English dubbed + Bengali)
    expect(
      buildMuxFfmpegArgs({
        vPath: '/dl/multi.video.mp4',
        audioInputs: [
          { path: '/dl/multi.audio.0.hin.m4a', language: 'hin', label: 'Hindi', isDefault: true },
          { path: '/dl/multi.audio.1.eng.m4a', language: 'eng', label: 'English', isDefault: false },
          { path: '/dl/multi.audio.2.ben.m4a', language: 'bn', label: 'Bengali', isDefault: false },
        ],
        finalPath: '/dl/multi.mp4',
      })
    ).toEqual([
      '-nostdin', '-nostats', '-loglevel', 'error', '-y', '-progress', 'pipe:1',
      '-i', '/dl/multi.video.mp4',
      '-i', '/dl/multi.audio.0.hin.m4a',
      '-i', '/dl/multi.audio.1.eng.m4a',
      '-i', '/dl/multi.audio.2.ben.m4a',
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-map', '2:a:0',
      '-map', '3:a:0',
      '-c:v', 'copy', '-c:a', 'copy',
      '-disposition:a:0', 'default',
      '-metadata:s:a:0', 'language=hin',
      '-metadata:s:a:0', 'title=Hindi',
      '-disposition:a:1', '0',
      '-metadata:s:a:1', 'language=eng',
      '-metadata:s:a:1', 'title=English',
      '-disposition:a:2', '0',
      '-metadata:s:a:2', 'language=ben',
      '-metadata:s:a:2', 'title=Bengali',
      '/dl/multi.mp4',
    ]);
  });

  it('getMuxAudioTracks and getMuxAudioGids handle both legacy and multi-track PendingMux', () => {
    const legacyMux: PendingMux = {
      videoGid: 'v-1',
      audioGid: 'a-1',
      finalFilename: 'legacy.mp4',
      status: 'waiting',
    };
    expect(getMuxAudioTracks(legacyMux)).toEqual([{ gid: 'a-1', isDefault: true }]);
    expect(getMuxAudioGids(legacyMux)).toEqual(['a-1']);

    const multiMux: PendingMux = {
      videoGid: 'v-2',
      audioGid: 'a-2a',
      audioTracks: [
        { gid: 'a-2a', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'a-2b', language: 'eng', label: 'English', isDefault: false },
      ],
      finalFilename: 'multi.mp4',
      status: 'waiting',
    };
    expect(getMuxAudioTracks(multiMux)).toHaveLength(2);
    expect(getMuxAudioGids(multiMux)).toEqual(['a-2a', 'a-2b']);
  });

  it('addDownload enqueues 1..N companion audio tracks with proxy URLs, tagged temp filenames, and persisted metadata', async () => {
    const metaStore = await getMetaStore();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'check_downloaded_file_exists') return false;
      if (cmd === 'register_range_proxy_target') {
        const payload = args as { url: string };
        if (payload.url.includes('itag=137')) return 'http://127.0.0.1:54321/stream/v1';
        if (payload.url.includes('lang=hi')) return 'http://127.0.0.1:54321/stream/a-hi';
        if (payload.url.includes('lang=en')) return 'http://127.0.0.1:54321/stream/a-en';
      }
      return undefined;
    });

    const addUriCalls: Array<{ uris: string[]; options?: Record<string, unknown> }> = [];
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (uris, options) => {
      addUriCalls.push({ uris, options: options as Record<string, unknown> });
      return `gid-${addUriCalls.length}`;
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().addDownload(
      'https://rr1.googlevideo.com/videoplayback?itag=137',
      [],
      '/downloads',
      'Dual Audio Film.mp4',
      'https://rr1.googlevideo.com/videoplayback?lang=hi',
      undefined,
      'https://www.youtube.com/watch?v=dual123',
      600_000_000,
      [
        { url: 'https://rr1.googlevideo.com/videoplayback?lang=hi', ext: 'm4a', language: 'hin', label: 'Hindi', isDefault: true },
        { url: 'https://rr1.googlevideo.com/videoplayback?lang=en', ext: 'm4a', language: 'eng', label: 'English', isDefault: false },
      ]
    );

    expect(addUriCalls).toHaveLength(3);
    expect(addUriCalls[0].uris).toEqual(['http://127.0.0.1:54321/stream/v1']);
    expect(addUriCalls[0].options?.out).toBe('Dual Audio Film.video.mp4');
    expect(addUriCalls[1].uris).toEqual(['http://127.0.0.1:54321/stream/a-hi']);
    expect(addUriCalls[1].options?.out).toBe('Dual Audio Film.audio.0.hin.m4a');
    expect(addUriCalls[2].uris).toEqual(['http://127.0.0.1:54321/stream/a-en']);
    expect(addUriCalls[2].options?.out).toBe('Dual Audio Film.audio.1.eng.m4a');

    const pendingMux = useTestStore.getState().pendingMuxes[0];
    expect(pendingMux).toMatchObject({
      videoGid: 'gid-1',
      audioGid: 'gid-2',
      finalFilename: 'Dual Audio Film.mp4',
      audioTracks: [
        { gid: 'gid-2', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'gid-3', language: 'eng', label: 'English', isDefault: false },
      ],
    });

    const vMeta = await metaStore.get<CachedMeta>('gid-1');
    const a1Meta = await metaStore.get<CachedMeta>('gid-2');
    const a2Meta = await metaStore.get<CachedMeta>('gid-3');
    expect(vMeta?.companionAudioTracks).toHaveLength(2);
    expect(a1Meta?.audioLanguage).toBe('hin');
    expect(a1Meta?.audioLabel).toBe('Hindi');
    expect(a1Meta?.isDefaultAudio).toBe(true);
    expect(a2Meta?.audioLanguage).toBe('eng');
    expect(a2Meta?.audioLabel).toBe('English');
    expect(a2Meta?.isDefaultAudio).toBe(false);
  });

  it('rehydrates multi-track PendingMux regardless of aria2 task order, aggregates metrics, muxes, and cleans up all companion audio artifacts', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('multi-vid', {
      status: 'complete',
      totalLength: '4000',
      completedLength: '4000',
      path: '/downloads/Dual.video.mp4',
      dir: '/downloads',
      companionAudioGid: 'multi-aud-0',
      companionAudioTracks: [
        { gid: 'multi-aud-0', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'multi-aud-1', language: 'eng', label: 'English', isDefault: false },
      ],
      muxFinalFilename: 'Dual.mp4',
      addedAt: 1000,
    });
    await metaStore.set('multi-aud-0', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/Dual.audio.0.hin.m4a',
      dir: '/downloads',
      companionVideoGid: 'multi-vid',
      isCompanionAudio: true,
      audioLanguage: 'hin',
      audioLabel: 'Hindi',
      isDefaultAudio: true,
      muxFinalFilename: 'Dual.mp4',
      addedAt: 1000,
    });
    await metaStore.set('multi-aud-1', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      path: '/downloads/Dual.audio.1.eng.m4a',
      dir: '/downloads',
      companionVideoGid: 'multi-vid',
      isCompanionAudio: true,
      audioLanguage: 'eng',
      audioLabel: 'English',
      isDefaultAudio: false,
      muxFinalFilename: 'Dual.mp4',
      addedAt: 1000,
    });
    await metaStore.save();

    // Audio tasks appear BEFORE video task
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      {
        gid: 'multi-aud-1',
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Dual.audio.1.eng.m4a', length: '1000', completedLength: '1000', uris: [] }],
      },
      {
        gid: 'multi-aud-0',
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Dual.audio.0.hin.m4a', length: '1000', completedLength: '1000', uris: [] }],
      },
      {
        gid: 'multi-vid',
        status: 'complete',
        totalLength: '4000',
        completedLength: '4000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Dual.video.mp4', length: '4000', completedLength: '4000', uris: [] }],
      },
    ]);

    let resolveMux!: (code: number) => void;
    let capturedMuxArgs: Record<string, unknown> | null = null;
    vi.mocked(invoke).mockImplementation((cmd, args) => {
      if (cmd === 'ffmpeg_mux') {
        capturedMuxArgs = args as Record<string, unknown>;
        return new Promise<number>((res) => {
          resolveMux = res;
        });
      }
      return Promise.resolve(undefined);
    });

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    await useTestStore.getState().fetchDownloads();
    await new Promise(r => setTimeout(r, 10));

    expect(capturedMuxArgs).not.toBeNull();
    expect(capturedMuxArgs).toEqual({
      taskId: expect.any(String),
      vPath: '/downloads/Dual.video.mp4',
      audioInputs: [
        { path: '/downloads/Dual.audio.0.hin.m4a', language: 'hin', label: 'Hindi', isDefault: true },
        { path: '/downloads/Dual.audio.1.eng.m4a', language: 'eng', label: 'English', isDefault: false },
      ],
      finalPath: '/downloads/Dual.mp4',
    });

    // While muxing, video is in active with combined totalLength (4000 + 1000 + 1000 = 6000) and audio tracks hidden
    const active = useTestStore.getState().active;
    expect(active).toHaveLength(1);
    expect(active[0].gid).toBe('multi-vid');
    expect(active[0].totalLength).toBe('6000');

    // Complete FFmpeg mux
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    resolveMux(0);
    await new Promise(r => setTimeout(r, 20));

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(await metaStore.get('multi-aud-0')).toBeNull();
    expect(await metaStore.get('multi-aud-1')).toBeNull();
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('multi-aud-0');
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('multi-aud-1');

    const deletedPaths = vi.mocked(invoke).mock.calls
      .filter(c => c[0] === 'delete_downloaded_file')
      .map(c => (c[1] as { path: string }).path);
    expect(deletedPaths).toContain('/downloads/Dual.video.mp4');
    expect(deletedPaths).toContain('/downloads/Dual.audio.0.hin.m4a');
    expect(deletedPaths).toContain('/downloads/Dual.audio.1.eng.m4a');
    expect(deletedPaths).toContain('/downloads/Dual.audio.0.hin.m4a.aria2');
    expect(deletedPaths).toContain('/downloads/Dual.audio.1.eng.m4a.aria2');
  });

  it('pauses, resumes, cancels, and deletes all companion audio GIDs and temp files for multi-audio downloads', async () => {
    const pauseSpy = vi.spyOn(aria2Client, 'pause').mockResolvedValue('OK');
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause').mockResolvedValue('OK');
    const removedFromAria = new Set<string>();
    const removeSpy = vi.spyOn(aria2Client, 'remove').mockImplementation(async (gid) => {
      removedFromAria.add(gid);
      return 'OK';
    });
    const removeResultSpy = vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

    const metaStore = await getMetaStore();
    await metaStore.set('v-multi', { totalLength: '3000', completedLength: '1000', muxFinalFilename: 'Film.mp4' });
    await metaStore.set('a-multi-0', { totalLength: '500', completedLength: '200', isCompanionAudio: true, companionVideoGid: 'v-multi' });
    await metaStore.set('a-multi-1', { totalLength: '500', completedLength: '200', isCompanionAudio: true, companionVideoGid: 'v-multi' });
    await metaStore.save();

    const multiMux: PendingMux = {
      videoGid: 'v-multi',
      audioGid: 'a-multi-0',
      audioTracks: [
        { gid: 'a-multi-0', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'a-multi-1', language: 'eng', label: 'English', isDefault: false },
      ],
      finalFilename: 'Film.mp4',
      status: 'waiting',
    };

    const activeTasks: Aria2Download[] = [
      {
        gid: 'v-multi',
        status: 'active',
        totalLength: '3000',
        completedLength: '1000',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Film.video.mp4', length: '3000', completedLength: '1000', uris: [] }],
      },
      {
        gid: 'a-multi-0',
        status: 'active',
        totalLength: '500',
        completedLength: '200',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Film.audio.0.hin.m4a', length: '500', completedLength: '200', uris: [] }],
      },
      {
        gid: 'a-multi-1',
        status: 'active',
        totalLength: '500',
        completedLength: '200',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Film.audio.1.eng.m4a', length: '500', completedLength: '200', uris: [] }],
      },
    ];
    vi.spyOn(aria2Client, 'tellActive').mockImplementation(async () =>
      activeTasks.filter((t) => !removedFromAria.has(t.gid))
    );

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      active: activeTasks,
      pendingMuxes: [multiMux],
    }));

    await useTestStore.getState().pauseDownload('v-multi');
    expect(pauseSpy).toHaveBeenCalledWith('v-multi');
    expect(pauseSpy).toHaveBeenCalledWith('a-multi-0');
    expect(pauseSpy).toHaveBeenCalledWith('a-multi-1');

    await useTestStore.getState().resumeDownload('v-multi');
    expect(unpauseSpy).toHaveBeenCalledWith('v-multi');
    expect(unpauseSpy).toHaveBeenCalledWith('a-multi-0');
    expect(unpauseSpy).toHaveBeenCalledWith('a-multi-1');

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    await useTestStore.getState().deleteDownload('v-multi', true);
    expect(removeSpy).toHaveBeenCalledWith('v-multi');
    expect(removeSpy).toHaveBeenCalledWith('a-multi-0');
    expect(removeSpy).toHaveBeenCalledWith('a-multi-1');
    expect(removeResultSpy).toHaveBeenCalledWith('a-multi-0');
    expect(removeResultSpy).toHaveBeenCalledWith('a-multi-1');
    expect(await metaStore.get('a-multi-0')).toBeNull();
    expect(await metaStore.get('a-multi-1')).toBeNull();

    const deletedPaths = vi.mocked(invoke).mock.calls
      .filter(c => c[0] === 'delete_downloaded_file')
      .map(c => (c[1] as { path: string }).path);
    expect(deletedPaths).toContain('/downloads/Film.mp4');
    expect(deletedPaths).toContain('/downloads/Film.video.mp4');
    expect(deletedPaths).toContain('/downloads/Film.audio.0.hin.m4a');
    expect(deletedPaths).toContain('/downloads/Film.audio.1.eng.m4a');
    expect(deletedPaths).toContain('/downloads/Film.audio.1.eng.m4a.aria2');

    // Also verify cancelDownload removes all companion audio GIDs, deletes partial audio artifacts,
    // strips mux fields on videoGid, and keeps companion audio out of failed even if tellStopped returns them
    await metaStore.set('v-cancel', {
      totalLength: '1000',
      completedLength: '100',
      dir: '/downloads',
      companionAudioGid: 'a-cancel-0',
      companionAudioTracks: [
        { gid: 'a-cancel-0', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'a-cancel-1', language: 'eng', label: 'English', isDefault: false },
      ],
      companionGid: 'a-cancel-0',
      muxFinalFilename: 'Cancel.mp4',
    });
    await metaStore.set('a-cancel-0', {
      isCompanionAudio: true,
      companionVideoGid: 'v-cancel',
      dir: '/downloads',
      path: '/downloads/Cancel.audio.0.hin.m4a',
    });
    await metaStore.set('a-cancel-1', {
      isCompanionAudio: true,
      companionVideoGid: 'v-cancel',
      dir: '/downloads',
      path: '/downloads/Cancel.audio.1.eng.m4a',
    });
    await metaStore.save();

    vi.mocked(invoke).mockClear();
    removeResultSpy.mockClear();

    const cancelActive: Aria2Download[] = [
      {
        gid: 'v-cancel',
        status: 'active',
        totalLength: '1000',
        completedLength: '100',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Cancel.video.mp4', length: '1000', completedLength: '100', uris: [] }],
      },
      {
        gid: 'a-cancel-0',
        status: 'active',
        totalLength: '300',
        completedLength: '50',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Cancel.audio.0.hin.m4a', length: '300', completedLength: '50', uris: [] }],
      },
      {
        gid: 'a-cancel-1',
        status: 'active',
        totalLength: '300',
        completedLength: '50',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Cancel.audio.1.eng.m4a', length: '300', completedLength: '50', uris: [] }],
      },
    ];

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      { ...cancelActive[0], status: 'removed' },
      { ...cancelActive[1], status: 'removed' },
      { ...cancelActive[2], status: 'removed' },
    ]);

    useTestStore.setState({
      active: cancelActive,
      downloadMetadata: {
        'v-cancel': { title: 'Cancel.mp4' },
        'a-cancel-0': { title: 'Cancel.mp4' },
        'a-cancel-1': { title: 'Cancel.mp4' },
      },
      pendingMuxes: [{
        videoGid: 'v-cancel',
        audioGid: 'a-cancel-0',
        audioTracks: [
          { gid: 'a-cancel-0', language: 'hin', label: 'Hindi', isDefault: true },
          { gid: 'a-cancel-1', language: 'eng', label: 'English', isDefault: false },
        ],
        finalFilename: 'Cancel.mp4',
        status: 'waiting',
      }],
    });

    await useTestStore.getState().cancelDownload('v-cancel');

    expect(removeSpy).toHaveBeenCalledWith('v-cancel');
    expect(removeSpy).toHaveBeenCalledWith('a-cancel-0');
    expect(removeSpy).toHaveBeenCalledWith('a-cancel-1');
    expect(removeResultSpy).toHaveBeenCalledWith('a-cancel-0');
    expect(removeResultSpy).toHaveBeenCalledWith('a-cancel-1');

    expect(await metaStore.get('a-cancel-0')).toBeNull();
    expect(await metaStore.get('a-cancel-1')).toBeNull();
    expect(useTestStore.getState().downloadMetadata['a-cancel-0']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['a-cancel-1']).toBeUndefined();

    const cancelledVidMeta = await metaStore.get<CachedMeta>('v-cancel');
    expect(cancelledVidMeta?.status).toBe('removed');
    expect(cancelledVidMeta?.companionAudioGid).toBeUndefined();
    expect(cancelledVidMeta?.companionAudioTracks).toBeUndefined();
    expect(cancelledVidMeta?.companionGid).toBeUndefined();
    expect(cancelledVidMeta?.muxFinalFilename).toBeUndefined();

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(useTestStore.getState().failed.map(f => f.gid)).toEqual(['v-cancel']);

    const cancelDeletedPaths = vi.mocked(invoke).mock.calls
      .filter(c => c[0] === 'delete_downloaded_file')
      .map(c => (c[1] as { path: string }).path);
    expect(cancelDeletedPaths).toContain('/downloads/Cancel.audio.0.hin.m4a');
    expect(cancelDeletedPaths).toContain('/downloads/Cancel.audio.0.hin.m4a.aria2');
    expect(cancelDeletedPaths).toContain('/downloads/Cancel.audio.1.eng.m4a');
    expect(cancelDeletedPaths).toContain('/downloads/Cancel.audio.1.eng.m4a.aria2');
  });

  it('fetchDownloads uses fetchStatusSnapshot and aggregates connections across muxed video and companion audio GIDs', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('v-mux-conn', {
      totalLength: '1000',
      completedLength: '250',
      dir: '/downloads',
      companionAudioGid: 'a-mux-conn-0',
      companionAudioTracks: [
        { gid: 'a-mux-conn-0', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'a-mux-conn-1', language: 'eng', label: 'English', isDefault: false },
      ],
      companionGid: 'a-mux-conn-0',
      muxFinalFilename: 'Movie.mp4',
    });
    await metaStore.set('a-mux-conn-0', {
      isCompanionAudio: true,
      companionVideoGid: 'v-mux-conn',
      dir: '/downloads',
    });
    await metaStore.set('a-mux-conn-1', {
      isCompanionAudio: true,
      companionVideoGid: 'v-mux-conn',
      dir: '/downloads',
    });
    await metaStore.save();

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [],
    }));

    const snapshotSpy = vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockResolvedValue({
      active: [
        {
          gid: 'v-mux-conn',
          status: 'active',
          totalLength: '1000',
          completedLength: '250',
          downloadSpeed: '5000',
          connections: '8',
          dir: '/downloads',
          files: [{ path: '/downloads/Movie.video.mp4', length: '1000', completedLength: '250', uris: [] }],
        },
        {
          gid: 'a-mux-conn-0',
          status: 'active',
          totalLength: '200',
          completedLength: '100',
          downloadSpeed: '1200',
          connections: '4',
          dir: '/downloads',
          files: [{ path: '/downloads/Movie.audio.0.hin.m4a', length: '200', completedLength: '100', uris: [] }],
        },
        {
          gid: 'a-mux-conn-1',
          status: 'active',
          totalLength: '300',
          completedLength: '150',
          downloadSpeed: '800',
          connections: '2',
          dir: '/downloads',
          files: [{ path: '/downloads/Movie.audio.1.eng.m4a', length: '300', completedLength: '150', uris: [] }],
        },
      ],
      waiting: [],
      stopped: [],
      stats: { downloadSpeed: '7000', numActive: '3', numWaiting: '0', numStopped: '0' },
    });

    await useTestStore.getState().fetchDownloads();

    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    const activeList = useTestStore.getState().active;
    expect(activeList).toHaveLength(1);
    expect(activeList[0].gid).toBe('v-mux-conn');
    expect(activeList[0].totalLength).toBe('1500');
    expect(activeList[0].completedLength).toBe('500');
    expect(activeList[0].downloadSpeed).toBe('7000');
    expect(activeList[0].connections).toBe('14');
    expect(useTestStore.getState().globalSpeed).toBe('7000');
  });

  it('skips pause/unpause on already-finished companion audio and suppresses benign transition warnings', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('vid-active', {
      totalLength: '1000',
      completedLength: '200',
      dir: '/downloads',
      companionAudioGid: 'aud-done',
      muxFinalFilename: 'Movie.mp4',
    });
    await metaStore.set('aud-done', {
      isCompanionAudio: true,
      companionVideoGid: 'vid-active',
      status: 'complete',
      totalLength: '300',
      completedLength: '300',
      dir: '/downloads',
    });
    await metaStore.save();

    let vidStatus: 'active' | 'paused' = 'active';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pauseSpy = vi.spyOn(aria2Client, 'pause').mockImplementation(async (g: string) => {
      if (g === 'vid-active') vidStatus = 'paused';
      return 'ok';
    });
    const unpauseSpy = vi.spyOn(aria2Client, 'unpause').mockImplementation(async (g: string) => {
      if (g === 'vid-active') vidStatus = 'active';
      return 'ok';
    });
    const changeUriSpy = vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);
    vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockImplementation(async () => ({
      active: vidStatus === 'active' ? [{
        gid: 'vid-active',
        status: 'active',
        totalLength: '1000',
        completedLength: '200',
        downloadSpeed: '500',
        dir: '/downloads',
        files: [{ path: '/downloads/Movie.video.mp4', length: '1000', completedLength: '200', uris: [] }],
      }] : [],
      waiting: vidStatus === 'paused' ? [{
        gid: 'vid-active',
        status: 'paused',
        totalLength: '1000',
        completedLength: '200',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Movie.video.mp4', length: '1000', completedLength: '200', uris: [] }],
      }] : [],
      stopped: [{
        gid: 'aud-done',
        status: 'complete',
        totalLength: '300',
        completedLength: '300',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Movie.audio.m4a', length: '300', completedLength: '300', uris: [] }],
      }],
      stats: { downloadSpeed: vidStatus === 'active' ? '500' : '0', numActive: vidStatus === 'active' ? '1' : '0', numWaiting: vidStatus === 'paused' ? '1' : '0', numStopped: '1' },
    }));

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [
        {
          videoGid: 'vid-active',
          audioGid: 'aud-done',
          finalFilename: 'Movie.mp4',
          status: 'waiting',
        },
      ],
    }));

    // 1. Companion audio is complete in metaStore -> pauseDownload pauses video, skips audioGid, and updates store state
    await useTestStore.getState().pauseDownload('vid-active');
    expect(useTestStore.getState().active.map(d => ({ gid: d.gid, status: d.status }))).toEqual([
      { gid: 'vid-active', status: 'paused' },
    ]);
    expect(useTestStore.getState().completed).toHaveLength(0);
    expect((await metaStore.get<CachedMeta>('aud-done'))?.status).toBe('complete');
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(pauseSpy).toHaveBeenCalledWith('vid-active');
    expect(warnSpy).not.toHaveBeenCalled();

    // 2. Companion audio is complete in metaStore -> resumeDownload unpauses video, skips unpause(audioGid) & rebindStaleProxyUri
    await useTestStore.getState().resumeDownload('vid-active');
    expect(useTestStore.getState().active.map(d => ({ gid: d.gid, status: d.status }))).toEqual([
      { gid: 'vid-active', status: 'active' },
    ]);
    expect(useTestStore.getState().pendingMuxes[0]?.videoGid).toBe('vid-active');
    expect(unpauseSpy).toHaveBeenCalledTimes(1);
    expect(unpauseSpy).toHaveBeenCalledWith('vid-active');
    expect(changeUriSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    // 3. Sub-second race where companion audio is not yet marked complete in metaStore,
    //    and aria2Client.pause(aud-race) rejects with benign transition error -> no console.warn
    useTestStore.setState({
      pendingMuxes: [
        {
          videoGid: 'vid-race',
          audioGid: 'aud-race',
          finalFilename: 'Race.mp4',
          status: 'waiting',
        },
      ],
    });
    pauseSpy.mockClear();
    pauseSpy.mockImplementation(async (g: string) => {
      if (g === 'aud-race') {
        throw new Error('Aria2 RPC Error: GID#aud-race cannot be paused now');
      }
      return g;
    });

    await useTestStore.getState().pauseDownload('vid-race');
    expect(useTestStore.getState().pendingMuxes[0]?.videoGid).toBe('vid-race');
    expect(pauseSpy).toHaveBeenCalledWith('vid-race');
    expect(pauseSpy).toHaveBeenCalledWith('aud-race');
    expect(warnSpy).not.toHaveBeenCalled();

    // 4. Unexpected errors (e.g. ECONNREFUSED) still log console.warn
    pauseSpy.mockImplementation(async (g: string) => {
      if (g === 'aud-race') {
        throw new Error('ECONNREFUSED');
      }
      return g;
    });

    await useTestStore.getState().pauseDownload('vid-race');
    expect(warnSpy).toHaveBeenCalledWith('Failed to pause companion audio download', expect.any(Error));
  });
});

describe('Phase 2 security, concurrency, and lifecycle hardening', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({
      downloadSpeed: '0',
      numActive: '0',
      numWaiting: '0',
      numStopped: '0',
    });
  });

  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
  });

  it('removes pendingMuxes by composite identity even after immutable updates in cancelDownload and deleteDownload', async () => {
    const originalMux: PendingMux = {
      videoGid: 'vid-imm-1',
      audioGid: 'aud-imm-1',
      finalFilename: 'Imm.mp4',
      status: 'waiting',
    };

    const useTestStore = create<DownloadDataSlice & { pendingMuxes: PendingMux[] }>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      pendingMuxes: [originalMux],
      active: [
        {
          gid: 'vid-imm-1',
          status: 'active',
          totalLength: '1000',
          completedLength: '200',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [{ path: '/downloads/Imm.video.mp4', length: '1000', completedLength: '200', uris: [] }],
        },
      ],
    }));

    // Replace the pendingMux entry with an immutable clone while cancelDownload runs
    vi.spyOn(aria2Client, 'remove').mockImplementationOnce(async () => {
      useTestStore.setState({
        pendingMuxes: [{ ...originalMux, status: 'muxing', progress: 42 }],
      });
      return 'OK';
    });

    await useTestStore.getState().cancelDownload('vid-imm-1');
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);

    // Same test for deleteDownload
    const originalMux2: PendingMux = {
      videoGid: 'vid-imm-2',
      audioGid: 'aud-imm-2',
      finalFilename: 'Imm2.mp4',
      status: 'waiting',
    };
    useTestStore.setState({
      pendingMuxes: [originalMux2],
      active: [
        {
          gid: 'vid-imm-2',
          status: 'active',
          totalLength: '1000',
          completedLength: '200',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [{ path: '/downloads/Imm2.video.mp4', length: '1000', completedLength: '200', uris: [] }],
        },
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
    const metaStore = await getMetaStore();
    await metaStore.set('gid-del', {
      status: 'complete',
      totalLength: '1000',
      completedLength: '1000',
      title: 'deleted.zip',
      path: '/downloads/deleted.zip',
      dir: '/downloads',
      addedAt: 1000,
    });
    await metaStore.save();

    let snapshotCall = 0;
    let resolveFirstSnapshot!: () => void;
    const firstSnapshotGate = new Promise<void>((res) => {
      resolveFirstSnapshot = res;
    });

    vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockImplementation(async () => {
      snapshotCall++;
      if (snapshotCall === 1) {
        await firstSnapshotGate;
      }
      return { active: [], waiting: [], stopped: [], stats: { downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' } };
    });

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    const firstFetch = useTestStore.getState().fetchDownloads();
    // While first fetch is in-flight, delete gid-del and queue a metadata entry for another download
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
    expect(useTestStore.getState().completed.some(d => d.gid === 'gid-del')).toBe(false);
    expect(useTestStore.getState().downloadMetadata['gid-del']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['gid-added-concurrently']).toEqual({
      title: 'fresh.bin',
      sourceUrl: 'https://example.com/fresh',
    });
  });

  it('never probes hardcoded /mnt/WDC240/ path during fetchDownloads', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('gid-no-wdc', {
      status: 'complete',
      totalLength: '5000',
      completedLength: '5000',
      title: 'movie.mkv',
      dir: '/downloads',
      addedAt: Date.now(),
    });
    await metaStore.save();

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    const checkedPaths: string[] = [];
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'check_downloaded_file_exists') {
        checkedPaths.push((args as { path: string }).path);
        return false;
      }
      return undefined;
    });

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().fetchDownloads();
    expect(checkedPaths.some(p => p.includes('/mnt/WDC240'))).toBe(false);
  });

  it('bounds reboundProxyGids to MAX_REBOUND_PROXY_GIDS (500) and prunes on cancel/delete/clearCompleted', async () => {
    clearReboundProxyGids();
    for (let i = 0; i < MAX_REBOUND_PROXY_GIDS + 25; i++) {
      recordReboundProxyGid(`gid-${i}`);
    }
    expect(getReboundProxyGidCount()).toBe(MAX_REBOUND_PROXY_GIDS);
    expect(hasReboundProxyGid('gid-0')).toBe(false);
    expect(hasReboundProxyGid(`gid-${MAX_REBOUND_PROXY_GIDS + 24}`)).toBe(true);

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      completed: [
        {
          gid: `gid-${MAX_REBOUND_PROXY_GIDS + 24}`,
          status: 'complete',
          totalLength: '100',
          completedLength: '100',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [],
        },
      ],
    }));

    vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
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
    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await expect(
      useTestStore.getState().addDownload('javascript:alert(1)', [], '/downloads', 'bad.mp4')
    ).rejects.toThrow(/HTTP\/HTTPS/i);

    let addCount = 0;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      addCount++;
      if (addCount === 1) {
        const hdrs = (options as { header?: string[] }).header || [];
        expect(hdrs).toEqual(['User-Agent: CleanAgent']);
        return 'vid-rollback';
      }
      if (addCount === 2) return 'aud-rollback-0';
      throw new Error('RPC failure on track 2');
    });

    const removeSpy = vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
    const removeResultSpy = vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');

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

    expect(removeSpy).toHaveBeenCalledWith('vid-rollback');
    expect(removeSpy).toHaveBeenCalledWith('aud-rollback-0');
    expect(removeResultSpy).toHaveBeenCalledWith('vid-rollback');
    expect(removeResultSpy).toHaveBeenCalledWith('aud-rollback-0');
  });

  it('does not delete unrelated .video.* or .audio.* sibling files when deleting a non-muxed download', async () => {
    const useTestStore = create<DownloadDataSlice>()((set, get, api) => ({
      ...createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>),
      completed: [
        {
          gid: 'plain-mp4',
          status: 'complete',
          totalLength: '5000',
          completedLength: '5000',
          downloadSpeed: '0',
          dir: '/downloads',
          files: [{ path: '/downloads/Movie.mp4', length: '5000', completedLength: '5000', uris: [] }],
        },
      ],
    }));

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    await useTestStore.getState().deleteDownload('plain-mp4', true);

    const deletedPaths = vi.mocked(invoke).mock.calls
      .filter(c => c[0] === 'delete_downloaded_file')
      .map(c => (c[1] as { path: string }).path);

    expect(deletedPaths).toContain('/downloads/Movie.mp4');
    expect(deletedPaths).toContain('/downloads/Movie.mp4.aria2');
    expect(deletedPaths).not.toContain('/downloads/Movie.video.mp4');
    expect(deletedPaths).not.toContain('/downloads/Movie.audio.m4a');
  });

  it('reserves filenames across concurrent addDownload calls in Tauri mode to prevent output collisions', async () => {
    await getMetaStore();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'check_downloaded_file_exists') return false;
      return undefined;
    });

    const outNames: string[] = [];
    let addSeq = 0;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async (_uris, options) => {
      addSeq++;
      outNames.push((options as { out?: string }).out || '');
      return `gid-conc-${addSeq}`;
    });

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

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

    const useTestStore = create<DownloadDataSlice>()((set, get, api) =>
      createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().addDownload(
      'https://cdn.example.com/custom.zip',
      [],
      '/mnt/ExternalDrive/CustomDownloads',
      'custom.zip'
    );

    const singleMeta = await metaStore.get<CachedMeta>('gid-dir-1');
    expect(singleMeta?.dir).toBe('/mnt/ExternalDrive/CustomDownloads');

    await useTestStore.getState().addDownload(
      'https://cdn.example.com/video.mp4',
      [],
      '/mnt/ExternalDrive/Videos',
      'CustomVideo.mp4',
      'https://cdn.example.com/audio.m4a',
      undefined,
      'https://www.youtube.com/watch?v=customdir'
    );

    const vidMeta = await metaStore.get<CachedMeta>('gid-dir-2');
    const audMeta = await metaStore.get<CachedMeta>('gid-dir-3');
    expect(vidMeta?.dir).toBe('/mnt/ExternalDrive/Videos');
    expect(audMeta?.dir).toBe('/mnt/ExternalDrive/Videos');
  });

  it('YouTube redownload stages replaceGid and preserves the original entry when cancelled', async () => {
    const metaStore = await getMetaStore();
    await metaStore.set('yt-old-gid', {
      status: 'complete',
      totalLength: '10000',
      completedLength: '10000',
      title: 'Clip.mp4',
      path: '/downloads/Clip.mp4',
      dir: '/downloads',
      sourceUrl: 'https://www.youtube.com/watch?v=keepme',
      downloadUrl: 'https://rr1.googlevideo.com/videoplayback?itag=18',
      addedAt: 1000,
    });
    await metaStore.save();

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

    const useTestStore = create<DownloadDataSlice>()((set, get, api) => {
      const slice = createDownloadSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>);
      return {
        ...slice,
        completed: [
          {
            gid: 'yt-old-gid',
            status: 'complete',
            totalLength: '10000',
            completedLength: '10000',
            downloadSpeed: '0',
            dir: '/downloads',
            files: [{ path: '/downloads/Clip.mp4', length: '10000', completedLength: '10000', uris: [] }],
          },
        ],
        downloadMetadata: {
          'yt-old-gid': {
            sourceUrl: 'https://www.youtube.com/watch?v=keepme',
            title: 'Clip.mp4',
          },
        },
      };
    });

    await useTestStore.getState().redownload('yt-old-gid');

    // Staged modal carries replaceGid, original entry is NOT deleted yet
    expect(useTestStore.getState().stagedDownload?.replaceGid).toBe('yt-old-gid');
    expect(useTestStore.getState().completed.some((d) => d.gid === 'yt-old-gid')).toBe(true);
    expect(await metaStore.get('yt-old-gid')).not.toBeNull();

    // User cancels the confirmation modal -> original entry must still exist
    await useTestStore.getState().clearStagedDownload();
    expect(useTestStore.getState().stagedDownload).toBeNull();
    expect(useTestStore.getState().completed.some((d) => d.gid === 'yt-old-gid')).toBe(true);
    expect(await metaStore.get('yt-old-gid')).not.toBeNull();
  });
});
