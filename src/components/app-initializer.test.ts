import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StagedDownload } from '@/store/types';

interface NotificationRecord {
  title: string;
  body: string;
}

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  extractVideoInfo: vi.fn(),
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => 'granted'),
  sendNotification: vi.fn(),
  setEngineStatus: vi.fn(),
  fetchDownloads: vi.fn(async () => {}),
  pauseAllDownloads: vi.fn(async () => {}),
  resumeAllDownloads: vi.fn(async () => {}),
  setState: vi.fn(),
}));

vi.mock('@/lib/platform', () => ({
  isTauri: mocks.isTauri,
}));

vi.mock('@/lib/ytdlpClient', () => ({
  ytdlpClient: {
    extractVideoInfo: mocks.extractVideoInfo,
  },
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: mocks.isPermissionGranted,
  requestPermission: mocks.requestPermission,
  sendNotification: mocks.sendNotification,
}));

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    {
      getState: () => ({
        setEngineStatus: mocks.setEngineStatus,
        fetchDownloads: mocks.fetchDownloads,
        pauseAllDownloads: mocks.pauseAllDownloads,
        resumeAllDownloads: mocks.resumeAllDownloads,
      }),
      setState: mocks.setState,
    }
  ),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

vi.mock('@/components/add-download-modal', () => ({
  AddDownloadModal: () => null,
}));

import {
  attachAria2LifecycleListeners,
  computeTrayUnloadBusy,
  formatMediaGrabErrorMessage,
  getAppPollIntervalMs,
  handleBrowserGrabMediaPayload,
  shouldSendTaskbarProgress,
  shouldSendTrayTooltip,
} from './app-initializer';

