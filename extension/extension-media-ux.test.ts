import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const EXTENSION_DIR = import.meta.dirname;

function loadBgSniffer(chromeMock?: Record<string, unknown>) {
  const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    URL,
    Date,
    Math,
    Number,
    Map,
    Set,
    Array,
    Object,
    String,
    Boolean,
    RegExp,
    decodeURIComponent,
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
    ...(chromeMock ? { chrome: chromeMock } : {}),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
  return (sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>);
}

function loadContentGrabber(options: {
  href?: string;
  contentType?: string;
  title?: string;
  ogTitle?: string | null;
} = {}) {
  const href = options.href ?? 'https://www.facebook.com/reel/1766044791771211';
  const parsed = new URL(href);
  const checksumsCode = fs.readFileSync(path.join(EXTENSION_DIR, 'content-checksums.js'), 'utf8');
  const grabberCode = fs.readFileSync(path.join(EXTENSION_DIR, 'content-grabber.js'), 'utf8');

  const doc: Record<string, unknown> = {
    contentType: options.contentType ?? 'text/html',
    title: options.title ?? '',
    querySelector: (selector: string) => {
      if (selector === 'meta[property="og:title"]' && options.ogTitle) {
        return { getAttribute: (attr: string) => (attr === 'content' ? options.ogTitle : null) };
      }
      return null;
    },
  };

  const sandbox: Record<string, unknown> = {
    URL,
    Math,
    Number,
    Map,
    Set,
    Array,
    Object,
    String,
    Boolean,
    RegExp,
    decodeURIComponent,
    Promise,
    window: {
      location: {
        href: parsed.href,
        hostname: parsed.hostname,
      },
      innerWidth: 1280,
      innerHeight: 720,
    },
    document: doc,
    chrome: { runtime: {} },
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(checksumsCode, sandbox, { filename: 'content-checksums.js' });
  vm.runInNewContext(grabberCode, sandbox, { filename: 'content-grabber.js' });
  return sandbox.__pdmContent as Record<string, (...args: unknown[]) => unknown>;
}

describe('extension yt-dlp site detection & payload builder', () => {
  it('matches supported streaming/social hosts and rejects lookalikes', () => {
    const content = loadContentGrabber();
    const isHost = content.isYtDlpSiteHost as (h: string) => boolean;

    expect(isHost('facebook.com')).toBe(true);
    expect(isHost('www.facebook.com')).toBe(true);
    expect(isHost('m.facebook.com')).toBe(true);
    expect(isHost('fb.watch')).toBe(true);
    expect(isHost('youtube.com')).toBe(true);
    expect(isHost('www.youtube.com')).toBe(true);
    expect(isHost('youtu.be')).toBe(true);
    expect(isHost('instagram.com')).toBe(true);
    expect(isHost('www.tiktok.com')).toBe(true);
    expect(isHost('x.com')).toBe(true);
    expect(isHost('twitter.com')).toBe(true);
    expect(isHost('www.reddit.com')).toBe(true);
    expect(isHost('v.redd.it')).toBe(true);
    expect(isHost('vimeo.com')).toBe(true);
    expect(isHost('www.dailymotion.com')).toBe(true);
    expect(isHost('www.twitch.tv')).toBe(true);

    expect(isHost('notfacebook.com')).toBe(false);
    expect(isHost('facebook.com.evil.com')).toBe(false);
    expect(isHost('index2.circleftp.net')).toBe(false);
    expect(isHost('example.com')).toBe(false);
  });

  it('classifies yt-dlp page URLs accurately and excludes direct media files', () => {
    const content = loadContentGrabber();
    const isPage = content.isYtDlpPageUrl as (u: string) => boolean;

    expect(isPage('https://www.facebook.com/reel/1766044791771211')).toBe(true);
    expect(isPage('https://www.facebook.com/watch/?v=123456')).toBe(true);
    expect(isPage('https://www.facebook.com/user/videos/12345')).toBe(true);
    expect(isPage('https://fb.watch/abc123/')).toBe(true);
    expect(isPage('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
    expect(isPage('https://www.youtube.com/shorts/abcdef12345')).toBe(true);
    expect(isPage('https://www.youtube.com/live/abcdef')).toBe(true);
    expect(isPage('https://www.youtube.com/embed/abcdef')).toBe(true);
    expect(isPage('https://youtu.be/dQw4w9WgXcQ')).toBe(true);
    expect(isPage('https://www.instagram.com/reel/Cxyz123/')).toBe(true);
    expect(isPage('https://www.tiktok.com/@user/video/7123456789')).toBe(true);
    expect(isPage('https://x.com/user/status/1234567890')).toBe(true);
    expect(isPage('https://twitter.com/i/status/1234567890')).toBe(true);
    expect(isPage('https://x.com/i/web/status/1234567890')).toBe(true);
    expect(isPage('https://x.com/i/broadcasts/1abc')).toBe(true);
    expect(isPage('https://x.com/i/spaces/1abc')).toBe(true);
    expect(isPage('https://www.reddit.com/r/videos/comments/abc123/title/')).toBe(true);
    expect(isPage('https://vimeo.com/123456')).toBe(true);
    expect(isPage('https://www.dailymotion.com/video/x8abc')).toBe(true);
    expect(isPage('https://www.twitch.tv/videos/123456')).toBe(true);
    expect(isPage('https://clips.twitch.tv/CoolClip123')).toBe(true);

    expect(isPage('https://x.com/home')).toBe(false);
    expect(isPage('https://x.com/explore')).toBe(false);
    expect(isPage('https://x.com/notifications')).toBe(false);
    expect(isPage('https://x.com/messages')).toBe(false);
    expect(isPage('https://x.com/someuser')).toBe(false);
    expect(isPage('https://www.facebook.com/')).toBe(false);
    expect(isPage('https://www.facebook.com/home.php')).toBe(false);
    expect(isPage('https://www.facebook.com/feed')).toBe(false);
    expect(isPage('https://www.facebook.com/marketplace')).toBe(false);
    expect(isPage('https://www.facebook.com/groups/123456')).toBe(false);
    expect(isPage('https://www.facebook.com/watch/')).toBe(false);
    expect(isPage('https://www.instagram.com/')).toBe(false);
    expect(isPage('https://www.instagram.com/explore/')).toBe(false);
    expect(isPage('https://www.tiktok.com/foryou')).toBe(false);
    expect(isPage('https://www.tiktok.com/following')).toBe(false);
    expect(isPage('https://www.reddit.com/')).toBe(false);
    expect(isPage('https://www.reddit.com/r/videos/')).toBe(false);
    expect(isPage('https://vimeo.com/')).toBe(false);
    expect(isPage('https://vimeo.com/watch')).toBe(false);
    expect(isPage('https://www.dailymotion.com/')).toBe(false);
    expect(isPage('https://www.twitch.tv/directory')).toBe(false);
    expect(isPage('https://www.twitch.tv/settings')).toBe(false);
    expect(isPage('https://www.twitch.tv/following')).toBe(false);
    expect(isPage('https://index2.circleftp.net/movies/Marsupilami.2026.1080p.mp4')).toBe(false);
    expect(isPage('https://new.circleftp.net/content/106725')).toBe(false);
    expect(isPage('https://example.com/video.mp4')).toBe(false);
    expect(isPage('https://notfacebook.com/reel/1766044791771211')).toBe(false);
    expect(isPage('https://facebook.com.evil.com/reel/1766044791771211')).toBe(false);
    expect(isPage('https://www.facebook.com/cdn/video.mp4')).toBe(false);
    expect(isPage('https://www.youtube.com/')).toBe(false);
  });

  it('sends pageUrl and cleaned og:title on yt-dlp pages even when video has a direct CDN src', () => {
    const content = loadContentGrabber({
      href: 'https://www.facebook.com/reel/1766044791771211',
      title: '(2) Facebook',
      ogTitle: 'Funny Cat Jump | Facebook',
    });
    const buildPayload = content.buildMediaGrabPayload as (el: unknown) => Record<string, string>;
    const payload = buildPayload({
      currentSrc: 'https://video.xx.fbcdn.net/v/t42/AQPn7KuuXNmPhhtNwUwyqY_123456.mp4',
    });

    expect(payload.url).toBe('https://www.facebook.com/reel/1766044791771211');
    expect(payload.pageUrl).toBe('https://www.facebook.com/reel/1766044791771211');
    expect(payload.title).toBe('Funny Cat Jump');
    expect(payload.filename).toBe('');
  });

  it('disables yt-dlp mode for direct media documents', () => {
    const content = loadContentGrabber({
      href: 'https://www.facebook.com/reel/1766044791771211',
      contentType: 'video/mp4',
      title: 'direct.mp4',
    });
    expect(content.isYtDlpModeActive()).toBe(false);
  });

  it('extracts tweet permalink from enclosing article on x.com/home and ignores nested quote cards', () => {
    const content = loadContentGrabber({
      href: 'https://x.com/home',
      title: 'Home / X',
    });
    const resolveTarget = content.resolveYtDlpTargetUrl as (el: unknown) => string | null;
    const buildPayload = content.buildMediaGrabPayload as (el: unknown) => Record<string, string> | null;

    const quoteCard = {
      matches: (sel: string) => sel.includes('quoteTweet'),
      parentElement: null as unknown,
    };
    const article = {
      querySelectorAll: (sel: string) => {
        if (sel !== 'a[href]') return [];
        return [
          {
            getAttribute: (a: string) => (a === 'href' ? '/other/status/9999999999' : null),
            parentElement: quoteCard,
          },
          {
            getAttribute: (a: string) => (a === 'href' ? '/user/status/1234567890' : null),
            parentElement: null as unknown,
          },
        ];
      },
    };
    quoteCard.parentElement = article;
    const mediaEl = {
      currentSrc: 'blob:https://x.com/abc-123',
      closest: (sel: string) => (sel.includes('article') ? article : null),
      parentElement: article,
    };

    expect(resolveTarget(mediaEl)).toBe('https://x.com/user/status/1234567890');
    const payload = buildPayload(mediaEl);
    expect(payload).not.toBeNull();
    expect(payload?.url).toBe('https://x.com/user/status/1234567890');
    expect(payload?.pageUrl).toBe('https://x.com/user/status/1234567890');
    expect(payload?.referrer).toBe('https://x.com/home');
  });

  it('returns null on x.com/home when no permalink and no direct http src exist', () => {
    const content = loadContentGrabber({
      href: 'https://x.com/home',
      title: 'Home / X',
    });
    const resolveTarget = content.resolveYtDlpTargetUrl as (el: unknown) => string | null;
    const buildPayload = content.buildMediaGrabPayload as (el: unknown) => Record<string, string> | null;

    const emptyArticle = {
      querySelectorAll: () => [
        {
          getAttribute: (a: string) => (a === 'href' ? '/someprofile' : null),
          parentElement: null,
        },
      ],
    };
    const mediaEl = {
      currentSrc: 'blob:https://x.com/no-permalink',
      closest: () => emptyArticle,
      parentElement: emptyArticle,
    };

    expect(resolveTarget(mediaEl)).toBeNull();
    expect(buildPayload(mediaEl)).toBeNull();
  });

  it('falls back to walking parentElements when no semantic card container matches', () => {
    const content = loadContentGrabber({
      href: 'https://x.com/home',
      title: 'Home / X',
    });
    const resolveTarget = content.resolveYtDlpTargetUrl as (el: unknown) => string | null;

    const wrapper = {
      parentElement: null,
      querySelectorAll: (sel: string) =>
        sel === 'a[href]'
          ? [{ getAttribute: (a: string) => (a === 'href' ? '/user/status/5555555555/analytics' : null), parentElement: null }]
          : [],
    };
    const mediaEl = {
      currentSrc: 'blob:https://x.com/no-article',
      closest: () => null,
      parentElement: wrapper,
    };

    expect(resolveTarget(mediaEl)).toBe('https://x.com/user/status/5555555555/analytics');
  });

  it('rejects cross-site YouTube links inside an X tweet and tightens Vimeo path matching', () => {
    const content = loadContentGrabber({ href: 'https://x.com/home', title: 'Home / X' });
    const resolveTarget = content.resolveYtDlpTargetUrl as (el: unknown) => string | null;
    const isPage = content.isYtDlpPageUrl as (u: string) => boolean;

    const tweetCard = {
      querySelectorAll: (sel: string) =>
        sel === 'a[href]'
          ? [
              { getAttribute: (a: string) => (a === 'href' ? 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' : null), parentElement: null },
              { getAttribute: (a: string) => (a === 'href' ? '/author/status/2222222222' : null), parentElement: null },
            ]
          : [],
    };
    const mediaEl = {
      currentSrc: 'blob:https://x.com/tweet-vid',
      closest: (sel: string) => (sel.includes('article') ? tweetCard : null),
      parentElement: tweetCard,
    };

    expect(resolveTarget(mediaEl)).toBe('https://x.com/author/status/2222222222');
    expect(isPage('https://vimeo.com/channels/staffpicks/123456')).toBe(true);
    expect(isPage('https://vimeo.com/channels/a/b/123456')).toBe(false);
    expect(isPage('https://vimeo.com/groups/a/b/videos/123456')).toBe(false);
  });
});

describe('extension bg-media-sniffer opaque names, dedupe, and audio badges', () => {
  let bg: Record<string, (...args: unknown[]) => unknown>;

  beforeEach(() => {
    bg = loadBgSniffer();
  });

  it('detects opaque CDN/UUID/hex stems without flagging readable names', () => {
    const isOpaque = bg.isOpaqueMediaFilename as (name: string) => boolean;
    const derive = bg.deriveTitleFilename as (t: string, f: string, u: string, m: boolean) => string;

    expect(isOpaque('AQPn7KuuXNmPhhtNwUwyqY_123456.mp4')).toBe(true);
    expect(isOpaque('AQOmZn-feuZfegCMeTdSnHy.mp4')).toBe(true);
    expect(isOpaque('550e8400-e29b-41d4-a716-446655440000.mp4')).toBe(true);
    expect(isOpaque('0123456789abcdef0123456789abcdef.mp4')).toBe(true);
    expect(isOpaque('a1b2c3d4e5f60718.mp4')).toBe(true);
    expect(isOpaque('k8Lm2NpQ9rStU4vWxY7z.mp4')).toBe(true);

    expect(isOpaque('Marsupilami.2026.1080p.WEBRip.mp4')).toBe(false);
    expect(isOpaque('My_Awesome_Vacation_Video_2026.mp4')).toBe(false);
    expect(isOpaque('my-awesome-vacation-video-2026.mp4')).toBe(false);

    expect(
      derive(
        'Cool Nature Clip',
        'AQPn7KuuXNmPhhtNwUwyqY_123456.mp4',
        'https://video.xx.fbcdn.net/v/AQPn7KuuXNmPhhtNwUwyqY_123456.mp4',
        false
      )
    ).toBe('Cool Nature Clip.mp4');
    expect(
      derive(
        'Page Title',
        'Marsupilami.2026.1080p.WEBRip.mp4',
        'https://index2.circleftp.net/movies/Marsupilami.2026.1080p.WEBRip.mp4',
        false
      )
    ).toBe('Marsupilami.2026.1080p.WEBRip.mp4');
  });

  it('labels audio/mp4 honestly as audio M4A instead of MP4', () => {
    const detect = bg.detectMediaKind as (p: string, ct: string) => {
      kind: string;
      label: string;
      isManifest: boolean;
      ext: string;
    } | null;

    const audioMp4 = detect('/v/t42/AQOmZn.mp4', 'audio/mp4');
    expect(audioMp4).toEqual({ kind: 'audio', label: 'M4A', isManifest: false, ext: '.m4a' });

    const audioMpeg = detect('/track/stream', 'audio/mpeg');
    expect(audioMpeg).toEqual({ kind: 'audio', label: 'MP3', isManifest: false, ext: '.mp3' });

    const videoMp4 = detect('/v/t42/AQPn7.mp4', 'video/mp4');
    expect(videoMp4).toEqual({ kind: 'video', label: 'MP4', isManifest: false, ext: '.mp4' });
  });

  it('deduplicates identical basePath + kind + size streams with different query strings without Content-Range', () => {
    const process = bg.processHeadersReceived as (details: unknown) => unknown;
    const getStreams = bg.getTabStreams as (tabId: number) => Array<Record<string, unknown>>;
    const clear = bg.clearTabStreams as (tabId: number) => void;

    const tabId = 42;
    clear(tabId);

    process({
      tabId,
      statusCode: 200,
      url: 'https://video.xx.fbcdn.net/v/t42/AQOmZn-feuZfegCMeTdSnHy.mp4?oh=tokenA&oe=111',
      responseHeaders: [
        { name: 'Content-Type', value: 'audio/mp4' },
        { name: 'Content-Length', value: '434176' },
      ],
    });
    process({
      tabId,
      statusCode: 200,
      url: 'https://video.xx.fbcdn.net/v/t42/AQOmZn-feuZfegCMeTdSnHy.mp4?oh=tokenB&oe=222',
      responseHeaders: [
        { name: 'Content-Type', value: 'audio/mp4' },
        { name: 'Content-Length', value: '434176' },
      ],
    });
    // Different size on same basePath stays distinct
    process({
      tabId,
      statusCode: 200,
      url: 'https://video.xx.fbcdn.net/v/t42/AQOmZn-feuZfegCMeTdSnHy.mp4?oh=tokenC&oe=333',
      responseHeaders: [
        { name: 'Content-Type', value: 'audio/mp4' },
        { name: 'Content-Length', value: '900000' },
      ],
    });

    const streams = getStreams(tabId);
    expect(streams).toHaveLength(2);
    expect(streams.every((s) => s.kind === 'audio' && s.label === 'M4A')).toBe(true);
    expect(streams.every((s) => s.genericName === true)).toBe(true);
    expect(streams.map((s) => s.size)).toEqual([900000, 434176]);
    clear(tabId);
  });

  it('collects cookies strictly for targetUrl without merging cross-origin pageUrl cookies', async () => {
    const mergeCookies = bg.mergeCookiesForUrls as (
      t: string,
      p: string,
      fn: (u: string) => Promise<string>
    ) => Promise<string>;
    const calls: string[] = [];
    const result = await mergeCookies(
      'https://cdn.other.example/video.mp4',
      'https://app.example/private',
      async (url) => {
        calls.push(url);
        return url.includes('app.example') ? 'session=secret' : 'cdn_tok=ok';
      }
    );
    expect(calls).toEqual(['https://cdn.other.example/video.mp4']);
    expect(result).toBe('cdn_tok=ok');
  });

  it('caps sniffed filenames to 255 chars and rejects statusCode 0', () => {
    const process = bg.processHeadersReceived as (details: unknown) => Record<string, unknown> | null;
    const clear = bg.clearTabStreams as (tabId: number) => void;
    const tabId = 99;
    clear(tabId);

    const rejected = process({
      tabId,
      statusCode: 0,
      url: 'https://cdn.example/video.mp4',
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    });
    expect(rejected).toBeNull();

    const longName = `${'a'.repeat(300)}.mp4`;
    const entry = process({
      tabId,
      statusCode: 200,
      url: 'https://cdn.example/stream.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Disposition', value: `attachment; filename="${longName}"` },
      ],
    });
    expect(entry).not.toBeNull();
    expect((entry?.filename as string).length).toBe(255);
    clear(tabId);
  });

  it('seeds bucket URL via chrome.tabs.get on Chromium and clears stale streams on SPA navigation', () => {
    let onUpdatedListener: ((tabId: number, changeInfo: { url?: string; status?: string }) => void) | null = null;
    let tabGetUrl = 'https://spa.example/watch/a#part1';
    let lastError: { message: string } | undefined;

    const chromeMock = {
      runtime: {
        get lastError() {
          return lastError;
        },
      },
      webRequest: {
        onHeadersReceived: { addListener: () => {} },
      },
      tabs: {
        get: (_tabId: number, cb: (tab: { url?: string }) => void) => {
          cb({ url: tabGetUrl });
        },
        onUpdated: {
          addListener: (fn: (tabId: number, changeInfo: { url?: string; status?: string }) => void) => {
            onUpdatedListener = fn;
          },
        },
        onRemoved: { addListener: () => {} },
      },
    };

    const chromeBg = loadBgSniffer(chromeMock);
    const start = chromeBg.startMediaSniffer as () => void;
    const process = chromeBg.processHeadersReceived as (details: unknown) => unknown;
    const getStreams = chromeBg.getTabStreams as (tabId: number) => Array<Record<string, unknown>>;
    const clear = chromeBg.clearTabStreams as (tabId: number) => void;

    start();
    expect(onUpdatedListener).not.toBeNull();

    // Seed fails silently when lastError is set, then loading navigation clears stale streams.
    lastError = { message: 'No tab with id' };
    process({
      tabId: 7,
      frameId: 0,
      statusCode: 200,
      url: 'https://cdn.example/a.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '200000' },
      ],
    });
    expect(getStreams(7)).toHaveLength(1);
    onUpdatedListener!(7, { url: 'https://spa.example/watch/b', status: 'loading' });
    expect(getStreams(7)).toHaveLength(0);

    // Normal Chromium path: documentUrl omitted, chrome.tabs.get seeds bucket.url (hash stripped).
    lastError = undefined;
    tabGetUrl = 'https://spa.example/watch/a#intro';
    process({
      tabId: 8,
      frameId: 0,
      statusCode: 200,
      url: 'https://cdn.example/page-a.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '200000' },
      ],
    });
    expect(getStreams(8)).toHaveLength(1);

    // Hash-only update on same page preserves streams.
    onUpdatedListener!(8, { url: 'https://spa.example/watch/a#comments' });
    expect(getStreams(8)).toHaveLength(1);

    // First real SPA navigation clears page A's streams and updates bucket.url to page B.
    onUpdatedListener!(8, { url: 'https://spa.example/watch/b' });
    expect(getStreams(8)).toHaveLength(0);

    clear(7);
    clear(8);
  });

  it('persists and hydrates bounded tabBuckets across simulated worker restarts and degrades when session storage is absent', async () => {
    const store: Record<string, unknown> = {};
    const makeSessionChrome = () => ({
      runtime: {},
      storage: {
        session: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(store, items);
          },
        },
      },
    });

    const worker1 = loadBgSniffer(makeSessionChrome());
    const process1 = worker1.processHeadersReceived as (details: unknown) => unknown;
    const persist1 = worker1.persistTabBuckets as () => Promise<void>;
    const hydrate1 = worker1.hydrateTabBuckets as () => Promise<void>;

    await hydrate1();
    process1({
      tabId: 12,
      frameId: 0,
      statusCode: 200,
      documentUrl: 'https://video.example/watch',
      url: 'https://cdn.example/movie.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '500000' },
      ],
    });
    await persist1();

    // Simulate MV3 service worker suspension and restart with a fresh module instance.
    const worker2 = loadBgSniffer(makeSessionChrome());
    const hydrate2 = worker2.hydrateTabBuckets as () => Promise<void>;
    const getStreams2 = worker2.getTabStreams as (tabId: number) => Array<Record<string, unknown>>;
    const clear2 = worker2.clearTabStreams as (tabId: number) => void;
    const process2 = worker2.processHeadersReceived as (details: unknown) => unknown;

    // Capture a live stream before hydration resolves — merge must keep both streams.
    process2({
      tabId: 12,
      frameId: 0,
      statusCode: 200,
      documentUrl: 'https://video.example/watch',
      url: 'https://cdn.example/audio.m4a',
      responseHeaders: [
        { name: 'Content-Type', value: 'audio/mp4' },
        { name: 'Content-Length', value: '120000' },
      ],
    });
    await hydrate2();

    const urls = getStreams2(12).map((s) => s.url);
    expect(urls).toContain('https://cdn.example/movie.mp4');
    expect(urls).toContain('https://cdn.example/audio.m4a');
    clear2(12);

    // Gracefully skips when chrome.storage.session is absent (e.g. Firefox or older environments).
    const noSessionWorker = loadBgSniffer({ runtime: {} });
    await expect((noSessionWorker.hydrateTabBuckets as () => Promise<void>)()).resolves.toBeUndefined();
    await expect((noSessionWorker.persistTabBuckets as () => Promise<void>)()).resolves.toBeUndefined();
  });
});

