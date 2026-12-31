import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ytdlpClient } from './ytdlpClient';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

describe('ytdlpClient format sizing, dedupe, and resolution labels', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('estimates sizes from bitrate, picks highest-bitrate duplicate, and labels sd/hd formats cleanly', async () => {
    const duration = 8253.751;
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Facebook Reel 1766044791771211',
        duration,
        filesize: null,
        filesize_approx: null,
        formats: [
          {
            format_id: '1492748258963744a',
            ext: 'm4a',
            resolution: 'audio only',
            vcodec: 'none',
            acodec: 'mp4a.40.5',
            protocol: 'https',
            url: 'https://video.example.com/audio.m4a',
            filesize: null,
            filesize_approx: null,
            tbr: 68.174,
            vbr: 0,
            abr: 68.174,
          },
          {
            format_id: 'sd',
            ext: 'mp4',
            resolution: null,
            width: null,
            height: null,
            format_note: null,
            vcodec: null,
            acodec: null,
            protocol: 'https',
            url: 'https://video.example.com/sd.mp4',
            filesize: null,
            filesize_approx: null,
            tbr: null,
            vbr: null,
            abr: null,
          },
          {
            format_id: '1493467738891796v',
            ext: 'mp4',
            resolution: '640x268',
            width: 640,
            height: 268,
            format_note: 'DASH video',
            vcodec: 'av01.0.01M.08',
            acodec: 'none',
            protocol: 'https',
            url: 'https://video.example.com/v141.mp4',
            filesize: null,
            filesize_approx: null,
            tbr: 141.087,
            vbr: 141.087,
            abr: 0,
          },
          {
            format_id: '1493467735558463v',
            ext: 'mp4',
            resolution: '640x268',
            width: 640,
            height: 268,
            format_note: 'DASH video',
            vcodec: 'av01.0.01M.08',
            acodec: 'none',
            protocol: 'https',
            url: 'https://video.example.com/v254.mp4',
            filesize: null,
            filesize_approx: null,
            tbr: 254.413,
            vbr: 254.413,
            abr: 0,
          },
          {
            format_id: '1493467732225130v',
            ext: 'mp4',
            resolution: '640x268',
            width: 640,
            height: 268,
            format_note: 'DASH video',
            vcodec: 'av01.0.01M.08',
            acodec: 'none',
            protocol: 'https',
            url: 'https://video.example.com/v401.mp4',
            filesize: null,
            filesize_approx: null,
            tbr: 401.311,
            vbr: 401.311,
            abr: 0,
          },
        ],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://www.facebook.com/reel/1766044791771211');
    const dashFormat = info.formats.find((f) => f.resolution === '640x268');
    const sdFormat = info.formats.find((f) => f.format_id === 'sd');

    expect(dashFormat).toBeDefined();
    expect(dashFormat?.format_id).toBe('1493467732225130v');
    expect(dashFormat?.audioTracks).toHaveLength(1);
    expect(dashFormat?.audioTracks?.[0].fileSize).toBe(70_336_403);
    expect(dashFormat?.videoFileSize).toBe(414_040_133);
    expect(dashFormat?.fileSize).toBe(484_376_536);
    expect(info.fileSize).toBe(484_376_536);
    expect('tbr' in (dashFormat as unknown as Record<string, unknown>)).toBe(false);

    expect(sdFormat).toBeDefined();
    expect(sdFormat?.resolution).toBe('SD');
  });

  it('breaks same-resolution dedupe ties by highest bitrate when duration is missing', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'No Duration Duplicate Formats',
        formats: [
          {
            format_id: 'low-tbr',
            ext: 'mp4',
            resolution: '640x268',
            width: 640,
            height: 268,
            vcodec: 'av01',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/low.mp4',
            tbr: 141.087,
          },
          {
            format_id: 'high-tbr',
            ext: 'mp4',
            resolution: '640x268',
            width: 640,
            height: 268,
            vcodec: 'av01',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/high.mp4',
            tbr: 401.311,
          },
          {
            format_id: 'mid-vbr-only',
            ext: 'mp4',
            resolution: '640x268',
            width: 640,
            height: 268,
            vcodec: 'av01',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/mid.mp4',
            vbr: 254.413,
          },
          {
            format_id: 'hd_0',
            ext: 'mp4',
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/hd.mp4',
          },
          {
            format_id: 'fhd-stream',
            ext: 'mp4',
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/fhd.mp4',
          },
          {
            format_id: 'uhd.mp4',
            ext: 'mp4',
            vcodec: 'avc1',
            acodec: 'mp4a',
            protocol: 'https',
            url: 'https://video.example.com/uhd.mp4',
          },
        ],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://example.com/watch?v=tie-breaker');
    const dashFormat = info.formats.find((f) => f.resolution === '640x268');

    expect(dashFormat?.format_id).toBe('high-tbr');
    expect(dashFormat?.fileSize).toBe(0);
    expect(info.formats.find((f) => f.format_id === 'hd_0')?.resolution).toBe('HD');
    expect(info.formats.find((f) => f.format_id === 'fhd-stream')?.resolution).toBe('FHD');
    expect(info.formats.find((f) => f.format_id === 'uhd.mp4')?.resolution).toBe('UHD');
  });

  it('uses bitrate-estimated requested_formats sum and falls back to availableFormats when top-level size is absent', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Requested Formats Bitrate Estimate',
        duration: 100,
        requested_downloads: [
          {
            ext: 'mp4',
            requested_formats: [
              {
                format_id: 'v',
                protocol: 'https',
                url: 'https://video.example.com/v.mp4',
                vcodec: 'avc1',
                acodec: 'none',
                vbr: 800,
                abr: 0,
              },
              {
                format_id: 'a',
                protocol: 'https',
                url: 'https://video.example.com/a.m4a',
                vcodec: 'none',
                acodec: 'mp4a',
                abr: 200,
              },
            ],
          },
        ],
        formats: [],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://example.com/watch?v=req-formats');
    // (800 + 200) kbps * 100s / 8 = 12_500_000 bytes
    expect(info.fileSize).toBe(12_500_000);
  });

  it('falls back to availableFormats size when direct data.url lacks size and bitrate', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Direct URL Missing Size',
        url: 'https://video.example.com/v.mp4',
        protocol: 'https',
        duration: 100,
        formats: [
          {
            format_id: 'v',
            resolution: '1280x720',
            width: 1280,
            height: 720,
            protocol: 'https',
            url: 'https://video.example.com/v.mp4',
            vcodec: 'avc1',
            acodec: 'mp4a',
            tbr: 800,
          },
        ],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://example.com/watch?v=direct-no-size');
    // 800 kbps * 100s / 8 = 10_000_000 bytes
    expect(info.fileSize).toBe(10_000_000);
  });

  it('returns 0 when bitrate-based size estimate overflows to non-finite', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Overflow Bitrate',
        duration: 1e308,
        formats: [
          {
            format_id: 'v',
            protocol: 'https',
            url: 'https://video.example.com/v.mp4',
            vcodec: 'avc1',
            acodec: 'mp4a',
            tbr: 1e308,
          },
        ],
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://example.com/watch?v=overflow');
    expect(info.formats[0].fileSize).toBe(0);
    expect(info.fileSize).toBe(0);
  });

  it('parses manual and auto subtitles with manual-over-auto dedupe, srt-over-vtt preference, and hasChapters', async () => {
    vi.mocked(invoke).mockResolvedValue(
      JSON.stringify({
        title: 'Subtitled Video',
        duration: 120,
        chapters: [{ start_time: 0, end_time: 60, title: 'Intro' }],
        formats: [
          {
            format_id: '22',
            ext: 'mp4',
            resolution: '1280x720',
            width: 1280,
            height: 720,
            protocol: 'https',
            url: 'https://video.example.com/v.mp4',
            vcodec: 'avc1',
            acodec: 'mp4a',
          },
        ],
        subtitles: {
          'en-US': [
            { ext: 'vtt', url: 'https://subs.example.com/en-manual.vtt' },
            { ext: 'srt', url: 'https://subs.example.com/en-manual.srt' },
          ],
          '-bad': [{ ext: 'srt', url: 'https://subs.example.com/bad.srt' }],
        },
        automatic_captions: {
          en: [{ ext: 'srt', url: 'https://subs.example.com/en-auto.srt' }],
          es: [{ ext: 'vtt', url: 'https://subs.example.com/es-auto.vtt' }],
          fr: [{ ext: 'json3', url: 'https://subs.example.com/fr.json3' }],
          de: [{ ext: 'srt', url: 'javascript:alert(1)' }],
        },
      })
    );

    const info = await ytdlpClient.extractVideoInfo('https://example.com/watch?v=subs');
    expect(info.hasChapters).toBe(true);
    expect(info.subtitles).toEqual([
      {
        lang: 'en-US',
        iso639_2: 'eng',
        label: 'English',
        isAuto: false,
        ext: 'srt',
        url: 'https://subs.example.com/en-manual.srt',
      },
      {
        lang: 'es',
        iso639_2: 'spa',
        label: 'Spanish',
        isAuto: true,
        ext: 'vtt',
        url: 'https://subs.example.com/es-auto.vtt',
      },
    ]);
  });
});