describe('app-initializer handleBrowserGrabMediaPayload', () => {
  let staged: StagedDownload[];
  let notifications: NotificationRecord[];
  let extractedUrls: string[];
  let warnings: unknown[][];
  let permissionRequests: number;
  const stageDownload = (download: StagedDownload) => {
    staged.push(download);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    staged = [];
    notifications = [];
    extractedUrls = [];
    warnings = [];
    permissionRequests = 0;
    mocks.isTauri.mockReturnValue(true);
    mocks.isPermissionGranted.mockResolvedValue(true);
    mocks.requestPermission.mockImplementation(async () => {
      permissionRequests += 1;
      return 'granted';
    });
    mocks.sendNotification.mockImplementation((payload: NotificationRecord) => {
      notifications.push(payload);
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
  });

  it('refuses to stage https://x.com/home and notifies user when yt-dlp extraction fails', async () => {
    mocks.extractVideoInfo.mockImplementationOnce(async (target: string) => {
      extractedUrls.push(target);
      throw new Error('ERROR: Unsupported URL: https://x.com/home');
    });

    await handleBrowserGrabMediaPayload(
      {
        url: 'https://x.com/home',
        pageUrl: 'https://x.com/home',
        referrer: 'https://x.com/home',
      },
      stageDownload
    );

    expect(extractedUrls).toEqual(['https://x.com/home']);
    expect(staged).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(notifications).toEqual([
      {
        title: 'Video Extraction Failed',
        body: "Could not extract video from this page (unsupported URL). Open the video's post page and try again.",
      },
    ]);
  });

  it('refuses to stage media pageUrl when direct url is absent and extraction fails', async () => {
    mocks.extractVideoInfo.mockImplementationOnce(async (target: string) => {
      extractedUrls.push(target);
      throw new Error('yt-dlp exited with code 1');
    });

    await handleBrowserGrabMediaPayload(
      {
        pageUrl: 'https://www.facebook.com/',
        referrer: 'https://www.facebook.com/',
      },
      stageDownload
    );

    expect(extractedUrls).toEqual(['https://www.facebook.com/']);
    expect(staged).toEqual([]);
    expect(notifications).toEqual([
      {
        title: 'Video Extraction Failed',
        body: "Could not extract video from this page. Open the video's post page and try again.",
      },
    ]);
  });

  it('refuses to fall back when direct url is a different media page URL', async () => {
    mocks.extractVideoInfo.mockImplementationOnce(async (target: string) => {
      extractedUrls.push(target);
      throw new Error('extraction failed');
    });

    await handleBrowserGrabMediaPayload(
      {
        url: 'https://www.youtube.com/watch?v=abc123',
        pageUrl: 'https://www.youtube.com/',
      },
      stageDownload
    );

    expect(extractedUrls).toEqual(['https://www.youtube.com/watch?v=abc123']);
    expect(staged).toEqual([]);
    expect(notifications).toHaveLength(1);
  });

  it('falls back to staging a distinct non-media direct stream URL when yt-dlp fails', async () => {
    const directStreamUrl = 'https://video.twimg.com/ext_tw_video/123/pu/vid/1280x720/clip.mp4';
    const postUrl = 'https://x.com/user/status/123';
    mocks.extractVideoInfo.mockImplementationOnce(async (target: string) => {
      extractedUrls.push(target);
      throw new Error('yt-dlp failed');
    });

    await handleBrowserGrabMediaPayload(
      {
        url: directStreamUrl,
        pageUrl: postUrl,
        referrer: postUrl,
        filename: 'clip.mp4',
      },
      stageDownload
    );

    expect(extractedUrls).toEqual([postUrl]);
    expect(staged).toEqual([
      {
        url: directStreamUrl,
        sourceUrl: postUrl,
        headers: [`Referer: ${postUrl}`],
        filename: 'clip.mp4',
      },
    ]);
    expect(notifications).toEqual([]);
  });

  it('stages extracted video metadata when yt-dlp succeeds', async () => {
    const postUrl = 'https://x.com/user/status/456';
    const formatUrl = 'https://video.twimg.com/ext_tw_video/456/pu/vid/1280x720/ok.mp4';
    mocks.extractVideoInfo.mockImplementationOnce(async (target: string) => {
      extractedUrls.push(target);
      return {
        title: 'My Video',
        thumbnail: '',
        url: formatUrl,
        fileSize: 4096,
        duration: 12,
        ext: 'mp4',
        formats: [
          {
            format_id: 'hls-1',
            ext: 'mp4',
            resolution: '1280x720',
            fileSize: 4096,
            url: formatUrl,
          },
        ],
      };
    });

    await handleBrowserGrabMediaPayload(
      {
        url: postUrl,
        pageUrl: postUrl,
        cookies: 'auth_token=abc; ct0=def',
        userAgent: 'Mozilla/5.0 TestAgent',
        referrer: postUrl,
      },
      stageDownload
    );

    expect(extractedUrls).toEqual([postUrl]);
    expect(mocks.extractVideoInfo).toHaveBeenCalledWith(postUrl, {
      headers: [
        'Cookie: auth_token=abc; ct0=def',
        `Referer: ${postUrl}`,
        'User-Agent: Mozilla/5.0 TestAgent',
      ],
    });
    expect(staged).toEqual([
      {
        url: formatUrl,
        sourceUrl: postUrl,
        headers: [
          'Cookie: auth_token=abc; ct0=def',
          `Referer: ${postUrl}`,
          'User-Agent: Mozilla/5.0 TestAgent',
        ],
        filename: 'My Video.mp4',
        fileSize: 4096,
        mediaFormats: [
          {
            format_id: 'hls-1',
            ext: 'mp4',
            resolution: '1280x720',
            fileSize: 4096,
            url: formatUrl,
          },
        ],
      },
    ]);
    expect(notifications).toEqual([]);
  });

  it('stages non-media direct URLs without invoking yt-dlp', async () => {
    const fileUrl = 'https://cdn.example.com/assets/sample.mp4';

    await handleBrowserGrabMediaPayload(
      {
        url: fileUrl,
        pageUrl: 'https://example.com/gallery',
        filename: 'sample.mp4',
      },
      stageDownload
    );

    expect(extractedUrls).toEqual([]);
    expect(staged).toEqual([
      {
        url: fileUrl,
        sourceUrl: 'https://example.com/gallery',
        headers: ['Referer: https://example.com/gallery'],
        filename: 'sample.mp4',
      },
    ]);
  });

  it('extracts via yt-dlp with headers on unlisted supported websites', async () => {
    const urls = [
      'https://bsky.app/profile/user/post/123',
      'https://rumble.com/v12345-demo.html',
    ];
    for (const postUrl of urls) {
      const formatUrl = 'https://video.cdn.example/out.mp4';
      mocks.extractVideoInfo.mockResolvedValueOnce({
        title: 'Universal Clip',
        thumbnail: '',
        url: formatUrl,
        fileSize: 2048,
        duration: 8,
        ext: 'mp4',
        formats: [{ format_id: 'best', ext: 'mp4', resolution: '720p', fileSize: 2048, url: formatUrl }],
      });

      await handleBrowserGrabMediaPayload(
        {
          url: postUrl,
          pageUrl: postUrl,
          cookies: 'sid=xyz',
          userAgent: 'Mozilla/5.0 TestAgent',
          referrer: postUrl,
        },
        stageDownload
      );

      expect(mocks.extractVideoInfo).toHaveBeenCalledWith(postUrl, {
        headers: [
          'Cookie: sid=xyz',
          `Referer: ${postUrl}`,
          'User-Agent: Mozilla/5.0 TestAgent',
        ],
      });
    }

    expect(staged).toHaveLength(2);
    expect(staged[0].sourceUrl).toBe(urls[0]);
    expect(staged[1].sourceUrl).toBe(urls[1]);
    expect(notifications).toEqual([]);
  });

  it('bypasses yt-dlp for direct mp4 files on non-media hosts', async () => {
    const fileUrl = 'https://index2.circleftp.net/FILE/movie.mp4';

    await handleBrowserGrabMediaPayload(
      {
        url: fileUrl,
        pageUrl: 'https://index2.circleftp.net/FILE/',
        filename: 'movie.mp4',
      },
      stageDownload
    );

    expect(mocks.extractVideoInfo).not.toHaveBeenCalled();
    expect(staged).toEqual([
      {
        url: fileUrl,
        sourceUrl: 'https://index2.circleftp.net/FILE/',
        headers: ['Referer: https://index2.circleftp.net/FILE/'],
        filename: 'movie.mp4',
      },
    ]);
  });

  it('refuses to stage unknown non-direct webpage URLs when yt-dlp fails', async () => {
    const articleUrl = 'https://example.com/article';
    mocks.extractVideoInfo.mockRejectedValueOnce(new Error(`Unsupported URL: ${articleUrl}`));

    await handleBrowserGrabMediaPayload(
      {
        url: articleUrl,
        pageUrl: articleUrl,
        referrer: articleUrl,
      },
      stageDownload
    );

    expect(mocks.extractVideoInfo).toHaveBeenCalledWith(articleUrl, {
      headers: [`Referer: ${articleUrl}`],
    });
    expect(staged).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(notifications).toEqual([
      {
        title: 'Video Extraction Failed',
        body: "Could not extract video from this page (unsupported URL). Open the video's post page and try again.",
      },
    ]);
  });

  it('formats concise messages for unsupported URL, timeout, and missing direct stream errors', () => {
    expect(formatMediaGrabErrorMessage(new Error('Unsupported URL: https://x.com/home'))).toContain(
      'unsupported URL'
    );
    expect(
      formatMediaGrabErrorMessage(new Error('pdm-yt-dlp timed out after 60s'))
    ).toContain('timed out');
    expect(
      formatMediaGrabErrorMessage(new Error('Could not find a direct stream URL in the yt-dlp response.'))
    ).toContain('downloadable video stream');
    expect(formatMediaGrabErrorMessage('boom')).toBe(
      "Could not extract video from this page. Open the video's post page and try again."
    );
  });

  it('deduplicates concurrent extractions for the same URL and reports extraction state transitions', async () => {
    const watchUrl = 'https://www.youtube.com/watch?v=yFTvbcNhEgc&list=RDyFTvbcNhEgc&start_radio=1';
    let resolveExtract!: (value: {
      title: string;
      thumbnail: string;
      url: string;
      fileSize: number;
      duration: number;
      ext: string;
      formats: Array<{ format_id: string; ext: string; resolution: string; fileSize: number; url: string }>;
    }) => void;
    mocks.extractVideoInfo.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExtract = resolve;
        })
    );

    const inFlightUrls = new Set<string>();
    const states: boolean[] = [];
    const options = {
      inFlightUrls,
      onExtractionStateChange: (extracting: boolean) => {
        states.push(extracting);
      },
    };

    const first = handleBrowserGrabMediaPayload({ url: watchUrl, pageUrl: watchUrl }, stageDownload, options);
    const second = handleBrowserGrabMediaPayload({ url: watchUrl, pageUrl: watchUrl }, stageDownload, options);

    expect(mocks.extractVideoInfo).toHaveBeenCalledTimes(1);
    expect(inFlightUrls.has(watchUrl)).toBe(true);
    expect(states).toEqual([true]);

    resolveExtract({
      title: 'Big Jet Plane',
      thumbnail: '',
      url: 'https://rr1.googlevideo.com/videoplayback',
      fileSize: 8192,
      duration: 210,
      ext: 'mp4',
      formats: [
        {
          format_id: '137',
          ext: 'mp4',
          resolution: '1080p',
          fileSize: 8192,
          url: 'https://rr1.googlevideo.com/videoplayback',
        },
      ],
    });

    await Promise.all([first, second]);
    expect(inFlightUrls.size).toBe(0);
    expect(states).toEqual([true, false]);
    expect(staged).toHaveLength(1);
    expect(staged[0].filename).toBe('Big Jet Plane.mp4');
  });

  it('prefers top format URL over fallback info URL and falls back when formats are empty', async () => {
    const watchUrl = 'https://www.youtube.com/watch?v=preferTop1';
    mocks.extractVideoInfo.mockResolvedValueOnce({
      title: 'Top Format Test',
      thumbnail: '',
      url: 'https://cdn.example.com/fallback-720p.mp4',
      fileSize: 4096,
      duration: 60,
      ext: 'mp4',
      formats: [
        {
          format_id: '137',
          ext: 'mp4',
          resolution: '1080p',
          fileSize: 8192,
          url: 'https://cdn.example.com/top-1080p.mp4',
        },
      ],
    });

    await handleBrowserGrabMediaPayload({ url: watchUrl, pageUrl: watchUrl }, stageDownload);
    expect(staged[0].url).toBe('https://cdn.example.com/top-1080p.mp4');

    const fallbackWatchUrl = 'https://www.youtube.com/watch?v=fallbackOnly';
    mocks.extractVideoInfo.mockResolvedValueOnce({
      title: 'Fallback URL Test',
      thumbnail: '',
      url: 'https://cdn.example.com/direct-info.mp4',
      fileSize: 2048,
      duration: 30,
      ext: 'mp4',
      formats: [],
    });

    await handleBrowserGrabMediaPayload(
      { url: fallbackWatchUrl, pageUrl: fallbackWatchUrl },
      stageDownload
    );
    expect(staged[1].url).toBe('https://cdn.example.com/direct-info.mp4');
  });

  it('requests notification permission when not yet granted and swallows notification errors', async () => {
    mocks.extractVideoInfo.mockRejectedValueOnce(new Error('Unsupported URL'));
    mocks.isPermissionGranted.mockResolvedValueOnce(false);

    await handleBrowserGrabMediaPayload({ url: 'https://x.com/home' }, stageDownload);
    expect(permissionRequests).toBe(1);
    expect(notifications).toHaveLength(1);

    mocks.extractVideoInfo.mockRejectedValueOnce(new Error('Unsupported URL'));
    mocks.isPermissionGranted.mockRejectedValueOnce(new Error('plugin unavailable'));
    await handleBrowserGrabMediaPayload({ url: 'https://x.com/home' }, stageDownload);
    expect(staged).toEqual([]);
    expect(notifications).toHaveLength(1);
  });

  it('blocks loopback, link-local, and RFC1918 URLs in browser-grab-media', async () => {
    for (const url of [
      'http://127.0.0.1:8080/video.mp4',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.10/secret.mp4',
      'http://localhost:3000/page',
    ]) {
      await handleBrowserGrabMediaPayload({ url, pageUrl: url }, stageDownload);
    }

    expect(mocks.extractVideoInfo).not.toHaveBeenCalled();
    expect(staged).toEqual([]);
  });

  it('strips Cookie header on cross-origin fallback and omits Cookie for cross-origin direct URLs', async () => {
    const directStreamUrl = 'https://video.twimg.com/ext_tw_video/999/clip.mp4';
    const postUrl = 'https://x.com/user/status/999';
    mocks.extractVideoInfo.mockRejectedValueOnce(new Error('yt-dlp failed'));

    await handleBrowserGrabMediaPayload(
      {
        url: directStreamUrl,
        pageUrl: postUrl,
        referrer: postUrl,
        cookies: 'auth_token=secret',
        userAgent: 'UA/1.0',
      },
      stageDownload
    );

    expect(mocks.extractVideoInfo).toHaveBeenCalledWith(postUrl, {
      headers: ['Cookie: auth_token=secret', `Referer: ${postUrl}`, 'User-Agent: UA/1.0'],
    });
    expect(staged[0].headers).toEqual([`Referer: ${postUrl}`, 'User-Agent: UA/1.0']);

    await handleBrowserGrabMediaPayload(
      {
        url: 'https://cdn.example.com/assets/file.mp4',
        pageUrl: 'https://example.com/page',
        cookies: 'session=topsecret',
      },
      stageDownload
    );
    expect(staged[1].headers).toEqual(['Referer: https://example.com/page']);
  });

  it('sanitizes extracted title and validates format extension with mp4 fallback', async () => {
    const postUrl = 'https://x.com/user/status/777';
    const longBadTitle = `../../bad\\title\x00\x1f${'a'.repeat(220)}... `;
    mocks.extractVideoInfo.mockResolvedValueOnce({
      title: longBadTitle,
      thumbnail: '',
      url: 'https://video.twimg.com/777.mp4',
      fileSize: 1024,
      duration: 5,
      ext: 'mp4;evil',
      formats: [
        {
          format_id: 'best',
          ext: '../bad',
          resolution: '720p',
          fileSize: 1024,
          url: 'https://video.twimg.com/777.mp4',
        },
      ],
    });

    await handleBrowserGrabMediaPayload({ url: postUrl, pageUrl: postUrl }, stageDownload);

    const filename = staged[0].filename!;
    expect(filename).not.toMatch(/[\\/\x00-\x1f]/);
    expect(filename.endsWith('.mp4')).toBe(true);
    expect(filename.slice(0, -4).length).toBeLessThanOrEqual(200);
    expect(filename.slice(0, -4)).not.toMatch(/[.\s]$/);
  });
});

