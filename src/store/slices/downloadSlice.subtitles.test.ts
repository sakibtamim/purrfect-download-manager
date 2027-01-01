import { describe, it, expect, vi, beforeEach } from 'vitest';
import { create } from 'zustand';
import { createDownloadSlice, _resetMetaStoreForTesting } from './downloadSlice';
import { createMuxSlice } from './muxSlice';
import { createSettingsSlice } from './settingsSlice';
import { createUISlice } from './uiSlice';
import type { DownloadState } from '../types';
import { aria2Client } from '@/lib/aria2Client';
import { rehydrateMissingDownloads } from './download/metaRehydration';
import { launchWaitingMuxes } from './download/muxLifecycle';
import { runFfmpegMux } from './muxRunner';

const mockMetaMap = vi.hoisted(() => new Map<string, unknown>());

vi.mock('@tauri-apps/plugin-store', () => ({
  load: vi.fn(async () => ({
    get: vi.fn(async (k: string) => mockMetaMap.get(k)),
    set: vi.fn(async (k: string, v: unknown) => {
      mockMetaMap.set(k, v);
    }),
    delete: vi.fn(async (k: string) => {
      mockMetaMap.delete(k);
    }),
    keys: vi.fn(async () => Array.from(mockMetaMap.keys())),
    save: vi.fn(async () => {}),
  })),
}));

