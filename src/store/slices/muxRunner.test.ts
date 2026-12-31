import { describe, it, expect } from 'vitest';
import {
  buildMuxFfmpegArgs,
  getMuxSubtitleGids,
  getMuxSubtitleTracks,
  stripMuxMetaFields,
} from './muxRunner';

describe('muxRunner subtitle support', () => {
  it('maps subtitle inputs with mov_text for MP4 output and metadata tags', () => {
    const args = buildMuxFfmpegArgs({
      vPath: '/dl/video.mp4',
      audioInputs: [{ path: '/dl/audio.m4a', language: 'eng', label: 'English', isDefault: true }],
      subtitleInputs: [{ path: '/dl/en.srt', language: 'eng', label: 'English' }],
      finalPath: '/dl/final.mp4',
    });

    expect(args).toContain('-map');
    expect(args.join(' ')).toContain('-map 0:v:0 -map 1:a:0 -map 2:s:0');
    expect(args.join(' ')).toContain('-c:s mov_text');
    expect(args.join(' ')).toContain('-metadata:s:s:0 language=eng');
    expect(args.join(' ')).toContain('-metadata:s:s:0 title=English');
  });

  it('uses srt codec for MKV output and webvtt for WebM output when embedding subtitles', () => {
    const mkvArgs = buildMuxFfmpegArgs({
      vPath: '/dl/video.mkv',
      audioInputs: [{ path: '/dl/audio.opus', isDefault: true }],
      subtitleInputs: [{ path: '/dl/es.vtt', language: 'spa', label: 'Spanish' }],
      finalPath: '/dl/final.mkv',
    });

    expect(mkvArgs.join(' ')).toContain('-c:s srt');
    expect(mkvArgs.join(' ')).toContain('-metadata:s:s:0 language=spa');

    const webmArgs = buildMuxFfmpegArgs({
      vPath: '/dl/video.webm',
      audioInputs: [{ path: '/dl/audio.opus', isDefault: true }],
      subtitleInputs: [{ path: '/dl/en.vtt', language: 'eng', label: 'English' }],
      finalPath: '/dl/final.webm',
    });

    expect(webmArgs.join(' ')).toContain('-c:s webvtt');
    expect(webmArgs.join(' ')).toContain('-metadata:s:s:0 language=eng');
  });

  it('extracts deduplicated subtitle GIDs and strips companion subtitle fields', () => {
    const mux = {
      videoGid: 'v1',
      audioGid: 'a1',
      subtitleTracks: [
        { gid: 's1', lang: 'en', language: 'eng', label: 'English', ext: 'srt' as const },
        { gid: 's1', lang: 'en', language: 'eng', label: 'English', ext: 'srt' as const },
        { gid: 's2', lang: 'es', language: 'spa', label: 'Spanish', ext: 'vtt' as const },
      ],
      finalFilename: 'out.mp4',
      status: 'waiting' as const,
    };

    expect(getMuxSubtitleTracks(mux)).toHaveLength(3);
    expect(getMuxSubtitleGids(mux)).toEqual(['s1', 's2']);

    const stripped = stripMuxMetaFields({
      totalLength: '10',
      completedLength: '10',
      companionSubtitleTracks: mux.subtitleTracks,
      isCompanionSubtitle: true,
    });
    expect(stripped.companionSubtitleTracks).toBeUndefined();
    expect(stripped.isCompanionSubtitle).toBeUndefined();
  });
});
