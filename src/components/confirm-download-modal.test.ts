import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { StagedDownload } from '@/store/types';
import type { YtDlpFormat } from '@/lib/ytdlpClient';

const mockStoreState = vi.hoisted(() => ({
  stagedDownload: null as StagedDownload | null,
  clearStagedDownload: vi.fn(),
  addDownload: vi.fn(),
  deleteDownload: vi.fn(),
  defaultDownloadDir: '/downloads',
  autoRouteByCategory: false,
  categoryFolders: {},
  folderRules: [],
  filenameTemplate: '',
  active: [] as Record<string, unknown>[],
  completed: [] as Record<string, unknown>[],
  failed: [] as Record<string, unknown>[],
  downloadMetadata: {} as Record<string, Record<string, unknown>>,
  pendingMuxes: [] as Record<string, unknown>[],
  getUniqueFilename: vi.fn(async (n: string) => n),
}));

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (s: typeof mockStoreState) => unknown) => selector(mockStoreState),
    { getState: () => mockStoreState }
  ),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/',
}));

vi.mock('./ui/dialog', () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) => React.createElement('div', { 'data-mock-dialog': true }, children),
  DialogContent: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  DialogHeader: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  DialogTitle: ({ children }: { children?: React.ReactNode }) => React.createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: React.ReactNode }) => React.createElement('p', null, children),
  DialogFooter: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
}));

import {
  ConfirmDownloadModal,
  resolveEffectiveReplaceGid,
  formatResolutionLabel,
  resolveInitialDownloadSelection,
  mergeFormatHeaders,
  getDefaultSelectedAudioUrls,
  computeFormatTotalBytes,
  reconcileSelectedAudioUrls,
  isConfirmSubmitDisabled,
  getInitialFilename,
  buildSelectedSubtitleInputs,
  canEmbedSubtitles,
  isManifestDownloadFormat,
  syncFilenameExtension,
} from './confirm-download-modal';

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

  it('strips CR/LF/NUL characters and drops empty/whitespace-only keys and values', () => {
    const merged = mergeFormatHeaders(
      ['X-Base: val\r\nInjected: bad', '   : emptykey', 'BlankVal:   '],
      {
        'Referer': 'https://example.com/\r\nX-Evil: 1\0',
        '   ': 'ignored',
        'X-Empty': '  \r\n  ',
        'Host': 'evil.example.com',
        'X-Clean': 'ok\nvalue',
      }
    );

    expect(merged).toEqual([
      'X-Base: valInjected: bad',
      'Referer: https://example.com/X-Evil: 1',
      'X-Clean: okvalue',
    ]);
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

  it('handles videoFileSize === 0 with audioTracks without falsely reporting audio size as total video size', () => {
    const unknownVideoSizeFormat: YtDlpFormat = {
      format_id: '137',
      ext: 'mp4',
      resolution: '1920x1080',
      videoFileSize: 0,
      fileSize: 25 * 1024 * 1024,
      url: 'https://video.example.com/1080.mp4',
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
      ],
    };
    expect(computeFormatTotalBytes(unknownVideoSizeFormat, ['https://audio.example.com/hi.m4a'])).toBe(0);

    const knownTotalFallback: YtDlpFormat = {
      ...unknownVideoSizeFormat,
      fileSize: 150 * 1024 * 1024,
    };
    expect(computeFormatTotalBytes(knownTotalFallback, ['https://audio.example.com/hi.m4a'])).toBe(150 * 1024 * 1024);
  });
});