vi.mock('@/lib/aria2Client', () => ({
  aria2Client: {
    addUri: vi.fn(),
    addDownloadGuarded: vi.fn(),
    remove: vi.fn(async () => 'ok'),
    removeDownloadResult: vi.fn(async () => 'ok'),
    pause: vi.fn(async () => 'ok'),
    unpause: vi.fn(async () => 'ok'),
    getGlobalOption: vi.fn(async () => ({ dir: '/downloads' })),
    getGlobalStat: vi.fn(async () => ({ downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' })),
    tellActive: vi.fn(async () => []),
    tellWaiting: vi.fn(async () => []),
    tellStopped: vi.fn(async () => []),
  },
}));

vi.mock('@/lib/platform', () => ({
  isTauri: () => false,
  hasTauriIpc: () => true,
  fetchPublicUrl: vi.fn(),
  openProgressWindow: vi.fn(async () => {}),
}));

vi.mock('./muxRunner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./muxRunner')>();
  return {
    ...actual,
    runFfmpegMux: vi.fn(async () => ({ code: 0 })),
  };
});

function makeTestStore() {
  return create<DownloadState>()((...a) => ({
    ...createUISlice(...a),
    ...createSettingsSlice(...a),
    ...createMuxSlice(...a),
    ...createDownloadSlice(...a),
  }));
}

describe('companion subtitle lifecycle regression tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMetaMap.clear();
    _resetMetaStoreForTesting();
  });

  it('rolls back video, audio, and earlier subtitle tasks if enqueueing a subtitle fails', async () => {
    const store = makeTestStore();
    vi.mocked(aria2Client.addDownloadGuarded)
      .mockResolvedValueOnce('vid-1')
      .mockResolvedValueOnce('aud-1')
      .mockResolvedValueOnce('sub-1')
      .mockRejectedValueOnce(new Error('aria2 sub enqueue failed'));

    await expect(
      store.getState().addDownload(
        'https://cdn.example.com/video.mp4',
        [],
        '/downloads',
        'Movie.mp4',
        undefined,
        undefined,
        'https://example.com/watch',
        1000,
        [{ url: 'https://cdn.example.com/audio.m4a', ext: 'm4a', language: 'eng', label: 'English', isDefault: true }],
        {
          subtitleMode: 'embed',
          subtitles: [
            { url: 'https://subs.example.com/en.srt', lang: 'en', ext: 'srt', label: 'English' },
            { url: 'https://subs.example.com/es.srt', lang: 'es', ext: 'srt', label: 'Spanish' },
          ],
        }
      )
    ).rejects.toThrow('aria2 sub enqueue failed');

    expect(aria2Client.remove).toHaveBeenCalledWith('vid-1');
    expect(aria2Client.remove).toHaveBeenCalledWith('aud-1');
    expect(aria2Client.remove).toHaveBeenCalledWith('sub-1');
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('sub-1');
    expect(store.getState().pendingMuxes).toHaveLength(0);
  });

  it('skips failed companion subtitle tracks and proceeds with mux instead of hanging', async () => {
    const store = makeTestStore();
    const mux = {
      videoGid: 'vid-1',
      audioGid: 'aud-1',
      audioTracks: [{ gid: 'aud-1', language: 'eng', label: 'English', isDefault: true }],
      subtitleTracks: [
        { gid: 'sub-ok', lang: 'en', language: 'eng', label: 'English', ext: 'srt' as const },
        { gid: 'sub-fail', lang: 'es', language: 'spa', label: 'Spanish', ext: 'srt' as const },
      ],
      finalFilename: 'Movie.mp4',
      status: 'waiting' as const,
    };
    // Note: get().failed is intentionally EMPTY because fetchDownloadsAction filters out
    // companion subtitle GIDs before committing state. The unfiltered `failed` list from aria2
    // must be checked directly so mux does not hang.
    store.setState({
      pendingMuxes: [mux],
      failed: [],
    });

    const unfilteredFailed = [
      {
        gid: 'sub-fail',
        status: 'error' as const,
        totalLength: '100',
        completedLength: '0',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [],
      },
    ];

    const completed = [
      {
        gid: 'vid-1',
        status: 'complete' as const,
        totalLength: '500',
        completedLength: '500',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Movie.video.mp4', length: '500', completedLength: '500', uris: [] }],
      },
      {
        gid: 'aud-1',
        status: 'complete' as const,
        totalLength: '100',
        completedLength: '100',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Movie.audio.0.eng.m4a', length: '100', completedLength: '100', uris: [] }],
      },
      {
        gid: 'sub-ok',
        status: 'complete' as const,
        totalLength: '10',
        completedLength: '10',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [{ path: '/downloads/Movie.sub.0.en.srt', length: '10', completedLength: '10', uris: [] }],
      },
    ];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await launchWaitingMuxes({
      ctx: {
        set: store.setState,
        get: store.getState,
        bumpMutationGeneration: () => {},
        getFetchGeneration: () => 1,
        reservedFilenames: new Set(),
        resolveUniqueFilename: async (n) => ({ uniqueName: n }),
      },
      myGen: 1,
      pendingMuxes: [mux],
      completed,
      failed: unfilteredFailed,
      getCachedMeta: async () => null,
      notify: async () => {},
    });
    await new Promise((r) => setTimeout(r, 10));
    warnSpy.mockRestore();

    expect(runFfmpegMux).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runFfmpegMux).mock.calls[0][0].subtitleInputs).toEqual([
      { path: '/downloads/Movie.sub.0.en.srt', language: 'eng', label: 'English' },
    ]);
  });

  it('skips isCompanionSubtitle entries and pendingMux subtitle GIDs during rehydration', async () => {
    const store = makeTestStore();
    store.setState({
      pendingMuxes: [
        {
          videoGid: 'vid-1',
          audioGid: 'aud-1',
          subtitleTracks: [{ gid: 'sub-pending', lang: 'en', ext: 'srt' }],
          finalFilename: 'Movie.mp4',
          status: 'waiting',
        },
      ],
    });
    mockMetaMap.set('sub-pending', { totalLength: '10', completedLength: '10', status: 'complete', title: 'Movie.sub.0.en.srt' });
    mockMetaMap.set('sub-orphan', {
      totalLength: '10',
      completedLength: '10',
      status: 'complete',
      title: 'Movie.sub.1.es.srt',
      isCompanionSubtitle: true,
    });

    const filteredCompleted: Array<{ gid: string }> = [];
    await rehydrateMissingDownloads({
      ctx: {
        set: store.setState,
        get: store.getState,
        bumpMutationGeneration: () => {},
        getFetchGeneration: () => 1,
        reservedFilenames: new Set(),
        resolveUniqueFilename: async (n) => ({ uniqueName: n }),
      },
      myGen: 1,
      isTauriEnv: false,
      nowMs: Date.now(),
      metaStore: {
        keys: async () => ['sub-pending', 'sub-orphan'],
        save: async () => {},
      } as never,
      allDownloads: [],
      audioGidSet: new Set(),
      filteredActive: [],
      filteredCompleted: filteredCompleted as never,
      filteredFailed: [],
      fetchedMetadataUpdates: {},
      getCachedMeta: async (gid) => (mockMetaMap.get(gid) as never) ?? null,
      setCachedMeta: async () => {},
    });

    expect(filteredCompleted).toHaveLength(0);
  });

  it('cancels and deletes companion subtitle GIDs when video task is cancelled', async () => {
    const store = makeTestStore();
    mockMetaMap.set('vid-1', { totalLength: '500', completedLength: '0', status: 'active', muxFinalFilename: 'Movie.mp4' });
    mockMetaMap.set('sub-1', { totalLength: '10', completedLength: '0', status: 'active', isCompanionSubtitle: true, companionVideoGid: 'vid-1' });
    store.setState({
      pendingMuxes: [
        {
          videoGid: 'vid-1',
          audioGid: 'aud-1',
          subtitleTracks: [{ gid: 'sub-1', lang: 'en', ext: 'srt' }],
          finalFilename: 'Movie.mp4',
          status: 'waiting',
        },
      ],
    });

    await store.getState().cancelDownload('vid-1');

    expect(aria2Client.remove).toHaveBeenCalledWith('sub-1');
    expect(mockMetaMap.has('sub-1')).toBe(false);
    expect(store.getState().pendingMuxes).toHaveLength(0);
  });
});
