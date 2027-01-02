import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _resetMetaStoreForTesting, CachedMeta } from './downloadSlice';
import { aria2Client } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isPermissionGranted, sendNotification } from '@tauri-apps/plugin-notification';
import fs from 'fs';
import path from 'path';
import {
  createDownloadTestStore,
  makeTask,
  restoreWindow,
  seedMeta,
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

describe('FFmpeg muxing via Rust ffmpeg_mux IPC and progress events', () => {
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

  it('invokes ffmpeg_mux with Unicode finalPath, tracks taskId-filtered ffmpeg-progress, and cleans up listener', async () => {
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'vid-utf8',
        status: 'complete',
        totalLength: '6000',
        filePath: '/downloads/অজ্ঞাতনামা.video.mp4',
      }),
      makeTask({
        gid: 'aud-utf8',
        status: 'complete',
        totalLength: '2000',
        filePath: '/downloads/অজ্ঞাতনামা.audio.m4a',
      }),
    ]);

    await seedMeta({
      'vid-utf8': {
        status: 'complete',
        totalLength: '6000',
        completedLength: '6000',
        path: '/downloads/অজ্ঞাতনামা.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'aud-utf8',
        muxFinalFilename: 'অজ্ঞাতনামা.mp4',
        addedAt: Date.now(),
      },
      'aud-utf8': {
        status: 'complete',
        totalLength: '2000',
        completedLength: '2000',
        path: '/downloads/অজ্ঞাতনামা.audio.m4a',
        dir: '/downloads',
        companionVideoGid: 'vid-utf8',
        isCompanionAudio: true,
        muxFinalFilename: 'অজ্ঞাতনামা.mp4',
        addedAt: Date.now(),
      },
    });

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

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 10));

    expect(listen).toHaveBeenCalledWith('ffmpeg-progress', expect.any(Function));
    expect(capturedMuxArgs).toEqual({
      taskId: expect.any(String),
      vPath: '/downloads/অজ্ঞাতনামা.video.mp4',
      audioInputs: [{ path: '/downloads/অজ্ঞাতনামা.audio.m4a', isDefault: true }],
      finalPath: '/downloads/অজ্ঞাতনামা.mp4',
    });

    const taskId = capturedMuxArgs!.taskId as string;

    const nowSpy = vi.spyOn(Date, 'now');
    let fakeNow = 10_000;
    nowSpy.mockImplementation(() => fakeNow);
    try {
      progressRef.cb?.({ payload: { taskId: 'unrelated-task', line: 'total_size=4000' } });
      expect(useTestStore.getState().pendingMuxes[0].progress).toBeUndefined();

      progressRef.cb?.({ payload: { taskId, line: 'total_size=4000' } });
      expect(useTestStore.getState().pendingMuxes[0].progress).toBe(50);

      // Throttled within 250ms window
      fakeNow += 100;
      progressRef.cb?.({ payload: { taskId, line: 'total_size=5000' } });
      expect(useTestStore.getState().pendingMuxes[0].progress).toBe(50);

      // Flushes once 250ms window has elapsed
      fakeNow += 160;
      progressRef.cb?.({ payload: { taskId, line: 'total_size=6000' } });
      expect(useTestStore.getState().pendingMuxes[0].progress).toBe(75);
    } finally {
      nowSpy.mockRestore();
    }

    resolveMux(0);
    await new Promise((r) => setTimeout(r, 20));

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    const completed = useTestStore.getState().completed;
    expect(completed.find((c) => c.gid === 'vid-utf8')?.files[0].path).toBe(
      '/downloads/অজ্ঞাতনামা.mp4'
    );
    expect(sendNotification).toHaveBeenCalledWith({
      title: 'Download Complete',
      body: '1 file(s) finished downloading.',
    });
    expect(sendNotification).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Video Processing Complete' })
    );
  });

  it('normalizes language codes to ISO-639-2 and strips CR/LF/NUL from track labels before invoking ffmpeg_mux', async () => {
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'vid-sanitize',
        status: 'complete',
        totalLength: '4000',
        filePath: '/downloads/vid.video.mp4',
      }),
      makeTask({
        gid: 'aud-sanitize',
        status: 'complete',
        totalLength: '1000',
        filePath: '/downloads/aud.audio.m4a',
      }),
    ]);

    await seedMeta({
      'vid-sanitize': {
        status: 'complete',
        totalLength: '4000',
        completedLength: '4000',
        path: '/downloads/vid.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'aud-sanitize',
        muxFinalFilename: 'merged.mp4',
        addedAt: Date.now(),
      },
      'aud-sanitize': {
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
      },
    });

    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'ffmpeg_mux' ? 0 : undefined));

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 20));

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
    expect(useTestStore.getState().completed.find((c) => c.gid === 'vid-sanitize')?.files[0].path).toBe(
      '/downloads/merged.mp4'
    );
  });

  it('handles non-zero exit code from ffmpeg_mux and purges pending mux state', async () => {
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'vid-fail-code',
        status: 'complete',
        totalLength: '3000',
        filePath: '/downloads/fail.video.mp4',
      }),
      makeTask({
        gid: 'aud-fail-code',
        status: 'complete',
        totalLength: '1000',
        filePath: '/downloads/fail.audio.m4a',
      }),
    ]);

    const metaStore = await seedMeta({
      'vid-fail-code': {
        status: 'complete',
        totalLength: '3000',
        completedLength: '3000',
        path: '/downloads/fail.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'aud-fail-code',
        muxFinalFilename: 'fail.mp4',
        addedAt: Date.now(),
      },
      'aud-fail-code': {
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        path: '/downloads/fail.audio.m4a',
        dir: '/downloads',
        companionVideoGid: 'vid-fail-code',
        isCompanionAudio: true,
        muxFinalFilename: 'fail.mp4',
        addedAt: Date.now(),
      },
    });

    const unlistenSpy = vi.fn();
    vi.mocked(listen).mockResolvedValue(unlistenSpy);
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'ffmpeg_mux' ? 1 : undefined));

    const useTestStore = createDownloadTestStore();
    useTestStore.setState({ postQueueAction: 'shutdown', postQueueArmed: true, postQueueSawError: false });
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 20));

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(useTestStore.getState().postQueueSawError).toBe(true);
    const vidMeta = await metaStore.get<CachedMeta>('vid-fail-code');
    expect(vidMeta?.muxFinalFilename).toBeUndefined();
  });

  it('prevents duplicate ffmpeg_mux invocations when concurrent fetchDownloads() calls run for the same pending mux', async () => {
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'vid-concurrent',
        status: 'complete',
        totalLength: '4000',
        filePath: '/downloads/concurrent.video.mp4',
      }),
      makeTask({
        gid: 'aud-concurrent',
        status: 'complete',
        totalLength: '1000',
        filePath: '/downloads/concurrent.audio.m4a',
      }),
    ]);

    await seedMeta({
      'vid-concurrent': {
        status: 'complete',
        totalLength: '4000',
        completedLength: '4000',
        path: '/downloads/concurrent.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'aud-concurrent',
        muxFinalFilename: 'concurrent.mp4',
        addedAt: Date.now(),
      },
      'aud-concurrent': {
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        path: '/downloads/concurrent.audio.m4a',
        dir: '/downloads',
        companionVideoGid: 'vid-concurrent',
        isCompanionAudio: true,
        muxFinalFilename: 'concurrent.mp4',
        addedAt: Date.now(),
      },
    });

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

    const useTestStore = createDownloadTestStore();
    await Promise.all([
      useTestStore.getState().fetchDownloads(),
      useTestStore.getState().fetchDownloads(),
    ]);
    await new Promise((r) => setTimeout(r, 10));

    expect(muxInvokeCount).toBe(1);
    expect(useTestStore.getState().pendingMuxes[0]?.status).toBe('muxing');
    expect(
      useTestStore.getState().active.some((a) => a.gid === 'vid-concurrent' && a.status === 'muxing')
    ).toBe(true);
    expect(useTestStore.getState().completed.some((c) => c.gid === 'vid-concurrent')).toBe(false);

    resolveMux(0);
    await new Promise((r) => setTimeout(r, 20));

    expect(useTestStore.getState().pendingMuxes).toHaveLength(0);
    expect(
      useTestStore.getState().completed.find((c) => c.gid === 'vid-concurrent')?.files[0].path
    ).toBe('/downloads/concurrent.mp4');
  });

  it('cleans up listener and pendingMuxes when ffmpeg_mux IPC rejects', async () => {
    vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([
      makeTask({
        gid: 'vid-ipc-reject',
        status: 'complete',
        totalLength: '4000',
        filePath: '/downloads/ipc-reject.video.mp4',
      }),
      makeTask({
        gid: 'aud-ipc-reject',
        status: 'complete',
        totalLength: '1000',
        filePath: '/downloads/ipc-reject.audio.m4a',
      }),
    ]);

    await seedMeta({
      'vid-ipc-reject': {
        status: 'complete',
        totalLength: '4000',
        completedLength: '4000',
        path: '/downloads/ipc-reject.video.mp4',
        dir: '/downloads',
        companionAudioGid: 'aud-ipc-reject',
        muxFinalFilename: 'ipc-reject.mp4',
        addedAt: Date.now(),
      },
      'aud-ipc-reject': {
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        path: '/downloads/ipc-reject.audio.m4a',
        dir: '/downloads',
        companionVideoGid: 'vid-ipc-reject',
        isCompanionAudio: true,
        muxFinalFilename: 'ipc-reject.mp4',
        addedAt: Date.now(),
      },
    });

    const unlistenSpy = vi.fn();
    vi.mocked(listen).mockResolvedValue(unlistenSpy);
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'ffmpeg_mux') throw new Error('ffmpeg sidecar unavailable');
      return undefined;
    });

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().fetchDownloads();
    await new Promise((r) => setTimeout(r, 20));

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
