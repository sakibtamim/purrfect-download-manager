import { describe, it, expect } from 'vitest';
import type { YtDlpVideoInfo } from '@/lib/ytdlpClient';
import {
  buildPlaylistItemFilename,
  selectFormatForPreset,
  runWithConcurrency,
} from './playlist-download-modal';

const sampleVideoInfo: YtDlpVideoInfo = {
  title: 'Sample Video',
  thumbnail: '',
  url: 'https://cdn.example.com/1080.mp4',
  fileSize: 500,
  duration: 120,
  ext: 'mp4',
  formats: [
    {
      format_id: 'hls-2160',
      ext: 'mp4',
      resolution: '2160p',
      width: 3840,
      height: 2160,
      fileSize: 2000,
      url: 'https://cdn.example.com/2160.m3u8',
      streamProtocol: 'hls',
    },
    {
      format_id: 'http-1080',
      ext: 'mp4',
      resolution: '1080p',
      width: 1920,
      height: 1080,
      fileSize: 500,
      url: 'https://cdn.example.com/1080.mp4',
      streamProtocol: 'http',
      audioUrl: 'https://cdn.example.com/audio.m4a',
      audioTracks: [
        {
          format_id: '140',
          ext: 'm4a',
          url: 'https://cdn.example.com/audio.m4a',
          fileSize: 50,
          language: 'en',
          iso639_2: 'eng',
          label: 'English',
          abr: 128,
          isDefault: true,
          isDubbed: false,
        },
      ],
    },
    {
      format_id: 'http-720',
      ext: 'mp4',
      resolution: '720p',
      width: 1280,
      height: 720,
      fileSize: 250,
      url: 'https://cdn.example.com/720.mp4',
      streamProtocol: 'http',
    },
  ],
};

describe('selectFormatForPreset', () => {
  it('prefers direct HTTP over higher-resolution HLS/DASH streams', () => {
    const best = selectFormatForPreset(sampleVideoInfo, 'best');
    expect(best?.formatId).toBe('http-1080');
    expect(best?.streamProtocol).toBe('http');
  });

  it('caps height at 1080p and 720p for corresponding presets', () => {
    expect(selectFormatForPreset(sampleVideoInfo, '1080p')?.formatId).toBe('http-1080');
    expect(selectFormatForPreset(sampleVideoInfo, '720p')?.formatId).toBe('http-720');
  });

  it('selects audio track for audio preset', () => {
    const audio = selectFormatForPreset(sampleVideoInfo, 'audio');
    expect(audio?.url).toBe('https://cdn.example.com/audio.m4a');
    expect(audio?.ext).toBe('m4a');
    expect(audio?.formatId).toBe('140');
  });

  it('returns null for audio preset when formats exist without audio streams', () => {
    const videoOnly: YtDlpVideoInfo = {
      ...sampleVideoInfo,
      formats: [sampleVideoInfo.formats[0]],
    };
    expect(selectFormatForPreset(videoOnly, 'audio')).toBeNull();
  });

  it('falls back to info.url for audio preset only when formats array is empty', () => {
    const audioOnly: YtDlpVideoInfo = {
      ...sampleVideoInfo,
      url: 'https://cdn.example.com/only-audio.m4a',
      ext: 'm4a',
      formats: [],
    };
    const chosen = selectFormatForPreset(audioOnly, 'audio');
    expect(chosen?.url).toBe('https://cdn.example.com/only-audio.m4a');
    expect(chosen?.ext).toBe('m4a');
  });

  it('falls back to HLS/DASH when no direct HTTP formats exist', () => {
    const hlsOnly: YtDlpVideoInfo = {
      ...sampleVideoInfo,
      formats: [sampleVideoInfo.formats[0]],
    };
    const chosen = selectFormatForPreset(hlsOnly, 'best');
    expect(chosen?.formatId).toBe('hls-2160');
    expect(chosen?.streamProtocol).toBe('hls');
  });
});

describe('buildPlaylistItemFilename', () => {
  it('appends extension to dot-containing titles without doubling matching extensions', () => {
    expect(buildPlaylistItemFilename('1. Intro', 'mp4')).toBe('1. Intro.mp4');
    expect(buildPlaylistItemFilename('Node.js Guide', 'm4a')).toBe('Node.js Guide.m4a');
    expect(buildPlaylistItemFilename('Episode.01.MP4', 'mp4')).toBe('Episode.01.MP4');
  });
});

describe('runWithConcurrency', () => {
  it('never exceeds the specified concurrency limit and processes all items', async () => {
    let active = 0;
    let peak = 0;
    const processed: number[] = [];

    await runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      processed.push(item);
      active -= 1;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
    expect(processed.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('stops launching new items when shouldStop returns true', async () => {
    let stop = false;
    const started: number[] = [];

    await runWithConcurrency(
      [1, 2, 3, 4, 5],
      1,
      async (item) => {
        started.push(item);
        if (item === 2) stop = true;
      },
      () => stop
    );

    expect(started).toEqual([1, 2]);
  });
});