describe('app-initializer attachAria2LifecycleListeners', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('handles aria2-crashed, aria2-restarted, and tray action rejections', async () => {
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    const unlistens: Array<() => void> = [];
    const listen: <T>(
      event: string,
      handler: (e: { payload: T }) => void
    ) => Promise<() => void> = async (event, handler) => {
      handlers.set(event, handler as (event: { payload: unknown }) => void);
      return () => {};
    };

    attachAria2LifecycleListeners(listen, (f) => unlistens.push(f));
    await Promise.resolve();

    expect(handlers.has('aria2-crashed')).toBe(true);
    expect(handlers.has('aria2-restarted')).toBe(true);
    expect(handlers.has('aria2-error')).toBe(true);

    handlers.get('aria2-crashed')?.({ payload: 'aria2 exited unexpectedly' });
    expect(mocks.setEngineStatus).toHaveBeenCalledWith('error', 'aria2 exited unexpectedly');

    handlers.get('aria2-crashed')?.({ payload: '' });
    expect(mocks.setEngineStatus).toHaveBeenCalledWith(
      'error',
      'Download engine crashed and could not be restarted.'
    );

    handlers.get('aria2-restarted')?.({ payload: 6800 });
    expect(mocks.setEngineStatus).toHaveBeenCalledWith('connected', null);
    expect(mocks.fetchDownloads).toHaveBeenCalledTimes(1);

    mocks.pauseAllDownloads.mockRejectedValueOnce(new Error('rpc down'));
    mocks.resumeAllDownloads.mockRejectedValueOnce(new Error('rpc down'));
    handlers.get('tray-pause-all')?.({ payload: undefined });
    handlers.get('tray-resume-all')?.({ payload: undefined });
    await Promise.resolve();
    await Promise.resolve();
    expect(console.warn).toHaveBeenCalled();
  });

  it('slows polling when hidden and suppresses unchanged taskbar/tray IPC payloads', () => {
    expect(getAppPollIntervalMs(true, false)).toBe(1000);
    expect(getAppPollIntervalMs(true, true)).toBe(5000);
    expect(getAppPollIntervalMs(false, false)).toBe(3000);
    expect(getAppPollIntervalMs(false, true)).toBe(15000);

    expect(shouldSendTaskbarProgress(null, { progress: null, status: 'none' })).toBe(true);
    expect(
      shouldSendTaskbarProgress(
        { progress: null, status: 'none' },
        { progress: null, status: 'none' }
      )
    ).toBe(false);
    expect(
      shouldSendTaskbarProgress(
        { progress: 42, status: 'normal' },
        { progress: 42, status: 'normal' }
      )
    ).toBe(false);
    expect(
      shouldSendTaskbarProgress(
        { progress: 42, status: 'normal' },
        { progress: 43, status: 'normal' }
      )
    ).toBe(true);

    expect(shouldSendTrayTooltip(null, 'Purrfect Download Manager — Ready')).toBe(true);
    expect(
      shouldSendTrayTooltip('Purrfect Download Manager — Ready', 'Purrfect Download Manager — Ready')
    ).toBe(false);
    expect(
      shouldSendTrayTooltip(
        'Purrfect Download Manager — Ready',
        'Purrfect Download Manager: 1 active (1.0 MB/s)'
      )
    ).toBe(true);
  });

  it('computes tray unload busy state strictly for frontend-driven workflows', () => {
    const idleBase = {
      active: [{ gid: '0123456789abcdef' }],
      pendingMuxes: [],
      pendingPostQueueAction: null,
      postQueueAction: 'none',
      stagedDownload: null,
      stagedBatch: null,
      stagedPlaylist: null,
      extractingMediaCount: 0,
      pendingUntrustedGrab: null,
    };

    // Pure aria2 downloads and errored mux banners do not block tray unload
    expect(computeTrayUnloadBusy(idleBase)).toBe(false);
    expect(
      computeTrayUnloadBusy({ ...idleBase, pendingMuxes: [{ status: 'error' }] })
    ).toBe(false);

    // Active frontend workflows block tray unload
    expect(
      computeTrayUnloadBusy({ ...idleBase, active: [{ gid: 'ytdlp:abc123' }] })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, pendingMuxes: [{ status: 'waiting' }] })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, pendingMuxes: [{ status: 'muxing' }] })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, pendingPostQueueAction: 'shutdown' })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, postQueueAction: 'notify' })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, stagedDownload: { url: 'https://example.com/a' } })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, stagedBatch: { urls: [] } })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, stagedPlaylist: { entries: [] } })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, extractingMediaCount: 1 })
    ).toBe(true);
    expect(
      computeTrayUnloadBusy({ ...idleBase, pendingUntrustedGrab: { targetUrl: 'https://x.test' } })
    ).toBe(true);
  });
});
