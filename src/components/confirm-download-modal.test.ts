import { describe, it, expect } from 'vitest';
import {
  formatResolutionLabel,
  resolveInitialDownloadSelection,
  mergeFormatHeaders,
  getDefaultSelectedAudioUrls,
  computeFormatTotalBytes,
  reconcileSelectedAudioUrls,
} from './confirm-download-modal';
import { YtDlpFormat } from '@/lib/ytdlpClient';

describe('formatResolutionLabel', () => {
  it('formats 4K (2160p) resolutions properly', () => {
    const format4k: YtDlpFormat = {
      format_id: '137',
      ext: 'mp4',
      resolution: '3840x2026',
      width: 3840,
      height: 2026,
      fileSize: 2506.6 * 1024 * 1024,
      url: 'https://example.com/stream-4k'
    };
    expect(formatResolutionLabel(format4k)).toBe('4K (2160p) • 2506.6 MB • MP4');
  });

  it('formats 1440p (2K) resolutions properly', () => {
    const format2k: YtDlpFormat = {
      format_id: '271',
      ext: 'webm',
      resolution: '2560x1440',
      width: 2560,
      height: 1440,
      fileSize: 1200 * 1024 * 1024,
      url: 'https://example.com/stream-2k'
    };
    expect(formatResolutionLabel(format2k)).toBe('1440p (2K) • 1200.0 MB • WEBM');
  });

  it('formats 1080p (Full HD) resolutions properly', () => {
    const format1080: YtDlpFormat = {
      format_id: '137',
      ext: 'mp4',
      resolution: '1920x1080',
      width: 1920,
      height: 1080,
      fileSize: 381.0 * 1024 * 1024,
      url: 'https://example.com/stream-1080'
    };
    expect(formatResolutionLabel(format1080)).toBe('1080p (Full HD) • 381.0 MB • MP4');
  });

  it('formats 720p (HD) resolutions properly', () => {
    const format720: YtDlpFormat = {
      format_id: '22',
      ext: 'mp4',
      resolution: '1280x720',
      width: 1280,
      height: 720,
      fileSize: 150 * 1024 * 1024,
      url: 'https://example.com/stream-720'
    };
    expect(formatResolutionLabel(format720)).toBe('720p (HD) • 150.0 MB • MP4');
  });

  it('formats 480p and 360p resolutions properly', () => {
    const format480: YtDlpFormat = {
      format_id: '135',
      ext: 'mp4',
      resolution: '854x480',
      width: 854,
      height: 480,
      fileSize: 80 * 1024 * 1024,
      url: 'https://example.com/stream-480'
    };
    expect(formatResolutionLabel(format480)).toBe('480p • 80.0 MB • MP4');

    const format360: YtDlpFormat = {
      format_id: '134',
      ext: 'mp4',
      resolution: '640x360',
      width: 640,
      height: 360,
      fileSize: 40 * 1024 * 1024,
      url: 'https://example.com/stream-360'
    };
    expect(formatResolutionLabel(format360)).toBe('360p • 40.0 MB • MP4');
  });

  it('parses resolution string if width and height are absent', () => {
    const formatFromStr: YtDlpFormat = {
      format_id: 'custom',
      ext: 'mp4',
      resolution: '1920x1080',
      fileSize: 200 * 1024 * 1024,
      url: 'https://example.com/stream'
    };
    expect(formatResolutionLabel(formatFromStr)).toBe('1080p (Full HD) • 200.0 MB • MP4');

    const formatPStr: YtDlpFormat = {
      format_id: 'custom720',
      ext: 'mp4',
      resolution: '720p',
      fileSize: 100 * 1024 * 1024,
      url: 'https://example.com/stream'
    };
    expect(formatResolutionLabel(formatPStr)).toBe('720p (HD) • 100.0 MB • MP4');
  });

  it('handles unknown size and fallback resolution gracefully', () => {
    const formatAudio: YtDlpFormat = {
      format_id: '140',
      ext: 'm4a',
      resolution: 'audio only',
      fileSize: 0,
      url: 'https://example.com/audio'
    };
    expect(formatResolutionLabel(formatAudio)).toBe('audio only • Unknown Size • M4A');
  });
});

describe('resolveInitialDownloadSelection', () => {
  it('selects the first mediaFormat url and format size when mediaFormats are available', () => {
    const staged = {
      url: 'https://manifest.googlevideo.com/playlist/index.m3u8',
      fileSize: 2 * 1024 * 1024,
      mediaFormats: [
        {
          format_id: '137',
          ext: 'mp4',
          resolution: '1920x1080',
          fileSize: 1587.4 * 1024 * 1024,
          url: 'https://rr4---sn.googlevideo.com/videoplayback?itag=137'
        },
        {
          format_id: '22',
          ext: 'mp4',
          resolution: '1280x720',
          fileSize: 120 * 1024 * 1024,
          url: 'https://rr4---sn.googlevideo.com/videoplayback?itag=22'
        }
      ]
    };

    const result = resolveInitialDownloadSelection(staged);
    expect(result.selectedUrl).toBe('https://rr4---sn.googlevideo.com/videoplayback?itag=137');
    expect(result.selectedUrl).not.toBe(staged.url);
    expect(result.displaySize).toBe('1587.40 MB');
  });

  it('falls back to stagedDownload url and fileSize when mediaFormats is empty or absent', () => {
    const stagedDirect = {
      url: 'https://example.com/file.zip',
      fileSize: 50 * 1024 * 1024,
    };

    const result = resolveInitialDownloadSelection(stagedDirect);
    expect(result.selectedUrl).toBe('https://example.com/file.zip');
    expect(result.displaySize).toBe('50.00 MB');

    const stagedUnknown = {
      url: 'https://example.com/unknown.bin',
      fileSize: 0,
    };
    expect(resolveInitialDownloadSelection(stagedUnknown).displaySize).toBe('Unknown size');
  });
});

