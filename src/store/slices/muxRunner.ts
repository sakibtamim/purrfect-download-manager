import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toIso639_2 } from '@/lib/audioLanguages';
import { isTauri } from '@/lib/platform';
import { createId } from '@/lib/utils';

export interface MuxTrackDescriptor {
  gid: string;
  language?: string;
  label?: string;
  isDefault?: boolean;
}

export interface MuxSubtitleTrackDescriptor {
  gid: string;
  lang: string;
  language?: string;
  label?: string;
  ext: 'vtt' | 'srt';
}

export interface MuxTaskDescriptor {
  videoGid: string;
  audioGid: string;
  audioTracks?: MuxTrackDescriptor[];
  subtitleTracks?: MuxSubtitleTrackDescriptor[];
  finalFilename: string;
  status: 'waiting' | 'muxing' | 'error';
  progress?: number;
}

import type { CompletionOptions } from '../types';

export interface CachedMeta {
  engine?: 'aria2' | 'ytdlp';
  formatId?: string;
  subtitleLangs?: string[];
  includeAutoSubs?: boolean;
  embedSubs?: boolean;
  embedChapters?: boolean;
  embedThumbnail?: boolean;
  outputDir?: string;
  filename?: string;
  downloadSpeed?: string;
  totalLength: string;
  completedLength: string;
  addedAt?: number;
  sourceUrl?: string;
  downloadUrl?: string;
  headers?: string[];
  isCorrupted?: boolean;
  fileCorrupt?: boolean;
  title?: string;
  path?: string;
  dir?: string;
  status?: string;
  fileMissing?: boolean;
  maxDownloadLimit?: string;
  completionOptions?: CompletionOptions;
  completionActionsRan?: boolean;
  companionGid?: string;
  companionAudioGid?: string;
  companionAudioTracks?: MuxTrackDescriptor[];
  companionSubtitleTracks?: MuxSubtitleTrackDescriptor[];
  companionVideoGid?: string;
  isCompanionAudio?: boolean;
  isCompanionSubtitle?: boolean;
  audioLanguage?: string;
  audioLabel?: string;
  isDefaultAudio?: boolean;
  muxFinalFilename?: string;
  files?: { path: string; length: string; completedLength: string; uris: { status: string; uri: string }[] }[];
}

export interface MuxFfmpegAudioInput {
  path: string;
  language?: string;
  label?: string;
  isDefault?: boolean;
}

export interface MuxFfmpegSubtitleInput {
  path: string;
  language?: string;
  label?: string;
}

export interface FfmpegProgressEvent {
  taskId: string;
  line: string;
}

function sanitizeTrackLabel(label?: string): string {
  if (!label || typeof label !== 'string') return '';
  return label.replace(/[\r\n\0]/g, '').trim();
}

/**
 * Returns the ordered audio track metadata list for a pending mux, falling back to legacy single audioGid.
 */
export function getMuxAudioTracks(mux: MuxTaskDescriptor): MuxTrackDescriptor[] {
  if (mux.audioTracks && mux.audioTracks.length > 0) {
    return mux.audioTracks;
  }
  return mux.audioGid ? [{ gid: mux.audioGid, isDefault: true }] : [];
}

/**
 * Returns deduplicated ordered companion audio GIDs for a pending mux.
 */
export function getMuxAudioGids(mux: MuxTaskDescriptor): string[] {
  const seen = new Set<string>();
  const gids: string[] = [];
  for (const track of getMuxAudioTracks(mux)) {
    if (track.gid && !seen.has(track.gid)) {
      seen.add(track.gid);
      gids.push(track.gid);
    }
  }
  if (mux.audioGid && !seen.has(mux.audioGid)) {
    seen.add(mux.audioGid);
    gids.push(mux.audioGid);
  }
  return gids;
}

/**
 * Returns the ordered subtitle track metadata list for a pending mux.
 */
export function getMuxSubtitleTracks(mux: MuxTaskDescriptor): MuxSubtitleTrackDescriptor[] {
  return mux.subtitleTracks && mux.subtitleTracks.length > 0 ? mux.subtitleTracks : [];
}

/**
 * Returns deduplicated ordered companion subtitle GIDs for a pending mux.
 */