function loadBgHashCache(chromeMock?: Record<string, unknown>) {
  const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-hash-cache.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    URL,
    Date,
    Math,
    Number,
    Map,
    Set,
    Array,
    Object,
    String,
    Boolean,
    RegExp,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
    ...(chromeMock ? { chrome: chromeMock } : {}),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'bg-hash-cache.js' });
  return sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;
}

describe('MV3 session persistence for hash cache and iframe mute host', () => {
  it('persists and hydrates bounded sniffedHashes via chrome.storage.session and skips gracefully when absent', async () => {
    const store: Record<string, unknown> = {};
    const makeSessionChrome = () => ({
      runtime: {},
      storage: {
        session: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(store, items);
          },
        },
      },
    });

    const digest = 'a'.repeat(64);
    const worker1 = loadBgHashCache(makeSessionChrome());
    await (worker1.hydrateSniffedHashes as () => Promise<void>)();
    (worker1.storeHash as (url: string, checksum: unknown) => void)(
      'https://cdn.example/archive.tar.gz',
      { algorithm: 'sha256', digest, source: 'dom' }
    );
    await (worker1.persistSniffedHashes as () => Promise<void>)();

    const worker2 = loadBgHashCache(makeSessionChrome());
    await (worker2.hydrateSniffedHashes as () => Promise<void>)();
    const found = (worker2.lookupHash as (u: string) => Record<string, unknown> | null)(
      'https://cdn.example/archive.tar.gz'
    );
    expect(found).not.toBeNull();
    expect(found?.algorithm).toBe('sha256');
    expect(found?.digest).toBe(digest);

    // Gracefully skips when chrome.storage.session is absent.
    const noSessionWorker = loadBgHashCache({ runtime: {} });
    await expect((noSessionWorker.hydrateSniffedHashes as () => Promise<void>)()).resolves.toBeUndefined();
    await expect((noSessionWorker.persistSniffedHashes as () => Promise<void>)()).resolves.toBeUndefined();
  });

  it('MUTE_HOST from a cross-origin iframe mutes the iframe host instead of the parent site', async () => {
    const localStore: Record<string, unknown> = { pdm_enabled: true, pdm_muted_hosts: [] };
    let messageListener:
      | ((message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;

    const chromeMock = {
      runtime: {
        id: 'pdm-test-ext',
        onMessage: {
          addListener: (
            fn: (message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean
          ) => {
            messageListener = fn;
          },
        },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        sendNativeMessage: () => {},
      },
      storage: {
        local: {
          get: async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) out[k] = localStore[k];
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
        },
        onChanged: { addListener: () => {} },
      },
      tabs: {
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        query: async () => [],
      },
      contextMenus: {
        create: () => {},
        removeAll: (cb?: () => void) => cb?.(),
        onClicked: { addListener: () => {} },
      },
      downloads: {
        onDeterminingFilename: { addListener: () => {} },
      },
      notifications: { create: () => {} },
      webRequest: { onHeadersReceived: { addListener: () => {} } },
      scripting: { executeScript: async () => {} },
    };

    const sandbox: Record<string, unknown> = {
      URL,
      Date,
      Math,
      Number,
      Map,
      Set,
      Array,
      Object,
      String,
      Boolean,
      RegExp,
      Promise,
      decodeURIComponent,
      setTimeout: () => 0,
      clearTimeout: () => {},
      console,
      chrome: chromeMock,
      navigator: { userAgent: 'Mozilla/5.0 PDMTest' },
    };
    sandbox.globalThis = sandbox;

    for (const file of ['bg-hash-cache.js', 'bg-transport.js', 'bg-media-sniffer.js', 'background.js']) {
      const code = fs.readFileSync(path.join(EXTENSION_DIR, file), 'utf8');
      vm.runInNewContext(code, sandbox, { filename: file });
    }

    expect(messageListener).not.toBeNull();

    const sendMute = (sender: unknown, message: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        messageListener!(message, sender, (res) => resolve(res as Record<string, unknown>));
      });

    const iframeRes = await sendMute(
      {
        id: 'pdm-test-ext',
        url: 'https://player.embed.example/v',
        tab: { id: 1, url: 'https://parent.site/page' },
      },
      { type: 'MUTE_HOST', host: 'player.embed.example', muted: true }
    );
    expect(iframeRes.ok).toBe(true);
    expect(iframeRes.host).toBe('player.embed.example');
    expect(iframeRes.mutedHosts).toEqual(['player.embed.example']);
    expect(iframeRes.mutedHosts).not.toContain('parent.site');

    // Non-http(s) iframe sender (about:blank) falls back cleanly to sender.tab.url.
    const blankIframeRes = await sendMute(
      {
        id: 'pdm-test-ext',
        url: 'about:blank',
        tab: { id: 2, url: 'https://Parent.Site./page' },
      },
      { type: 'MUTE_HOST', muted: true }
    );
    expect(blankIframeRes.ok).toBe(true);
    expect(blankIframeRes.host).toBe('parent.site');
  });

  it('cold-start GET_TAB_MEDIA_STREAMS awaits hydrateTabBuckets before replying', async () => {
    let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown) | null = null;
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | null = null;
    const sessionGetPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSessionGet = resolve;
    });

    const chromeMock = {
      runtime: {
        id: 'pdm-test-ext',
        onMessage: { addListener: (fn: typeof messageListener) => { messageListener = fn; } },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        session: {
          get: () => sessionGetPromise,
          set: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
      tabs: { onUpdated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, query: async () => [] },
      contextMenus: { create: () => {}, removeAll: (cb?: () => void) => cb?.(), onClicked: { addListener: () => {} } },
      downloads: { onDeterminingFilename: { addListener: () => {} } },
      notifications: { create: () => {} },
      webRequest: { onHeadersReceived: { addListener: () => {} } },
      scripting: { executeScript: async () => {} },
    };

    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock, navigator: { userAgent: 'Mozilla/5.0 PDMTest' },
    };
    sandbox.globalThis = sandbox;

    for (const file of ['bg-hash-cache.js', 'bg-transport.js', 'bg-media-sniffer.js', 'background.js']) {
      const code = fs.readFileSync(path.join(EXTENSION_DIR, file), 'utf8');
      vm.runInNewContext(code, sandbox, { filename: file });
    }

    const responsePromise = new Promise<Record<string, unknown>>((resolve) => {
      const ret = messageListener!(
        { type: 'GET_TAB_MEDIA_STREAMS', tabId: 7 },
        { id: 'pdm-test-ext' },
        (res) => resolve(res as Record<string, unknown>)
      );
      expect(ret).toBe(true);
    });

    resolveSessionGet!({
      pdm_sniffer_tab_buckets: [[7, {
        url: 'https://example.com/watch',
        streams: [['https://cdn.example/video.mp4', {
          url: 'https://cdn.example/video.mp4',
          basePath: 'https://cdn.example/video.mp4',
          pathname: '/video.mp4',
          filename: 'video.mp4',
          kind: 'video',
          label: 'MP4',
          contentType: 'video/mp4',
          size: 123456,
          isManifest: false,
          updatedAt: Date.now(),
        }]],
      }]],
    });

    const res = await responsePromise;
    expect(res.ok).toBe(true);
    expect(res.streams).toHaveLength(1);
    expect((res.streams as Array<Record<string, unknown>>)[0].filename).toBe('video.mp4');
  });

  it('clearTabStreams before hydration completes persists deletion so closed tabs do not resurrect', async () => {
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | null = null;
    const sessionGetPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSessionGet = resolve;
    });
    const sessionSets: Array<Record<string, unknown>> = [];
    const scheduledCallbacks: Array<() => void> = [];

    const chromeMock = {
      runtime: {},
      storage: {
        session: {
          get: () => sessionGetPromise,
          set: async (items: Record<string, unknown>) => { sessionSets.push(items); },
        },
      },
      tabs: { onUpdated: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
      webRequest: { onHeadersReceived: { addListener: () => {} } },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent,
      setTimeout: (fn: () => void) => { scheduledCallbacks.push(fn); return scheduledCallbacks.length; },
      clearTimeout: () => {},
      console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;

    // Clear tab 5 while hydration is still pending and tabBuckets does not yet contain 5.
    sniffer.clearTabStreams(5);
    expect(scheduledCallbacks.length).toBeGreaterThan(0);

    resolveSessionGet!({
      pdm_sniffer_tab_buckets: [[5, {
        url: 'https://example.com/closed',
        streams: [['https://cdn.example/closed.mp4', {
          url: 'https://cdn.example/closed.mp4',
          basePath: 'https://cdn.example/closed.mp4',
          pathname: '/closed.mp4',
          filename: 'closed.mp4',
          kind: 'video',
          label: 'MP4',
          contentType: 'video/mp4',
          size: 200000,
          isManifest: false,
          updatedAt: Date.now(),
        }]],
      }]],
    });

    await sniffer.hydrateTabBuckets();
    expect(sniffer.getTabStreams(5)).toEqual([]);

    for (const cb of scheduledCallbacks) cb();
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionSets.length).toBeGreaterThan(0);
    expect(sessionSets[sessionSets.length - 1].pdm_sniffer_tab_buckets).toEqual([]);
  });

  it('bg-hash-cache rejects NaN expiresAt and defaults empty source to "dom"', async () => {
    const validSha256 = 'a'.repeat(64);
    const future = Date.now() + 60_000;
    const chromeMock = {
      runtime: {},
      storage: {
        session: {
          get: async () => ({
            pdm_sniffed_hashes: [
              ['url:https://example.com/nan.iso', {
                checksum: { algorithm: 'sha256', digest: validSha256, source: 'dom', timestamp: Date.now() },
                expiresAt: Number.NaN,
              }],
              ['url:https://example.com/empty-src.iso', {
                checksum: { algorithm: 'sha256', digest: validSha256, source: '   ', timestamp: -5 },
                expiresAt: future,
              }],
            ],
          }),
          set: async () => {},
        },
      },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-hash-cache.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-hash-cache.js' });
    const cache = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;

    await cache.hydrateSniffedHashes();
    expect(cache.lookupHash('https://example.com/nan.iso')).toBeNull();
    const valid = cache.lookupHash('https://example.com/empty-src.iso') as Record<string, unknown> | null;
    expect(valid).not.toBeNull();
    expect(valid?.source).toBe('dom');
    expect(typeof valid?.timestamp).toBe('number');
    expect((valid?.timestamp as number) >= 0).toBe(true);
  });

  it('replaces persisted bucket when live bucket URL differs during hydration', async () => {
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | undefined;
    const chromeMock = {
      runtime: {},
      storage: {
        session: {
          get: () => new Promise<Record<string, unknown>>((resolve) => {
            resolveSessionGet = resolve;
          }),
          set: async () => {},
        },
      },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;

    sniffer.processHeadersReceived({
      tabId: 7,
      frameId: 0,
      documentUrl: 'https://example.com/page-b',
      statusCode: 200,
      url: 'https://cdn.example/page-b.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '200000' },
      ],
    });

    resolveSessionGet!({
      pdm_sniffer_tab_buckets: [[7, {
        url: 'https://example.com/page-a',
        streams: [['https://cdn.example/page-a.mp4', {
          url: 'https://cdn.example/page-a.mp4',
          basePath: 'https://cdn.example/page-a.mp4',
          pathname: '/page-a.mp4',
          filename: 'page-a.mp4',
          kind: 'video',
          label: 'MP4',
          contentType: 'video/mp4',
          size: 200000,
          isManifest: false,
          updatedAt: Date.now() - 1000,
        }]],
      }]],
    });

    await sniffer.hydrateTabBuckets();
    const streams = sniffer.getTabStreams(7) as Array<Record<string, unknown>>;
    expect(streams.map((s) => s.url)).toEqual(['https://cdn.example/page-b.mp4']);
  });

  it('preserves live streams on hash-only URL update while hydration is pending', async () => {
    let onUpdatedListener: ((tabId: number, changeInfo: Record<string, unknown>) => void) | undefined;
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | undefined;
    const chromeMock = {
      runtime: {},
      tabs: {
        onUpdated: {
          addListener: (fn: (tabId: number, changeInfo: Record<string, unknown>) => void) => {
            onUpdatedListener = fn;
          },
        },
      },
      storage: {
        session: {
          get: () => new Promise<Record<string, unknown>>((resolve) => {
            resolveSessionGet = resolve;
          }),
          set: async () => {},
        },
      },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;
    sniffer.startMediaSniffer();

    sniffer.processHeadersReceived({
      tabId: 9,
      frameId: 0,
      documentUrl: 'https://example.com/watch',
      statusCode: 200,
      url: 'https://cdn.example/live.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '200000' },
      ],
    });

    onUpdatedListener?.(9, { url: 'https://example.com/watch#t=10' });
    expect((sniffer.getTabStreams(9) as Array<Record<string, unknown>>).map((s) => s.url)).toEqual([
      'https://cdn.example/live.mp4',
    ]);

    resolveSessionGet!({ pdm_sniffer_tab_buckets: [] });
    await sniffer.hydrateTabBuckets();
    expect((sniffer.getTabStreams(9) as Array<Record<string, unknown>>).map((s) => s.url)).toEqual([
      'https://cdn.example/live.mp4',
    ]);
  });
});
