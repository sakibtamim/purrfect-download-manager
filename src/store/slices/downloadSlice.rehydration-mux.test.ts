import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getMetaStore, _resetMetaStoreForTesting, CachedMeta } from './downloadSlice';
import { aria2Client } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import { isPermissionGranted, sendNotification } from '@tauri-apps/plugin-notification';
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

describe('Persistent completed download rehydration — pending mux reconstruction', () => {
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

  it('fetchDownloads reconstructs pendingMuxes from metaStore across page reload', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([
      makeTask({
        gid: 'reconstruct-vid',
        totalLength: '2000',
        completedLength: '1000',
        downloadSpeed: '50',
        filePath: '/downloads/movie.video.mp4',
      }),
      makeTask({
        gid: 'reconstruct-aud',
        totalLength: '500',
        completedLength: '250',
        downloadSpeed: '10',
        filePath: '/downloads/movie.audio.m4a',
      }),
    ]);

    await seedMeta({
      'reconstruct-vid': {
        companionGid: 'reconstruct-aud',
        muxFinalFilename: 'movie.mp4',
        totalLength: '2000',
        completedLength: '1000',
        addedAt: Date.now(),
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const { active } = useTestStore.getState();
    expect(active.some((d) => d.gid === 'reconstruct-vid')).toBe(true);
    expect(active.some((d) => d.gid === 'reconstruct-aud')).toBe(false);
  });

  it('correctly assigns video and audio roles when audio task appears first in allDownloads', async () => {
    const audioTask = makeTask({
      gid: 'audio-task-first',
      totalLength: '1000',
      completedLength: '500',
      downloadSpeed: '50',
      filePath: '/downloads/my-video.audio.m4a',
    });
    const videoTask = makeTask({
      gid: 'video-task-second',
      totalLength: '4000',
      completedLength: '2000',
      downloadSpeed: '200',
      filePath: '/downloads/my-video.video.mp4',
    });

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([audioTask, videoTask]);

    await seedMeta({
      'video-task-second': {
        companionAudioGid: 'audio-task-first',
        companionGid: 'audio-task-first',
        muxFinalFilename: 'my-video.mp4',
        totalLength: '4000',
        completedLength: '2000',
        addedAt: 1000,
      },
      'audio-task-first': {
        companionVideoGid: 'video-task-second',
        isCompanionAudio: true,
        companionGid: 'video-task-second',
        muxFinalFilename: 'my-video.mp4',
        totalLength: '1000',
        completedLength: '500',
        addedAt: 1000,
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const { active, completed, failed, pendingMuxes } = useTestStore.getState();
    expect(pendingMuxes).toHaveLength(1);
    expect(pendingMuxes[0]).toMatchObject({
      videoGid: 'video-task-second',
      audioGid: 'audio-task-first',
      finalFilename: 'my-video.mp4',
    });

    expect(active.map((d) => d.gid)).toEqual(['video-task-second']);
    expect(completed.some((d) => d.gid === 'audio-task-first')).toBe(false);
    expect(failed.some((d) => d.gid === 'audio-task-first')).toBe(false);

    expect(Number(active[0].totalLength)).toBe(5000);
    expect(Number(active[0].completedLength)).toBe(2500);
    expect(Number(active[0].downloadSpeed)).toBe(250);
    expect(active[0].files[0].path).toBe('/downloads/my-video.mp4');
  });

  it('backward compatibility: correctly assigns video and audio roles when audio task appears first with legacy metadata', async () => {
    const audioTask = makeTask({
      gid: 'legacy-aud-1',
      totalLength: '1500',
      completedLength: '750',
      downloadSpeed: '30',
      filePath: '/downloads/legacy.audio.m4a',
    });
    const videoTask = makeTask({
      gid: 'legacy-vid-1',
      totalLength: '6000',
      completedLength: '3000',
      downloadSpeed: '120',
      filePath: '/downloads/legacy.video.mp4',
    });

    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([audioTask, videoTask]);

    await seedMeta({
      'legacy-vid-1': {
        companionGid: 'legacy-aud-1',
        muxFinalFilename: 'legacy.mp4',
        downloadUrl: 'https://rr1---sn.googlevideo.com/videoplayback?itag=137',
        totalLength: '6000',
        completedLength: '3000',
        addedAt: 2000,
      },
      'legacy-aud-1': {
        companionGid: 'legacy-vid-1',
        muxFinalFilename: 'legacy.mp4',
        downloadUrl: 'https://rr1---sn.googlevideo.com/videoplayback?itag=140',
        totalLength: '1500',
        completedLength: '750',
        addedAt: 2000,
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const { active, pendingMuxes } = useTestStore.getState();
    expect(pendingMuxes).toHaveLength(1);
    expect(pendingMuxes[0].videoGid).toBe('legacy-vid-1');
    expect(pendingMuxes[0].audioGid).toBe('legacy-aud-1');
    expect(active.map((d) => d.gid)).toEqual(['legacy-vid-1']);
  });

  it('addDownload stores companionAudioGid on video task and companionVideoGid/isCompanionAudio on audio task', async () => {
    let callCount = 0;
    vi.spyOn(aria2Client, 'addUri').mockImplementation(async () => {
      callCount++;
      return callCount === 1 ? 'yt-vid-gid' : 'yt-aud-gid';
    });

    const useTestStore = createDownloadTestStore();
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

    expect(vidMeta).toMatchObject({
      companionAudioGid: 'yt-aud-gid',
      companionGid: 'yt-aud-gid',
      muxFinalFilename: 'YouTube Video.mp4',
    });
    expect(audMeta).toMatchObject({
      companionVideoGid: 'yt-vid-gid',
      isCompanionAudio: true,
      companionGid: 'yt-vid-gid',
      muxFinalFilename: 'YouTube Video.mp4',
    });
  });

  it('resolves pendingMuxes when completed downloads fallback to metaStore if files exist on disk', async () => {
    vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([
      makeTask({
        gid: 'fallback-vid-gid',
        status: 'active',
        totalLength: '8000',
        completedLength: '8000',
        filePath: '/downloads/clip.video.mp4',
      }),
      makeTask({
        gid: 'fallback-aud-gid',
        status: 'active',
        totalLength: '2000',
        completedLength: '2000',
        filePath: '/downloads/clip.audio.m4a',
      }),
    ]);

    await seedMeta({
      'fallback-vid-gid': {
        status: 'complete',
        totalLength: '8000',
        completedLength: '8000',
        path: '/downloads/clip.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'fallback-aud-gid',
        companionGid: 'fallback-aud-gid',
        muxFinalFilename: 'clip.mp4',
        addedAt: Date.now(),
      },
      'fallback-aud-gid': {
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
      },
    });

    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === 'ffmpeg_mux') return new Promise<number>(() => {});
      return Promise.resolve(undefined);
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();

    const { pendingMuxes, active } = useTestStore.getState();
    expect(
      pendingMuxes.map((m) => ({
        pair: `${m.videoGid}->${m.audioGid}`,
        status: m.status,
        visibleActiveCount: active.length,
      }))
    ).toEqual([
      {
        pair: 'fallback-vid-gid->fallback-aud-gid',
        status: 'muxing',
        visibleActiveCount: 1,
      },
    ]);
  });

  it('resolves a unique output path and muxes when finalPath already exists on disk instead of deleting unmuxed streams', async () => {
    const metaStore = await seedMeta({
      'premerged-vid': {
        status: 'complete',
        totalLength: '5000',
        completedLength: '5000',
        path: '/downloads/premerged.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'premerged-aud',
        companionGid: 'premerged-aud',
        muxFinalFilename: 'already-merged.mp4',
        addedAt: Date.now(),
      },
      'premerged-aud': {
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
      },
    });

    setTauriWindow();
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'check_downloaded_file_exists') {
        const p = (args as { path: string }).path;
        if (p === '/downloads/already-merged.mp4') return true;
        if (p === '/downloads/already-merged (1).mp4') return false;
        return true;
      }
      if (cmd === 'ffmpeg_mux') return 0;
      return undefined;
    });

    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'premerged-vid',
        status: 'complete',
        totalLength: '5000',
        filePath: '/downloads/premerged.video.mp4',
      }),
      makeTask({
        gid: 'premerged-aud',
        status: 'complete',
        totalLength: '1000',
        filePath: '/downloads/premerged.audio.m4a',
      }),
    ]);

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 20));

    expect(invoke).toHaveBeenCalledWith(
      'ffmpeg_mux',
      expect.objectContaining({
        vPath: '/downloads/premerged.video.mp4',
        finalPath: '/downloads/already-merged (1).mp4',
      })
    );

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    const completed = useTestStore.getState().completed;
    expect(completed.find((c) => c.gid === 'premerged-vid')?.files[0].path).toBe(
      '/downloads/already-merged (1).mp4'
    );
    const vidMeta = await metaStore.get<CachedMeta>('premerged-vid');
    expect(vidMeta?.companionAudioGid).toBeUndefined();
    expect(vidMeta?.companionGid).toBeUndefined();
    expect(vidMeta?.muxFinalFilename).toBeUndefined();
    expect(await metaStore.get('premerged-aud')).toBeNull();
  });

  it('cleans up pendingMuxes and companion metadata on ffmpeg failure to prevent infinite notification loops', async () => {
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'fail-vid-1',
        status: 'complete',
        totalLength: '5000',
        filePath: '/downloads/fail.video.mp4',
      }),
      makeTask({
        gid: 'fail-aud-1',
        status: 'complete',
        totalLength: '1000',
        filePath: '/downloads/fail.audio.m4a',
      }),
    ]);

    const metaStore = await seedMeta({
      'fail-vid-1': {
        status: 'complete',
        totalLength: '5000',
        completedLength: '5000',
        path: '/downloads/fail.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'fail-aud-1',
        companionGid: 'fail-aud-1',
        muxFinalFilename: 'fail.mp4',
        addedAt: Date.now(),
      },
      'fail-aud-1': {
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
      },
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 50));

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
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
