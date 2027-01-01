import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ytdlpClient, extractPlaylistInfo, groupAudioTracksByLanguage, RawFormat } from './ytdlpClient';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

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