describe('mergeFormatHeaders', () => {
  it('merges format httpHeaders with case-insensitive deduplication', () => {
    const base = ['user-agent: Custom-Browser/1.0', 'Cookie: session=abc'];
    const merged = mergeFormatHeaders(base, {
      'User-Agent': 'yt-dlp-ua/2.0',
      'COOKIE': 'session=override',
      Referer: 'https://www.youtube.com/',
      Accept: '*/*',
    });

    expect(merged).toEqual([
      'user-agent: Custom-Browser/1.0',
      'Cookie: session=abc',
      'Referer: https://www.youtube.com/',
      'Accept: */*',
    ]);
    // Must not mutate base array
    expect(base).toHaveLength(2);
  });
});

describe('multi-audio selection helpers', () => {
  const format1080Multi: YtDlpFormat = {
    format_id: '137',
    ext: 'mp4',
    resolution: '1920x1080',
    videoFileSize: 500 * 1024 * 1024,
    fileSize: 545 * 1024 * 1024,
    url: 'https://video.example.com/1080.mp4',
    audioUrl: 'https://audio.example.com/hi.m4a',
    audioTracks: [
      {
        format_id: '140-hi',
        url: 'https://audio.example.com/hi.m4a',
        ext: 'm4a',
        fileSize: 25 * 1024 * 1024,
        language: 'hi',
        iso639_2: 'hin',
        label: 'Hindi',
        isDefault: true,
      },
      {
        format_id: '140-en',
        url: 'https://audio.example.com/en.m4a',
        ext: 'm4a',
        fileSize: 20 * 1024 * 1024,
        language: 'en',
        iso639_2: 'eng',
        label: 'English',
        isDefault: false,
        isDubbed: true,
      },
    ],
  };

  const format720Multi: YtDlpFormat = {
    format_id: '136',
    ext: 'mp4',
    resolution: '1280x720',
    videoFileSize: 250 * 1024 * 1024,
    fileSize: 295 * 1024 * 1024,
    url: 'https://video.example.com/720.mp4',
    audioUrl: 'https://audio.example.com/720-hi.m4a',
    audioTracks: [
      {
        format_id: '140-hi-720',
        url: 'https://audio.example.com/720-hi.m4a',
        ext: 'm4a',
        fileSize: 25 * 1024 * 1024,
        language: 'hi',
        iso639_2: 'hin',
        label: 'Hindi',
        isDefault: true,
      },
      {
        format_id: '140-en-720',
        url: 'https://audio.example.com/720-en.m4a',
        ext: 'm4a',
        fileSize: 20 * 1024 * 1024,
        language: 'en',
        iso639_2: 'eng',
        label: 'English',
        isDefault: false,
        isDubbed: true,
      },
    ],
  };

  it('defaults to selecting all audio tracks for single-track and multi-track formats', () => {
    expect(getDefaultSelectedAudioUrls(format1080Multi)).toEqual([
      'https://audio.example.com/hi.m4a',
      'https://audio.example.com/en.m4a',
    ]);
    expect(getDefaultSelectedAudioUrls(undefined)).toEqual([]);
  });

  it('computes dynamic combined byte sum from videoFileSize and selected audioTracks, with fallback for legacy mocks', () => {
    // Both tracks selected: 500 + 25 + 20 = 545 MB
    expect(
      computeFormatTotalBytes(format1080Multi, [
        'https://audio.example.com/hi.m4a',
        'https://audio.example.com/en.m4a',
      ])
    ).toBe(545 * 1024 * 1024);

    // Only Hindi selected: 500 + 25 = 525 MB
    expect(
      computeFormatTotalBytes(format1080Multi, ['https://audio.example.com/hi.m4a'])
    ).toBe(525 * 1024 * 1024);

    // Legacy format without videoFileSize falls back to format.fileSize
    const legacyFormat: YtDlpFormat = {
      format_id: '22',
      ext: 'mp4',
      resolution: '1280x720',
      fileSize: 120 * 1024 * 1024,
      url: 'https://video.example.com/22.mp4',
    };
    expect(computeFormatTotalBytes(legacyFormat, [])).toBe(120 * 1024 * 1024);
  });

  it('preserves selected audio languages when switching video resolution formats', () => {
    const nextUrls = reconcileSelectedAudioUrls(
      ['https://audio.example.com/hi.m4a'],
      format1080Multi,
      format720Multi
    );
    expect(nextUrls).toEqual(['https://audio.example.com/720-hi.m4a']);

    // Falls back to all tracks when no matching language exists in the target format
    const unrelatedFormat: YtDlpFormat = {
      ...format720Multi,
      audioTracks: [
        {
          format_id: '140-ja',
          url: 'https://audio.example.com/ja.m4a',
          ext: 'm4a',
          fileSize: 18 * 1024 * 1024,
          language: 'ja',
          iso639_2: 'jpn',
          label: 'Japanese',
          isDefault: true,
        },
      ],
    };
    expect(
      reconcileSelectedAudioUrls(['https://audio.example.com/hi.m4a'], format1080Multi, unrelatedFormat)
    ).toEqual(['https://audio.example.com/ja.m4a']);
  });
});
