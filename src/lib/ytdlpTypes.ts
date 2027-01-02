export type StreamProtocol = 'http' | 'hls' | 'dash';

export interface YtDlpAudioTrack {
  format_id: string;
  url: string;
  ext: string;
  acodec?: string;
  abr?: number;
  fileSize: number;
  language: string;           // Normalized base code (e.g., 'hi', 'en', 'und')
  iso639_2: string;           // 3-letter ISO-639-2/T code (e.g., 'hin', 'eng', 'und')
  label: string;              // Human-readable name (e.g., 'Hindi', 'English')
  isDefault: boolean;         // Winning primary/original track
  isDubbed?: boolean;
  formatNote?: string;
  languagePreference?: number;
}

export interface YtDlpFormat {
  format_id: string;
  ext: string;
  resolution: string;
  fileSize: number;
  videoFileSize?: number;     // Video-only byte size for dynamic track-toggle math
  url: string;
  audioUrl?: string;          // Backward-compatible primary audio URL
  audioTracks?: YtDlpAudioTrack[];
  width?: number;
  height?: number;
  httpHeaders?: Record<string, string>;
  streamProtocol?: StreamProtocol;
}

export interface YtDlpSubtitleTrack {
  lang: string;               // Safe language tag (e.g., 'en', 'en-US', 'es')
  iso639_2: string;           // 3-letter ISO-639-2/T code (e.g., 'eng', 'spa', 'und')
  label: string;              // Human-readable name (e.g., 'English', 'Unknown Language')
  isAuto: boolean;
  ext: 'vtt' | 'srt';
  url: string;
}

export interface YtDlpVideoInfo {
  title: string;
  thumbnail: string;
  url: string;      // Direct stream URL
  fileSize: number;
  duration: number;
  ext: string;
  formats: YtDlpFormat[];
  subtitles?: YtDlpSubtitleTrack[];
  hasChapters?: boolean;
}

export interface RawFormat {
  url?: string;
  protocol?: string;
  filesize?: number;
  filesize_approx?: number;
  ext?: string;
  acodec?: string;
  vcodec?: string;
  abr?: number;
  vbr?: number;
  tbr?: number;
  format_id?: string;
  resolution?: string;
  format_note?: string;
  language?: string;
  language_preference?: number;
  width?: number;
  height?: number;
  http_headers?: Record<string, string>;
}

export interface ParsedYtdlpProgress {
  downloadedBytes?: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
  percent?: number;
}

export interface DownloadMediaStreamProgress {
  taskId?: string;
  line?: string;
  progress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  speedBytesPerSec?: number;
}

export interface DownloadMediaStreamOptions {
  taskId?: string;
  url: string;
  outputDir?: string;
  filename?: string;
  formatId?: string;
  rangeProxyTarget?: string;
  headers?: string[] | Record<string, string>;
  cookies?: string;
  userAgent?: string;
  referrer?: string;
  subtitleLangs?: string[];
  includeAutoSubs?: boolean;
  embedSubs?: boolean;
  embedChapters?: boolean;
  embedThumbnail?: boolean;
  onProgress?: (payload: DownloadMediaStreamProgress) => void;
}

export interface ExtractVideoInfoOptions {
  headers?: string[] | Record<string, string>;
  cookies?: string;
  userAgent?: string;
  referrer?: string;
}

export interface YtDlpPlaylistEntry {
  id: string;
  title: string;
  url: string;
  duration?: number;
  thumbnail?: string;
}

export interface YtDlpPlaylistInfo {
  title: string;
  entries: YtDlpPlaylistEntry[];
  truncated: boolean;
}

export interface ExtractPlaylistInfoOptions {
  maxItems?: number;
  cookies?: string;
  userAgent?: string;
  referer?: string;
}

export const MAX_COOKIES_LENGTH = 32 * 1024;
export const MAX_HEADER_FIELD_LENGTH = 1024;
export const DEFAULT_PLAYLIST_MAX_ITEMS = 50;
export const MAX_PLAYLIST_MAX_ITEMS = 200;