describe('ConfirmDownloadModal submission guard & format_id selection', () => {
  beforeEach(() => {
    mockStoreState.stagedDownload = null;
    mockStoreState.defaultDownloadDir = '/downloads';
  });

  it('blocks submission only while isSubmitting is true', () => {
    expect(isConfirmSubmitDisabled(true)).toBe(true);
    expect(isConfirmSubmitDisabled(false)).toBe(false);
  });

  it('renders streamlined modal with read-only checksum badge and differentiates formats sharing identical URL by format_id', () => {
    const sharedUrl = 'https://cdn.example.com/shared-video.mp4';
    mockStoreState.stagedDownload = {
      url: sharedUrl,
      sourceUrl: 'https://www.youtube.com/watch?v=abc',
      headers: [],
      filename: 'video.mp4',
      checksum: {
        algorithm: 'sha256',
        digest: 'a'.repeat(64),
        source: 'labeled',
      },
      mediaFormats: [
        {
          format_id: 'fmt-1080-mp4',
          ext: 'mp4',
          resolution: '1920x1080',
          fileSize: 100 * 1024 * 1024,
          url: sharedUrl,
        },
        {
          format_id: 'fmt-720-mkv',
          ext: 'mkv',
          resolution: '1280x720',
          fileSize: 50 * 1024 * 1024,
          url: sharedUrl,
        },
      ],
    };

    const html = renderToStaticMarkup(React.createElement(ConfirmDownloadModal));
    expect(html).not.toContain('Scanning...');
    expect(html).not.toContain('Source Page');
    expect(html).toContain('SHA256 detected');
    expect(html).toContain('value="fmt-1080-mp4"');
    expect(html).toContain('value="fmt-720-mkv"');
  });

  it('syncs initial filename extension and format switches with the selected media container', () => {
    const stagedWebmNameMp4Top: StagedDownload = {
      url: 'https://cdn.example.com/video.mp4',
      headers: [],
      filename: 'Sample.2026.Video.webm',
      mediaFormats: [
        {
          format_id: '137',
          ext: 'mp4',
          resolution: '1920x1080',
          fileSize: 410.7 * 1024 * 1024,
          url: 'https://cdn.example.com/video-1080.mp4',
        },
        {
          format_id: '248',
          ext: 'webm',
          resolution: '1920x1080',
          fileSize: 280 * 1024 * 1024,
          url: 'https://cdn.example.com/video-1080.webm',
        },
      ],
    };

    expect(getInitialFilename(stagedWebmNameMp4Top)).toBe('Sample.2026.Video.mp4');
    expect(syncFilenameExtension('Sample.2026.Video.mp4', 'webm', 'mp4')).toBe('Sample.2026.Video.webm');
    expect(syncFilenameExtension('Sample.2026.Video.webm', 'mkv', 'webm')).toBe('Sample.2026.Video.mkv');
    expect(syncFilenameExtension('My.Awesome.Video', 'mp4')).toBe('My.Awesome.Video.mp4');
    expect(syncFilenameExtension('dir/sub\\video.mp4\x00\x1f', 'webm', 'mp4')).toBe('dirsubvideo.webm');
    expect(syncFilenameExtension('video.mp4', '../evil')).toBe('video.mp4');
    expect(syncFilenameExtension('video.mp4', 'toolongextension')).toBe('video.mp4');

    mockStoreState.stagedDownload = stagedWebmNameMp4Top;
    const html = renderToStaticMarkup(React.createElement(ConfirmDownloadModal));
    expect(html).toContain('value="Sample.2026.Video.mp4"');
    expect(html).not.toContain('value="Sample.2026.Video.webm"');
  });

  it('renders collapsible subtitles section and embed toggles for HLS/DASH formats', () => {
    const subs = [
      {
        lang: 'en',
        iso639_2: 'eng',
        label: 'English',
        isAuto: false,
        ext: 'srt' as const,
        url: 'https://subs.example.com/en.srt',
      },
      {
        lang: 'es',
        iso639_2: 'spa',
        label: 'Spanish',
        isAuto: true,
        ext: 'vtt' as const,
        url: 'https://subs.example.com/es.vtt',
      },
    ];
    expect(buildSelectedSubtitleInputs(subs, ['en'])).toEqual([
      {
        url: 'https://subs.example.com/en.srt',
        lang: 'en',
        iso639_2: 'eng',
        label: 'English',
        ext: 'srt',
        isAuto: false,
      },
    ]);

    const hlsFormat: YtDlpFormat = {
      format_id: 'hls-1080',
      ext: 'mp4',
      resolution: '1920x1080',
      fileSize: 0,
      url: 'https://cdn.example.com/master.m3u8',
      streamProtocol: 'hls',
    };
    expect(isManifestDownloadFormat(hlsFormat)).toBe(true);
    expect(isManifestDownloadFormat({ ...hlsFormat, streamProtocol: 'http' })).toBe(false);
    expect(canEmbedSubtitles(hlsFormat)).toBe(true);
    expect(canEmbedSubtitles({ ...hlsFormat, streamProtocol: 'http', audioUrl: 'https://cdn.example.com/a.m4a' })).toBe(true);
    expect(canEmbedSubtitles({ ...hlsFormat, streamProtocol: 'http' })).toBe(false);

    mockStoreState.stagedDownload = {
      url: hlsFormat.url,
      headers: [],
      filename: 'stream.mp4',
      mediaFormats: [hlsFormat],
      subtitles: subs,
      hasChapters: true,
      thumbnail: 'https://img.example.com/thumb.jpg',
    };
    const html = renderToStaticMarkup(React.createElement(ConfirmDownloadModal));
    expect(html).toContain('Subtitles');
    expect(html).toContain('2 available');
    expect(html).toContain('Embed Chapters');
    expect(html).toContain('Embed Thumbnail');
  });

  it('pre-populates filename using filenameTemplate when configured', () => {
    mockStoreState.filenameTemplate = '{domain}-{category}-{name}.{ext}';
    mockStoreState.active = [];
    mockStoreState.completed = [];
    mockStoreState.failed = [];
    mockStoreState.downloadMetadata = {};
    mockStoreState.stagedDownload = {
      url: 'https://releases.ubuntu.com/ubuntu-24.04.iso',
      headers: [],
      filename: 'ubuntu-24.04.iso',
    };

    const html = renderToStaticMarkup(React.createElement(ConfirmDownloadModal));
    expect(html).toContain('value="releases.ubuntu.com-archives-ubuntu-24.04.iso"');
    mockStoreState.filenameTemplate = '';
  });

  it('renders duplicate detection warning banner with rename and replace actions', () => {
    mockStoreState.filenameTemplate = '';
    mockStoreState.active = [];
    mockStoreState.failed = [];
    mockStoreState.completed = [
      {
        gid: 'dup-1',
        status: 'complete',
        totalLength: '2048',
        completedLength: '2048',
        downloadSpeed: '0',
        dir: '/downloads',
        files: [
          {
            path: '/downloads/sample.iso',
            length: '2048',
            completedLength: '2048',
            uris: [{ status: 'used', uri: 'https://cdn.example.com/sample.iso' }],
          },
        ],
      },
    ];
    mockStoreState.downloadMetadata = {
      'dup-1': {
        downloadUrl: 'https://cdn.example.com/sample.iso',
      },
    };
    mockStoreState.stagedDownload = {
      url: 'https://cdn.example.com/sample.iso#fragment',
      headers: [],
      filename: 'sample.iso',
      fileSize: 2048,
    };

    const html = renderToStaticMarkup(React.createElement(ConfirmDownloadModal));
    expect(html).toContain('Duplicate Detected');
    expect(html).toContain('Download Anyway (Rename)');
    expect(html).toContain('Replace List Entry');
    expect(html).toContain('previous file stays on disk');

    mockStoreState.stagedDownload = {
      ...mockStoreState.stagedDownload,
      replaceGid: 'dup-1',
    };
    const replacedHtml = renderToStaticMarkup(React.createElement(ConfirmDownloadModal));
    expect(replacedHtml).not.toContain('Duplicate Detected');

    mockStoreState.completed = [];
    mockStoreState.downloadMetadata = {};
  });

  it('resolves effectiveReplaceGid only when staged or matching the active duplicate', () => {
    expect(resolveEffectiveReplaceGid('staged-1', 'other-2', 'dup-3')).toBe('staged-1');
    expect(resolveEffectiveReplaceGid(undefined, 'dup-3', 'dup-3')).toBe('dup-3');
    expect(resolveEffectiveReplaceGid(undefined, 'stale-2', 'dup-3')).toBeUndefined();
    expect(resolveEffectiveReplaceGid(undefined, 'stale-2', undefined)).toBeUndefined();
    expect(resolveEffectiveReplaceGid(undefined, null, 'dup-3')).toBeUndefined();
  });
});
