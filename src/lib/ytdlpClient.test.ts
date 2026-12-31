import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ytdlpClient, extractPlaylistInfo, downloadMediaStream, cancelSidecarTask, isDirectHttp, getStreamProtocol, parseYtdlpProgressLine, groupAudioTracksByLanguage, RawFormat } from './ytdlpClient';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}));

describe('isDirectHttp', () => {
  it('returns true for progressive HTTP/HTTPS video formats', () => {
    const directFormat: RawFormat = {
      protocol: 'https',
      url: 'https://rr1---sn-4g5ednks.googlevideo.com/videoplayback?id=123',
    };
    expect(isDirectHttp(directFormat)).toBe(true);
  });

  it('rejects formats where protocol indicates m3u8 / m3u8_native', () => {
    const hlsFormat: RawFormat = {
      protocol: 'm3u8_native',
      url: 'https://manifest.googlevideo.com/api/manifest/hls_variant/video.m3u8',
    };
    expect(isDirectHttp(hlsFormat)).toBe(false);

    const m3u8Proto: RawFormat = {
      protocol: 'm3u8',
      url: 'https://example.com/playlist',
    };
    expect(isDirectHttp(m3u8Proto)).toBe(false);
  });

  it('rejects formats where URL contains .m3u8 or /hls_playlist/', () => {
    const m3u8Url: RawFormat = {
      protocol: 'https',
      url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/videoplayback/itag/616/playlist/index.m3u8',
    };
    expect(isDirectHttp(m3u8Url)).toBe(false);

    const hlsPlaylistUrl: RawFormat = {
      protocol: 'https',
      url: 'https://example.com/hls_playlist/master.txt',
    };
    expect(isDirectHttp(hlsPlaylistUrl)).toBe(false);
  });
});