export function getMuxSubtitleGids(mux: MuxTaskDescriptor): string[] {
  const seen = new Set<string>();
  const gids: string[] = [];
  for (const track of getMuxSubtitleTracks(mux)) {
    if (track.gid && !seen.has(track.gid)) {
      seen.add(track.gid);
      gids.push(track.gid);
    }
  }
  return gids;
}

/**
 * Builds FFmpeg arguments for lossless stream-copy muxing with optional ISO-639-2/T language
 * tags, titles, and default track dispositions across 1..N companion audio streams and
 * optional embedded subtitle streams.
 */
export function buildMuxFfmpegArgs(params: {
  vPath: string;
  audioInputs: MuxFfmpegAudioInput[];
  subtitleInputs?: MuxFfmpegSubtitleInput[];
  finalPath: string;
}): string[] {
  const { vPath, audioInputs, subtitleInputs = [], finalPath } = params;
  const args = [
    '-nostdin',
    '-nostats',
    '-loglevel', 'error',
    '-y',
    '-progress', 'pipe:1',
    '-i', vPath,
  ];

  for (const input of audioInputs) {
    args.push('-i', input.path);
  }
  for (const sub of subtitleInputs) {
    args.push('-i', sub.path);
  }

  const hasExplicitMeta =
    audioInputs.length > 1 ||
    audioInputs.some((a) => {
      const iso = a.language ? toIso639_2(a.language) : 'und';
      return iso !== 'und' || Boolean(sanitizeTrackLabel(a.label));
    });

  if (!hasExplicitMeta && subtitleInputs.length === 0) {
    args.push('-c:v', 'copy', '-c:a', 'copy', finalPath);
    return args;
  }

  args.push('-map', '0:v:0');
  for (let idx = 0; idx < audioInputs.length; idx++) {
    args.push('-map', `${idx + 1}:a:0`);
  }
  const subOffset = 1 + audioInputs.length;
  for (let idx = 0; idx < subtitleInputs.length; idx++) {
    args.push('-map', `${subOffset + idx}:s:0`);
  }

  args.push('-c:v', 'copy', '-c:a', 'copy');

  if (subtitleInputs.length > 0) {
    const extMatch = finalPath.toLowerCase().match(/\.([a-z0-9]+)$/);
    const ext = extMatch ? extMatch[1] : '';
    const subCodec = ext === 'mp4' || ext === 'm4v' ? 'mov_text' : ext === 'webm' ? 'webvtt' : 'srt';
    args.push('-c:s', subCodec);
  }

  const foundDefaultIdx = audioInputs.findIndex((a) => a.isDefault);
  const defaultIdx = foundDefaultIdx >= 0 ? foundDefaultIdx : 0;

  for (let idx = 0; idx < audioInputs.length; idx++) {
    const input = audioInputs[idx];
    args.push(`-disposition:a:${idx}`, idx === defaultIdx ? 'default' : '0');
    const iso = toIso639_2(input.language);
    if (iso !== 'und') {
      args.push(`-metadata:s:a:${idx}`, `language=${iso}`);
    }
    const trimmedLabel = sanitizeTrackLabel(input.label);
    if (trimmedLabel) {
      args.push(`-metadata:s:a:${idx}`, `title=${trimmedLabel}`);
    }
  }

  for (let idx = 0; idx < subtitleInputs.length; idx++) {
    const sub = subtitleInputs[idx];
    const iso = toIso639_2(sub.language);
    if (iso !== 'und') {
      args.push(`-metadata:s:s:${idx}`, `language=${iso}`);
    }
    const trimmedLabel = sanitizeTrackLabel(sub.label);
    if (trimmedLabel) {
      args.push(`-metadata:s:s:${idx}`, `title=${trimmedLabel}`);
    }
  }

  args.push(finalPath);
  return args;
}

/**
 * Removes mux-specific companion fields from a cached metadata record.
 */
export function stripMuxMetaFields(cached: CachedMeta): CachedMeta {
  const next: CachedMeta = { ...cached };
  delete next.companionAudioGid;
  delete next.companionAudioTracks;
  delete next.companionSubtitleTracks;
  delete next.companionVideoGid;
  delete next.isCompanionAudio;
  delete next.isCompanionSubtitle;
  delete next.companionGid;
  delete next.muxFinalFilename;
  delete next.audioLanguage;
  delete next.audioLabel;
  delete next.isDefaultAudio;
  return next;
}

