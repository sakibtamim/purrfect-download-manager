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
    { getState: () => ({}) }
  ),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

vi.mock('@/components/add-download-modal', () => ({
  AddDownloadModal: () => null,
}));

import {
  formatMediaGrabErrorMessage,
  handleBrowserGrabMediaPayload,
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

  it('formats concise messages for unsupported URL and missing direct stream errors', () => {
    expect(formatMediaGrabErrorMessage(new Error('Unsupported URL: https://x.com/home'))).toContain(
      'unsupported URL'
    );
    expect(
      formatMediaGrabErrorMessage(new Error('Could not find a direct stream URL in the yt-dlp response.'))
    ).toContain('downloadable video stream');
    expect(formatMediaGrabErrorMessage('boom')).toBe(
      "Could not extract video from this page. Open the video's post page and try again."
    );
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
});