describe('ytdlpClient.extractVideoInfo', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('filters out HLS/m3u8 streams and selects highest progressive HTTP stream', async () => {
    const mockOutput = {
      code: 0,
      stdout: JSON.stringify({
        title: 'LEO Official Trailer',
        thumbnail: 'https://i.ytimg.com/vi/trailer.jpg',
        url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/itag/616/playlist/index.m3u8',
        protocol: 'm3u8_native',
        duration: 165,
        formats: [
          // Format 616: 1080p Premium HLS (Must be filtered out)
          {
            format_id: '616',
            resolution: '1920x1080',
            width: 1920,
            height: 1080,
            vcodec: 'avc1.64002a',
            acodec: 'none',
            protocol: 'm3u8_native',
            url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/itag/616/playlist/index.m3u8',
            filesize_approx: 1587 * 1024 * 1024,
          },
          // Format 137: 1080p Direct HTTP Video (Valid)
          {
            format_id: '137',
            resolution: '1920x1080',
            width: 1920,
            height: 1080,
            vcodec: 'avc1.640028',
            acodec: 'none',
            protocol: 'https',
            url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/videoplayback?itag=137',
            filesize: 350 * 1024 * 1024,
          },
          // Format 22: 720p Direct HTTP with Audio (Valid)
          {
            format_id: '22',
            resolution: '1280x720',
            width: 1280,
            height: 720,
            vcodec: 'avc1.64001f',
            acodec: 'mp4a.40.2',
            protocol: 'https',
            url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/videoplayback?itag=22',
            filesize: 120 * 1024 * 1024,
          },
          // Format 95: HLS Audio (Must be filtered out)
          {
            format_id: '95',
            vcodec: 'none',
            acodec: 'mp4a.40.2',
            abr: 160,
            protocol: 'm3u8_native',
            url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/audio/index.m3u8',
            filesize_approx: 25 * 1024 * 1024,
          },
          // Format 140: Direct HTTP Audio (Valid)
          {
            format_id: '140',
            vcodec: 'none',
            acodec: 'mp4a.40.2',
            abr: 128,
            protocol: 'https',
            url: 'https://rr4---sn-jpgjax-q5je.googlevideo.com/videoplayback?itag=140',
            filesize: 15 * 1024 * 1024,
          },
        ],
      }),
      stderr: '',
    };

    vi.mocked(invoke).mockResolvedValue(mockOutput.stdout);

    const info = await ytdlpClient.extractVideoInfo('https://www.youtube.com/watch?v=mock');

    // directUrl should not be the m3u8 playlist; it must fall back to the top direct HTTP format (137)
    expect(info.url).toBe('https://rr4---sn-jpgjax-q5je.googlevideo.com/videoplayback?itag=137');
    expect(info.url).not.toContain('.m3u8');

    // Available formats must NOT include format 616 (HLS)
    expect(info.formats.find(f => f.format_id === '616')).toBeUndefined();

    // Available formats must include format 137 and format 22
    const format137 = info.formats.find(f => f.format_id === '137');
    expect(format137).toBeDefined();
    expect(format137?.audioUrl).toBe('https://rr4---sn-jpgjax-q5je.googlevideo.com/videoplayback?itag=140');
    // Ensure the audio URL is not the m3u8 audio
    expect(format137?.audioUrl).not.toContain('.m3u8');
  });

  it('prioritizes original / non-dubbed audio over higher-bitrate auto-dubbed audio', async () => {
    const mockOutput = {
      code: 0,
      stdout: JSON.stringify({
        title: 'Multi-language Audio Video',
        formats: [
          // Video only stream (1080p)
          {
            format_id: '137',
            resolution: '1920x1080',
            width: 1920,
            height: 1080,
            vcodec: 'avc1.640028',
            acodec: 'none',
            protocol: 'https',
            url: 'https://video.example.com/137.mp4',
            filesize: 300 * 1024 * 1024,
          },
          // Foreign auto-dubbed audio with higher bitrate (e.g. Malayalam 175 kbps, language_preference -10)
          {
            format_id: '251-dubbed-ml',
            format_note: 'medium, dubbed',
            vcodec: 'none',
            acodec: 'opus',
            abr: 175,
            language: 'ml',
            language_preference: -10,
            protocol: 'https',
            url: 'https://audio.example.com/foreign-dubbed.opus',
            filesize: 25 * 1024 * 1024,
          },
          // Original English audio with lower bitrate (137 kbps, language_preference 0)
          {
            format_id: '251-original-en',
            format_note: 'medium, original',
            vcodec: 'none',
            acodec: 'opus',
            abr: 137,
            language: 'en',
            language_preference: 0,
            protocol: 'https',
            url: 'https://audio.example.com/original-en.opus',
            filesize: 20 * 1024 * 1024,
          },
        ],
      }),
      stderr: '',
    };

    vi.mocked(invoke).mockResolvedValue(mockOutput.stdout);

    const info = await ytdlpClient.extractVideoInfo('https://www.youtube.com/watch?v=F_DVcBW3KAg');
    const format137 = info.formats.find(f => f.format_id === '137');
    expect(format137).toBeDefined();
    expect(format137?.audioUrl).toBe('https://audio.example.com/original-en.opus');
    expect(format137?.audioUrl).not.toBe('https://audio.example.com/foreign-dubbed.opus');
  });

  it('rejects non-HTTP(S) and non-public URLs before invoking ytdlp_extract_info', async () => {
    await expect(ytdlpClient.extractVideoInfo('file:///etc/passwd')).rejects.toThrow(/HTTP\/HTTPS/i);
    await expect(ytdlpClient.extractVideoInfo('javascript:alert(1)')).rejects.toThrow(/HTTP\/HTTPS/i);
    await expect(ytdlpClient.extractVideoInfo('http://127.0.0.1:8080/x')).rejects.toThrow(/HTTP\/HTTPS/i);
    await expect(ytdlpClient.extractVideoInfo('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/HTTP\/HTTPS/i);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('strips control chars, omits invalid referrer, and caps header field lengths', async () => {
    vi.mocked(invoke).mockResolvedValue(JSON.stringify({ title: 'Cap', url: 'https://example.com/v.mp4', formats: [] }));
    await ytdlpClient.extractVideoInfo('https://example.com/watch?v=1', {
      cookies: `a=1\x1b\x7f${'x'.repeat(40000)}`,
      userAgent: `UA\t${'u'.repeat(2000)}`,
      referrer: 'javascript:alert(1)',
    });
    const args = vi.mocked(invoke).mock.calls.at(-1)?.[1] as Record<string, string>;
    expect(args.cookies).toHaveLength(32 * 1024);
    expect(args.cookies).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(args.userAgent).toHaveLength(1024);
    expect(args.userAgent).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(args.referrer).toBeUndefined();
  });

  it('invokes ytdlp_extract_info with trimmed videoUrl', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Test',
        url: 'https://example.com/video.mp4',
        formats: [],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('  https://www.youtube.com/watch?v=cipher-test  ');

    expect(info.title).toBe('Test');
    expect(info.url).toBe('https://example.com/video.mp4');
    expect(invoke).toHaveBeenCalledWith('ytdlp_extract_info', {
      videoUrl: 'https://www.youtube.com/watch?v=cipher-test',
    });
  });

  it('forwards Cookie, User-Agent, and Referer case-insensitively from options.headers', async () => {
    const capturedCalls: Array<{ cmd: string; args: unknown }> = [];
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      capturedCalls.push({ cmd, args });
      return JSON.stringify({
        title: 'Auth Video',
        url: 'https://video.twimg.com/clip.mp4',
        formats: [],
      });
    });

    const first = await ytdlpClient.extractVideoInfo('https://x.com/user/status/123', {
      headers: {
        cookie: 'auth_token=tok123; ct0=csrf456\r\n',
        'user-agent': 'Mozilla/5.0 Test\0',
        referer: 'https://x.com/user/status/123',
        'x-ignored': 'should-not-forward',
      },
    });
    const second = await ytdlpClient.extractVideoInfo('https://www.facebook.com/reel/999', {
      headers: [
        'Cookie: c_user=42; xs=secret',
        'Referer: https://www.facebook.com/',
        'User-Agent: CustomUA/2.0',
        'X-Other: ignored',
      ],
    });
    const third = await ytdlpClient.extractVideoInfo('https://x.com/user/status/124', {
      headers: [],
    });

    expect(first.title).toBe('Auth Video');
    expect(second.url).toBe('https://video.twimg.com/clip.mp4');
    expect(third.formats).toEqual([]);
    expect(capturedCalls).toEqual([
      {
        cmd: 'ytdlp_extract_info',
        args: {
          videoUrl: 'https://x.com/user/status/123',
          cookies: 'auth_token=tok123; ct0=csrf456',
          userAgent: 'Mozilla/5.0 Test',
          referrer: 'https://x.com/user/status/123',
        },
      },
      {
        cmd: 'ytdlp_extract_info',
        args: {
          videoUrl: 'https://www.facebook.com/reel/999',
          cookies: 'c_user=42; xs=secret',
          userAgent: 'CustomUA/2.0',
          referrer: 'https://www.facebook.com/',
        },
      },
      {
        cmd: 'ytdlp_extract_info',
        args: {
          videoUrl: 'https://x.com/user/status/124',
        },
      },
    ]);
  });
});

