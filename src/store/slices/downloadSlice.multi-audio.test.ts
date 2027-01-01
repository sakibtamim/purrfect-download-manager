import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  _resetMetaStoreForTesting,
  CachedMeta,
  buildMuxFfmpegArgs,
  getMuxAudioTracks,
  getMuxAudioGids,
} from './downloadSlice';
import { PendingMux } from '../types';
import { aria2Client, Aria2Download } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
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

describe('multi-audio stream muxing, language metadata, and lifecycle', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.restoreAllMocks();
    _resetMetaStoreForTesting();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    vi.mocked(sendNotification).mockClear();
    stubDefaultAria2();
  });

  afterEach(() => {
    restoreWindow(originalWindow);
    aria2Client.setUseMulticall(true);
  });

  it('buildMuxFfmpegArgs preserves legacy args for untagged single-audio and adds ISO-639-2/T metadata for regional/multi-audio', () => {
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
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:a:0',
      '-c:v', 'copy', '-c:a', 'copy',
      '-disposition:a:0', 'default', '-metadata:s:a:0', 'language=hin', '-metadata:s:a:0', 'title=Hindi',
      '-disposition:a:1', '0', '-metadata:s:a:1', 'language=eng', '-metadata:s:a:1', 'title=English',
      '-disposition:a:2', '0', '-metadata:s:a:2', 'language=ben', '-metadata:s:a:2', 'title=Bengali',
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
    const metaStore = await seedMeta({});
    setTauriWindow();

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
    vi.spyOn(aria2Client, 'addDownloadGuarded').mockImplementation(async (params) => {
      addUriCalls.push({ uris: [params.url], options: { out: params.out, dir: params.dir } });
      return `gid-${addUriCalls.length}`;
    });

    const useTestStore = createDownloadTestStore();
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

    expect(addUriCalls.map((c) => [c.uris[0], c.options?.out])).toEqual([
      ['http://127.0.0.1:54321/stream/v1', 'Dual Audio Film.video.mp4'],
      ['http://127.0.0.1:54321/stream/a-hi', 'Dual Audio Film.audio.0.hin.m4a'],
      ['http://127.0.0.1:54321/stream/a-en', 'Dual Audio Film.audio.1.eng.m4a'],
    ]);

    expect(useTestStore.getState().pendingMuxes[0]).toMatchObject({
      videoGid: 'gid-1',
      audioGid: 'gid-2',
      finalFilename: 'Dual Audio Film.mp4',
      audioTracks: [
        { gid: 'gid-2', language: 'hin', label: 'Hindi', isDefault: true },
        { gid: 'gid-3', language: 'eng', label: 'English', isDefault: false },
      ],
    });

    const vMeta = await metaStore.get<CachedMeta>('gid-1');
    expect(vMeta?.companionAudioTracks).toHaveLength(2);
    expect(await metaStore.get<CachedMeta>('gid-2')).toMatchObject({
      audioLanguage: 'hin',
      audioLabel: 'Hindi',
      isDefaultAudio: true,
    });
    expect(await metaStore.get<CachedMeta>('gid-3')).toMatchObject({
      audioLanguage: 'eng',
      audioLabel: 'English',
      isDefaultAudio: false,
    });
  });

  it('rehydrates multi-track PendingMux regardless of aria2 task order, aggregates metrics, muxes, and cleans up all companion audio artifacts', async () => {
    const metaStore = await seedMeta({
      'multi-vid': {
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
      },
      'multi-aud-0': {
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
      },
      'multi-aud-1': {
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
      },
    });

    // Audio tasks appear BEFORE video task
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({ gid: 'multi-aud-1', status: 'complete', totalLength: '1000', filePath: '/downloads/Dual.audio.1.eng.m4a' }),
      makeTask({ gid: 'multi-aud-0', status: 'complete', totalLength: '1000', filePath: '/downloads/Dual.audio.0.hin.m4a' }),
      makeTask({ gid: 'multi-vid', status: 'complete', totalLength: '4000', filePath: '/downloads/Dual.video.mp4' }),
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

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 10));

    expect(capturedMuxArgs).toEqual({
      taskId: expect.any(String),
      vPath: '/downloads/Dual.video.mp4',
      audioInputs: [
        { path: '/downloads/Dual.audio.0.hin.m4a', language: 'hin', label: 'Hindi', isDefault: true },
        { path: '/downloads/Dual.audio.1.eng.m4a', language: 'eng', label: 'English', isDefault: false },
      ],
      finalPath: '/downloads/Dual.mp4',
    });

    const active = useTestStore.getState().active;
    expect(
      active.map((d) => ({
        gid: d.gid,
        totalLength: Number(d.totalLength),
        status: d.status,
      }))
    ).toEqual([{ gid: 'multi-vid', totalLength: 6000, status: 'muxing' }]);

    setTauriWindow();
    resolveMux(0);
    await new Promise((r) => setTimeout(r, 20));

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(await metaStore.get('multi-aud-0')).toBeNull();
    expect(await metaStore.get('multi-aud-1')).toBeNull();
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('multi-aud-0');
    expect(aria2Client.removeDownloadResult).toHaveBeenCalledWith('multi-aud-1');

    const deletedPaths = getDeletedPaths();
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

    const metaStore = await seedMeta({
      'v-multi': { totalLength: '3000', completedLength: '1000', muxFinalFilename: 'Film.mp4' },
      'a-multi-0': { totalLength: '500', completedLength: '200', isCompanionAudio: true, companionVideoGid: 'v-multi' },
      'a-multi-1': { totalLength: '500', completedLength: '200', isCompanionAudio: true, companionVideoGid: 'v-multi' },
    });

    const activeTasks: Aria2Download[] = [
      makeTask({ gid: 'v-multi', totalLength: '3000', completedLength: '1000', filePath: '/downloads/Film.video.mp4' }),
      makeTask({ gid: 'a-multi-0', totalLength: '500', completedLength: '200', filePath: '/downloads/Film.audio.0.hin.m4a' }),
      makeTask({ gid: 'a-multi-1', totalLength: '500', completedLength: '200', filePath: '/downloads/Film.audio.1.eng.m4a' }),
    ];
    vi.spyOn(aria2Client, 'tellActive').mockImplementation(async () =>
      activeTasks.filter((t) => !removedFromAria.has(t.gid))
    );

    const useTestStore = createDownloadTestStore({
      active: activeTasks,
      pendingMuxes: [
        {
          videoGid: 'v-multi',
          audioGid: 'a-multi-0',
          audioTracks: [
            { gid: 'a-multi-0', language: 'hin', label: 'Hindi', isDefault: true },
            { gid: 'a-multi-1', language: 'eng', label: 'English', isDefault: false },
          ],
          finalFilename: 'Film.mp4',
          status: 'waiting',
        },
      ],
    });

    await useTestStore.getState().pauseDownload('v-multi');
    expect(pauseSpy.mock.calls.map((c) => c[0])).toEqual(['v-multi', 'a-multi-0', 'a-multi-1']);

    await useTestStore.getState().resumeDownload('v-multi');
    expect(unpauseSpy.mock.calls.map((c) => c[0])).toEqual(['v-multi', 'a-multi-0', 'a-multi-1']);

    setTauriWindow();
    await useTestStore.getState().deleteDownload('v-multi', true);
    expect(removeSpy.mock.calls.map((c) => c[0])).toEqual(['v-multi', 'a-multi-0', 'a-multi-1']);
    expect(removeResultSpy.mock.calls.map((c) => c[0])).toContain('a-multi-0');
    expect(removeResultSpy.mock.calls.map((c) => c[0])).toContain('a-multi-1');
    expect(await metaStore.get('a-multi-0')).toBeNull();
    expect(await metaStore.get('a-multi-1')).toBeNull();

    const deletedPaths = getDeletedPaths();
    for (const p of [
      '/downloads/Film.mp4',
      '/downloads/Film.video.mp4',
      '/downloads/Film.audio.0.hin.m4a',
      '/downloads/Film.audio.1.eng.m4a',
      '/downloads/Film.audio.1.eng.m4a.aria2',
    ]) {
      expect(deletedPaths).toContain(p);
    }

    // Verify cancelDownload removes all companion audio GIDs, deletes partial audio artifacts, and strips mux fields
    await seedMeta({
      'v-cancel': {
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
      },
      'a-cancel-0': { isCompanionAudio: true, companionVideoGid: 'v-cancel', dir: '/downloads', path: '/downloads/Cancel.audio.0.hin.m4a' },
      'a-cancel-1': { isCompanionAudio: true, companionVideoGid: 'v-cancel', dir: '/downloads', path: '/downloads/Cancel.audio.1.eng.m4a' },
    });

    vi.mocked(invoke).mockClear();
    removeSpy.mockClear();
    removeResultSpy.mockClear();

    const cancelActive: Aria2Download[] = [
      makeTask({ gid: 'v-cancel', totalLength: '1000', completedLength: '100', filePath: '/downloads/Cancel.video.mp4' }),
      makeTask({ gid: 'a-cancel-0', totalLength: '300', completedLength: '50', filePath: '/downloads/Cancel.audio.0.hin.m4a' }),
      makeTask({ gid: 'a-cancel-1', totalLength: '300', completedLength: '50', filePath: '/downloads/Cancel.audio.1.eng.m4a' }),
    ];

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue(
      cancelActive.map((t) => ({ ...t, status: 'removed' as const }))
    );

    useTestStore.setState({
      active: cancelActive,
      downloadMetadata: {
        'v-cancel': { title: 'Cancel.mp4' },
        'a-cancel-0': { title: 'Cancel.mp4' },
        'a-cancel-1': { title: 'Cancel.mp4' },
      },
      pendingMuxes: [
        {
          videoGid: 'v-cancel',
          audioGid: 'a-cancel-0',
          audioTracks: [
            { gid: 'a-cancel-0', language: 'hin', label: 'Hindi', isDefault: true },
            { gid: 'a-cancel-1', language: 'eng', label: 'English', isDefault: false },
          ],
          finalFilename: 'Cancel.mp4',
          status: 'waiting',
        },
      ],
    });

    await useTestStore.getState().cancelDownload('v-cancel');

    expect(removeSpy.mock.calls.map((c) => c[0])).toEqual(['v-cancel', 'a-cancel-0', 'a-cancel-1']);
    expect(removeResultSpy.mock.calls.map((c) => c[0])).toEqual(['a-cancel-0', 'a-cancel-1']);
    expect(await metaStore.get('a-cancel-0')).toBeNull();
    expect(await metaStore.get('a-cancel-1')).toBeNull();
    expect(useTestStore.getState().downloadMetadata['a-cancel-0']).toBeUndefined();
    expect(useTestStore.getState().downloadMetadata['a-cancel-1']).toBeUndefined();

    const cancelledVidMeta = await metaStore.get<CachedMeta>('v-cancel');
    expect({
      status: cancelledVidMeta?.status,
      hasMuxFields: Boolean(
        cancelledVidMeta?.companionAudioGid ||
          cancelledVidMeta?.companionAudioTracks ||
          cancelledVidMeta?.companionGid ||
          cancelledVidMeta?.muxFinalFilename
      ),
    }).toEqual({ status: 'removed', hasMuxFields: false });

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(useTestStore.getState().failed.map((f) => f.gid)).toEqual(['v-cancel']);

    const cancelDeletedPaths = getDeletedPaths();
    for (const p of [
      '/downloads/Cancel.audio.0.hin.m4a',
      '/downloads/Cancel.audio.0.hin.m4a.aria2',
      '/downloads/Cancel.audio.1.eng.m4a',
      '/downloads/Cancel.audio.1.eng.m4a.aria2',
    ]) {
      expect(cancelDeletedPaths).toContain(p);
    }
  });

  it('fetchDownloads uses fetchStatusSnapshot and aggregates connections across muxed video and companion audio GIDs', async () => {
    await seedMeta({
      'v-mux-conn': {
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
      },
      'a-mux-conn-0': { isCompanionAudio: true, companionVideoGid: 'v-mux-conn', dir: '/downloads' },
      'a-mux-conn-1': { isCompanionAudio: true, companionVideoGid: 'v-mux-conn', dir: '/downloads' },
    });

    const useTestStore = createDownloadTestStore();
    const videoStream = makeTask({ gid: 'v-mux-conn', totalLength: '1000', completedLength: '250', downloadSpeed: '5000', connections: '8', filePath: '/downloads/Movie.video.mp4' });
    const audioHi = makeTask({ gid: 'a-mux-conn-0', totalLength: '200', completedLength: '100', downloadSpeed: '1200', connections: '4', filePath: '/downloads/Movie.audio.0.hin.m4a' });
    const audioEn = makeTask({ gid: 'a-mux-conn-1', totalLength: '300', completedLength: '150', downloadSpeed: '800', connections: '2', filePath: '/downloads/Movie.audio.1.eng.m4a' });

    const snapshotSpy = vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockResolvedValue({
      active: [videoStream, audioHi, audioEn],
      waiting: [],
      stopped: [],
      stats: { downloadSpeed: '9999', numActive: '3', numWaiting: '0', numStopped: '0' },
    });

    await useTestStore.getState().fetchDownloads();

    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    const activeList = useTestStore.getState().active;
    const aggregated = activeList[0];
    expect({
      visibleGids: activeList.map((d) => d.gid),
      totalLength: Number(aggregated.totalLength),
      completedLength: Number(aggregated.completedLength),
      downloadSpeed: Number(aggregated.downloadSpeed),
      connections: Number(aggregated.connections),
      globalSpeed: Number(useTestStore.getState().globalSpeed),
    }).toEqual({
      visibleGids: ['v-mux-conn'],
      totalLength: 1500,
      completedLength: 500,
      downloadSpeed: 7000,
      connections: 14,
      globalSpeed: 9999,
    });
  });

  it('skips pause/unpause on already-finished companion audio and suppresses benign transition warnings', async () => {
    const metaStore = await seedMeta({
      'vid-active': {
        totalLength: '1000',
        completedLength: '200',
        dir: '/downloads',
        companionAudioGid: 'aud-done',
        muxFinalFilename: 'Movie.mp4',
      },
      'aud-done': {
        isCompanionAudio: true,
        companionVideoGid: 'vid-active',
        status: 'complete',
        totalLength: '300',
        completedLength: '300',
        dir: '/downloads',
      },
    });

    let vidStatus: 'active' | 'paused' = 'active';
    const ops: string[] = [];
    const warnings: string[] = [];
    let pauseBehavior: 'normal' | 'benign' | 'fatal' = 'normal';

    vi.spyOn(console, 'warn').mockImplementation((msg: unknown) => {
      warnings.push(String(msg));
    });
    vi.spyOn(aria2Client, 'pause').mockImplementation(async (g: string) => {
      ops.push(`pause:${g}`);
      if (pauseBehavior === 'benign' && g === 'aud-race') {
        throw new Error('Aria2 RPC Error: GID#aud-race cannot be paused now');
      }
      if (pauseBehavior === 'fatal' && g === 'aud-race') {
        throw new Error('ECONNREFUSED');
      }
      if (g === 'vid-active') vidStatus = 'paused';
      return 'ok';
    });
    vi.spyOn(aria2Client, 'unpause').mockImplementation(async (g: string) => {
      ops.push(`unpause:${g}`);
      if (g === 'vid-active') vidStatus = 'active';
      return 'ok';
    });
    vi.spyOn(aria2Client, 'changeUri').mockImplementation(async (g: string) => {
      ops.push(`changeUri:${g}`);
      return [1, 1];
    });
    vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockImplementation(async () => ({
      active: vidStatus === 'active'
        ? [makeTask({ gid: 'vid-active', status: 'active', totalLength: '1000', completedLength: '200', downloadSpeed: '500', filePath: '/downloads/Movie.video.mp4' })]
        : [],
      waiting: vidStatus === 'paused'
        ? [makeTask({ gid: 'vid-active', status: 'paused', totalLength: '1000', completedLength: '200', filePath: '/downloads/Movie.video.mp4' })]
        : [],
      stopped: [makeTask({ gid: 'aud-done', status: 'complete', totalLength: '300', filePath: '/downloads/Movie.audio.m4a' })],
      stats: { downloadSpeed: vidStatus === 'active' ? '500' : '0', numActive: vidStatus === 'active' ? '1' : '0', numWaiting: vidStatus === 'paused' ? '1' : '0', numStopped: '1' },
    }));

    const useTestStore = createDownloadTestStore({
      pendingMuxes: [{ videoGid: 'vid-active', audioGid: 'aud-done', finalFilename: 'Movie.mp4', status: 'waiting' }],
    });

    await useTestStore.getState().pauseDownload('vid-active');
    expect({
      active: useTestStore.getState().active.map((d) => ({ gid: d.gid, status: d.status })),
      completedCount: useTestStore.getState().completed.length,
      audStatus: (await metaStore.get<CachedMeta>('aud-done'))?.status,
      ops: [...ops],
      warnings: [...warnings],
    }).toEqual({
      active: [{ gid: 'vid-active', status: 'paused' }],
      completedCount: 0,
      audStatus: 'complete',
      ops: ['pause:vid-active'],
      warnings: [],
    });

    ops.length = 0;
    await useTestStore.getState().resumeDownload('vid-active');
    expect({
      active: useTestStore.getState().active.map((d) => ({ gid: d.gid, status: d.status })),
      muxVideoGid: useTestStore.getState().pendingMuxes[0]?.videoGid,
      ops: [...ops],
      warnings: [...warnings],
    }).toEqual({
      active: [{ gid: 'vid-active', status: 'active' }],
      muxVideoGid: 'vid-active',
      ops: ['unpause:vid-active'],
      warnings: [],
    });

    ops.length = 0;
    pauseBehavior = 'benign';
    useTestStore.setState({
      pendingMuxes: [{ videoGid: 'vid-race', audioGid: 'aud-race', finalFilename: 'Race.mp4', status: 'waiting' }],
    });
    await useTestStore.getState().pauseDownload('vid-race');
    expect({ ops: [...ops], warnings: [...warnings] }).toEqual({
      ops: ['pause:vid-race', 'pause:aud-race'],
      warnings: [],
    });

    pauseBehavior = 'fatal';
    await useTestStore.getState().pauseDownload('vid-race');
    expect(warnings).toEqual(['Failed to pause companion audio download']);
  });
});