/**
 * Deletes intermediate mux component files and their companion .aria2 control files.
 */
export function deleteMuxArtifactPaths(paths: string[], customDir: string | undefined, onErrorLog?: string): void {
  if (!isTauri()) return;
  for (const p of paths) {
    invoke('delete_downloaded_file', { path: p, customDir }).catch(
      onErrorLog ? (err) => console.warn(onErrorLog, err) : console.error
    );
    invoke('delete_downloaded_file', { path: `${p}.aria2`, customDir }).catch(
      onErrorLog
        ? (err) => console.warn(onErrorLog, err)
        : (err) => console.warn('Failed to delete mux .aria2 artifact:', err)
    );
  }
}

export const MUX_PROGRESS_FLUSH_INTERVAL_MS = 250;

export function createMuxProgressThrottler(
  onFlush: (pct: number) => void,
  intervalMs = MUX_PROGRESS_FLUSH_INTERVAL_MS,
  nowFn: () => number = () => Date.now()
): (pct: number) => void {
  let lastReportedPct = -1;
  let lastFlushMs = 0;

  return (pct: number) => {
    if (pct === lastReportedPct) return;
    const now = nowFn();
    if (lastFlushMs !== 0 && now - lastFlushMs < intervalMs) {
      return;
    }
    lastReportedPct = pct;
    lastFlushMs = now;
    onFlush(pct);
  };
}

function createMuxTaskId(): string {
  return createId('mux');
}

/**
 * Invokes the Rust `ffmpeg_mux` command while streaming progress from `ffmpeg-progress` events
 * filtered by a per-invocation taskId, cleaning up the event listener deterministically.
 */
export async function runFfmpegMux(params: {
  vPath: string;
  audioInputs: MuxFfmpegAudioInput[];
  subtitleInputs?: MuxFfmpegSubtitleInput[];
  finalPath: string;
  sourceUrl?: string;
  referrerUrl?: string;
  totalBytesToMux: number;
  onProgress?: (pct: number) => void;
}): Promise<{ code: number }> {
  const taskId = createMuxTaskId();
  const normalizedAudioInputs = params.audioInputs.map((input) => {
    const iso = toIso639_2(input.language);
    const cleanLabel = sanitizeTrackLabel(input.label);
    return {
      path: input.path,
      ...(iso !== 'und' ? { language: iso } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      isDefault: Boolean(input.isDefault),
    };
  });
  const normalizedSubtitleInputs = params.subtitleInputs?.map((sub) => {
    const iso = toIso639_2(sub.language);
    const cleanLabel = sanitizeTrackLabel(sub.label);
    return {
      path: sub.path,
      ...(iso !== 'und' ? { language: iso } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
  });

  const emitProgress = params.onProgress
    ? createMuxProgressThrottler(params.onProgress)
    : undefined;

  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<FfmpegProgressEvent>('ffmpeg-progress', (event) => {
      if (event.payload?.taskId !== taskId) return;
      const line = event.payload.line;
      if (typeof line !== 'string') return;
      const match = line.match(/total_size=(\d+)/);
      if (match) {
        const currentBytes = parseInt(match[1], 10);
        if (!isNaN(currentBytes) && currentBytes > 0 && params.totalBytesToMux > 0) {
          const pct = Math.min(99, Math.max(0, Math.round((currentBytes / params.totalBytesToMux) * 100)));
          emitProgress?.(pct);
        }
      }
    });

    const code = await invoke<number>('ffmpeg_mux', {
      taskId,
      vPath: params.vPath,
      audioInputs: normalizedAudioInputs,
      ...(normalizedSubtitleInputs && normalizedSubtitleInputs.length > 0
        ? { subtitleInputs: normalizedSubtitleInputs }
        : {}),
      finalPath: params.finalPath,
      ...(params.sourceUrl ? { sourceUrl: params.sourceUrl } : {}),
      ...(params.referrerUrl ? { referrerUrl: params.referrerUrl } : {}),
    });

    return { code: typeof code === 'number' ? code : 1 };
  } finally {
    if (unlisten) {
      unlisten();
    }
  }
}