describe('getStreamProtocol and parseYtdlpProgressLine', () => {
  it('classifies http, hls, and dash protocols accurately', () => {
    expect(getStreamProtocol({ url: 'https://cdn.example.com/video.mp4', protocol: 'https' })).toBe('http');
    expect(getStreamProtocol({ url: 'https://cdn.example.com/master.m3u8', protocol: 'm3u8_native' })).toBe('hls');
    expect(getStreamProtocol({ url: 'https://cdn.example.com/manifest.mpd', protocol: 'http_dash_segments' })).toBe('dash');
    expect(getStreamProtocol({ url: 'https://cdn.example.com/manifest.mpd?alt=x.m3u8', protocol: 'https' })).toBe('dash');
    expect(getStreamProtocol({ url: 'javascript:alert(1)', protocol: 'https' })).toBeNull();
  });

  it('parses structured PDM_PROGRESS lines', () => {
    expect(parseYtdlpProgressLine('PDM_PROGRESS:1024|4096|4200|512.4| 25.0%')).toEqual({
      downloadedBytes: 1024,
      totalBytes: 4096,
      speedBytesPerSec: 512,
      percent: 25,
    });
    expect(parseYtdlpProgressLine('PDM_PROGRESS:500|NA|2000|NA|NA')).toEqual({
      downloadedBytes: 500,
      totalBytes: 2000,
    });
    expect(parseYtdlpProgressLine('[download] Destination: out.mp4')).toBeNull();
  });

  it('falls back to HLS/DASH formats when no direct HTTP formats exist', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(
      JSON.stringify({
        title: 'Live Replay',
        duration: 120,
        formats: [
          {
            format_id: 'hls-1080',
            url: 'https://cdn.example.com/live/1080.m3u8',
            protocol: 'm3u8_native',
            vcodec: 'avc1',
            acodec: 'mp4a',
            width: 1920,
            height: 1080,
            tbr: 2500,
          },
          {
            format_id: 'dash-720',
            url: 'https://cdn.example.com/live/720.mpd',
            protocol: 'http_dash_segments',
            vcodec: 'avc1',
            acodec: 'mp4a',
            width: 1280,
            height: 720,
            tbr: 1500,
          },
        ],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://example.com/live/replay');
    expect(info.formats).toHaveLength(2);
    expect(info.formats[0].format_id).toBe('hls-1080');
    expect(info.formats[0].streamProtocol).toBe('hls');
    expect(info.formats[1].format_id).toBe('dash-720');
    expect(info.formats[1].streamProtocol).toBe('dash');
    expect(info.url).toBe('https://cdn.example.com/live/1080.m3u8');
  });

  it('calls cancel_sidecar_task with taskId', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(cancelSidecarTask('task-123')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('cancel_sidecar_task', { taskId: 'task-123' });
  });
});

describe('ytdlpClient.downloadMediaStream', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('invokes ytdlp_download_media_stream, sanitizes filename, listens by taskId, and cleans up unlisten', async () => {
    let unlistenCount = 0;
    let subscribedEvent: string | null = null;
    let capturedInvoke: { cmd: string; args: Record<string, unknown> } | null = null;
    const progressEvents: Array<{ taskId?: string; progress?: number }> = [];
    let registeredCallback: ((event: { payload: { taskId?: string; progress?: number } }) => void) | null = null;

    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      subscribedEvent = eventName;
      registeredCallback = cb as (event: { payload: { taskId?: string; progress?: number } }) => void;
      return () => {
        unlistenCount++;
      };
    });

    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      const payload = args as Record<string, unknown> & { taskId: string };
      capturedInvoke = { cmd, args: payload };
      registeredCallback?.({ payload: { taskId: 'other-task', progress: 10 } });
      registeredCallback?.({ payload: { taskId: payload.taskId, progress: 55 } });
      return {
        code: 0,
        stdout: '[download] 100% of 50.00MiB in 00:01',
        stderr: '',
      };
    });

    const result = await downloadMediaStream({
      url: 'https://www.youtube.com/watch?v=stream-test',
      outputDir: '/downloads',
      filename: '../../--my-video.mp4',
      formatId: '137+140',
      rangeProxyTarget: 'http://127.0.0.1:54321/stream/tok',
      onProgress: (ev) => {
        progressEvents.push(ev as { taskId?: string; progress?: number });
      },
    });

    expect(result.code).toBe(0);
    expect(subscribedEvent).toBe('ytdlp-download-progress');
    expect(capturedInvoke).toEqual({
      cmd: 'ytdlp_download_media_stream',
      args: {
        taskId: expect.any(String),
        streamUrl: 'https://www.youtube.com/watch?v=stream-test',
        outputDir: '/downloads',
        filename: 'my-video.mp4',
        formatId: '137+140',
        rangeProxyTarget: 'tok',
      },
    });
    expect(progressEvents.map((e) => e.progress)).toEqual([55]);
    expect(unlistenCount).toBe(1);
  });

  it('passes trimmed bare rangeProxyTarget token and undefined when blank', async () => {
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.mocked(invoke).mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });

    const res1 = await downloadMediaStream({
      url: 'https://www.youtube.com/watch?v=bare-tok',
      rangeProxyTarget: '  bare-token-123  ',
    });
    expect(res1.code).toBe(0);
    expect(invoke).toHaveBeenLastCalledWith('ytdlp_download_media_stream', {
      taskId: expect.any(String),
      streamUrl: 'https://www.youtube.com/watch?v=bare-tok',
      outputDir: undefined,
      filename: undefined,
      formatId: undefined,
      rangeProxyTarget: 'bare-token-123',
    });

    const res2 = await downloadMediaStream({
      url: 'https://www.youtube.com/watch?v=empty-tok',
      rangeProxyTarget: '   ',
    });
    expect(res2.code).toBe(0);
    expect(invoke).toHaveBeenLastCalledWith('ytdlp_download_media_stream', {
      taskId: expect.any(String),
      streamUrl: 'https://www.youtube.com/watch?v=empty-tok',
      outputDir: undefined,
      filename: undefined,
      formatId: undefined,
      rangeProxyTarget: undefined,
    });
  });

  it('cleans up ytdlp-download-progress listener in finally when invoke rejects', async () => {
    const unlistenSpy = vi.fn();
    vi.mocked(listen).mockResolvedValue(unlistenSpy);
    vi.mocked(invoke).mockRejectedValue(new Error('sidecar failed'));

    await expect(
      downloadMediaStream({
        url: 'https://www.youtube.com/watch?v=fail-test',
        outputDir: '/downloads',
      })
    ).rejects.toThrow('sidecar failed');
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks loopback downloadMediaStream URLs without rangeProxyTarget but allows them with it', async () => {
    await expect(
      downloadMediaStream({ url: 'http://127.0.0.1:54321/stream/tok' })
    ).rejects.toThrow(/HTTP\/HTTPS/i);
    vi.mocked(listen).mockResolvedValue(vi.fn());
    vi.mocked(invoke).mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const res = await downloadMediaStream({
      url: 'http://127.0.0.1:54321/stream/tok',
      rangeProxyTarget: 'http://127.0.0.1:54321/stream/tok',
    });
    expect(res.code).toBe(0);
  });

  it('sanitizes format or top-level http_headers against CRLF and spoofing headers', async () => {
    const mockOutput = {
      code: 0,
      stdout: JSON.stringify({
        title: 'Header Test',
        http_headers: { 'User-Agent': 'yt-dlp-top-ua\r\n', Host: 'evil.com' },
        formats: [
          {
            format_id: '137',
            resolution: '1920x1080',
            width: 1920,
            height: 1080,
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://rr1.googlevideo.com/videoplayback?itag=137',
            filesize: 1024,
            http_headers: { 'User-Agent': 'yt-dlp-format-ua\n', Accept: '*/*', 'Content-Length': '999' },
          },
          {
            format_id: '22',
            resolution: '1280x720',
            width: 1280,
            height: 720,
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://rr1.googlevideo.com/videoplayback?itag=22',
            filesize: 512,
          },
        ],
      }),
      stderr: '',
    };

    vi.mocked(invoke).mockResolvedValue(mockOutput.stdout);

    const info = await ytdlpClient.extractVideoInfo('https://www.youtube.com/watch?v=hdr');
    const f137 = info.formats.find(f => f.format_id === '137');
    const f22 = info.formats.find(f => f.format_id === '22');

    expect(f137?.httpHeaders).toEqual({ 'User-Agent': 'yt-dlp-format-ua', Accept: '*/*' });
    expect(f22?.httpHeaders).toEqual({ 'User-Agent': 'yt-dlp-top-ua' });
  });

  it('sanitizes unsafe thumbnail URLs, avoids 1920xundefined, and sorts labeled resolutions accurately', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Resolution Test',
        thumbnail: 'javascript:alert(1)',
        formats: [
          {
            format_id: 'f-720-note',
            format_note: '2024 HDR 720p',
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/720.mp4',
            filesize: 100,
          },
          {
            format_id: 'f-4k-note',
            format_note: '4K',
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/4k.mp4',
            filesize: 500,
          },
          {
            format_id: 'f-width-only',
            width: 1920,
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/1080.mp4',
            filesize: 300,
          },
        ],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://www.youtube.com/watch?v=res-test');
    expect(info.thumbnail).toBe('');
    expect(info.formats.some((f) => f.resolution.includes('undefined'))).toBe(false);
    expect(info.formats[0].format_id).toBe('f-4k-note');
    expect(info.formats[1].format_id).toBe('f-width-only');
    expect(info.formats[2].format_id).toBe('f-720-note');
  });
});

describe('multi-language audio track discovery & grouping', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('groups best stream per language, preferring m4a/aac over opus and original over dubbed', () => {
    const rawFormats: RawFormat[] = [
      {
        format_id: '251-hi',
        ext: 'webm',
        vcodec: 'none',
        acodec: 'opus',
        abr: 160,
        language: 'hi-IN',
        language_preference: 10,
        format_note: 'medium, original',
        protocol: 'https',
        url: 'https://audio.example.com/hi.opus',
        filesize: 20_000_000,
      },
      {
        format_id: '140-hi',
        ext: 'm4a',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        abr: 128,
        language: 'hi',
        language_preference: 10,
        format_note: 'medium, original',
        protocol: 'https',
        url: 'https://audio.example.com/hi.m4a',
        filesize: 15_000_000,
      },
      {
        format_id: '140-en-dubbed',
        ext: 'm4a',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        abr: 128,
        language: 'en-US',
        language_preference: -10,
        format_note: 'medium, dubbed',
        protocol: 'https',
        url: 'https://audio.example.com/en-dubbed.m4a',
        filesize: 14_000_000,
      },
      {
        format_id: '251-bn',
        ext: 'webm',
        vcodec: 'none',
        acodec: 'opus',
        abr: 130,
        language: 'bn',
        language_preference: 0,
        format_note: 'medium',
        protocol: 'https',
        url: 'https://audio.example.com/bn.opus',
        filesize: 16_000_000,
      },
    ];

    const tracks = groupAudioTracksByLanguage(rawFormats);
    expect(tracks).toHaveLength(3);

    // Primary track is Hindi (language_preference 10, original), picking m4a over opus
    expect(tracks[0]).toMatchObject({
      format_id: '140-hi',
      url: 'https://audio.example.com/hi.m4a',
      ext: 'm4a',
      language: 'hi',
      iso639_2: 'hin',
      label: 'Hindi',
      isDefault: true,
    });

    // Bengali (language_preference 0) comes before dubbed English (-10)
    expect(tracks[1]).toMatchObject({
      format_id: '251-bn',
      language: 'bn',
      iso639_2: 'ben',
      label: 'Bengali',
      isDefault: false,
    });

    // Dubbed English is last
    expect(tracks[2]).toMatchObject({
      format_id: '140-en-dubbed',
      language: 'en',
      iso639_2: 'eng',
      label: 'English',
      isDefault: false,
      isDubbed: true,
    });
  });

  it('extractVideoInfo preserves Hindi single-track metadata and multi-track total byte sizes', async () => {
    const mockOutput = {
      code: 0,
      stdout: JSON.stringify({
        title: 'The Roundup (Hindi)',
        formats: [
          {
            format_id: '137',
            resolution: '1920x1080',
            width: 1920,
            height: 1080,
            vcodec: 'avc1.640028',
            acodec: 'none',
            protocol: 'https',
            url: 'https://video.example.com/137.mp4',
            filesize: 500_000_000,
          },
          {
            format_id: '140-hi',
            ext: 'm4a',
            vcodec: 'none',
            acodec: 'mp4a.40.2',
            abr: 128,
            language: 'hi',
            language_preference: 0,
            protocol: 'https',
            url: 'https://audio.example.com/140-hi.m4a',
            filesize: 50_000_000,
          },
        ],
      }),
      stderr: '',
    };

    vi.mocked(invoke).mockResolvedValue(mockOutput.stdout);

    const info = await ytdlpClient.extractVideoInfo('https://www.youtube.com/watch?v=roundup-hi');
    const f137 = info.formats.find((f) => f.format_id === '137');

    expect(f137).toBeDefined();
    expect(f137?.videoFileSize).toBe(500_000_000);
    expect(f137?.fileSize).toBe(550_000_000);
    expect(f137?.audioUrl).toBe('https://audio.example.com/140-hi.m4a');
    expect(f137?.audioTracks).toHaveLength(1);
    expect(f137?.audioTracks?.[0]).toMatchObject({
      language: 'hi',
      iso639_2: 'hin',
      label: 'Hindi',
      isDefault: true,
    });
  });
});

describe('extractPlaylistInfo', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('parses playlist entries, filters unsafe/private URLs, and resolves YouTube IDs', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'My Mix',
        entries: [
          {
            id: 'dQw4w9WgXcQ',
            title: 'Track One',
            url: 'dQw4w9WgXcQ',
            duration: 212,
            thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
          },
          {
            id: 'direct-1',
            title: 'Direct Entry',
            url: 'https://www.youtube.com/watch?v=abc12345678',
          },
          {
            id: 'unsafe-js',
            title: 'Bad JS',
            url: 'javascript:alert(1)',
          },
          {
            id: 'private-ip',
            title: 'Internal',
            url: 'http://127.0.0.1:8080/secret',
          },
        ],
      })
    );

    const res = await extractPlaylistInfo('https://www.youtube.com/playlist?list=PL123', {
      maxItems: 4,
    });

    expect(invoke).toHaveBeenCalledWith('ytdlp_extract_playlist', {
      url: 'https://www.youtube.com/playlist?list=PL123',
      maxItems: 4,
    });
    expect(res.title).toBe('My Mix');
    expect(res.truncated).toBe(true);
    expect(res.entries).toEqual([
      {
        id: 'dQw4w9WgXcQ',
        title: 'Track One',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        duration: 212,
        thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      },
      {
        id: 'direct-1',
        title: 'Direct Entry',
        url: 'https://www.youtube.com/watch?v=abc12345678',
      },
    ]);
  });

  it('deduplicates repeated entry IDs uniquely', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Dupes',
        entries: [
          { id: 'dup-id', title: 'First', url: 'https://example.com/1' },
          { id: 'dup-id', title: 'Second', url: 'https://example.com/2' },
        ],
      })
    );

    const res = await extractPlaylistInfo('https://example.com/playlist');
    expect(res.entries.map((e) => e.id)).toEqual(['dup-id', 'dup-id-1']);
  });

  it('never rewrites 11-char IDs to youtube.com for non-YouTube playlists', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'SoundCloud Set',
        entries: [
          { id: 'abcdefghijk', title: 'Bare ID', url: 'abcdefghijk' },
          { id: 'ok-1', title: 'Valid URL', url: 'https://soundcloud.com/a/b' },
        ],
      })
    );

    const res = await extractPlaylistInfo('https://soundcloud.com/artist/sets/mix');
    expect(res.entries).toEqual([
      { id: 'ok-1', title: 'Valid URL', url: 'https://soundcloud.com/a/b' },
    ]);
  });

  it('rejects non-public playlist URLs and out-of-range or non-integer maxItems', async () => {
    await expect(extractPlaylistInfo('http://127.0.0.1/playlist')).rejects.toThrow(/HTTP\/HTTPS/i);
    await expect(
      extractPlaylistInfo('https://www.youtube.com/playlist?list=PL123', { maxItems: 0 })
    ).rejects.toThrow(/maxItems/i);
    await expect(
      extractPlaylistInfo('https://www.youtube.com/playlist?list=PL123', { maxItems: 201 })
    ).rejects.toThrow(/maxItems/i);
    await expect(
      extractPlaylistInfo('https://www.youtube.com/playlist?list=PL123', { maxItems: 1.5 })
    ).rejects.toThrow(/maxItems/i);
    await expect(
      extractPlaylistInfo('https://www.youtube.com/playlist?list=PL123', { maxItems: Number.NaN })
    ).rejects.toThrow(/maxItems/i);
    expect(invoke).not.toHaveBeenCalled();
  });
});
