import type { YtDlpFormat } from '@/lib/ytdlpClient';
import type { DetectedChecksum } from '@/lib/utils';
import type { UISlice, ViewMode } from './slices/uiSlice';
import type { SettingsSlice } from './slices/settingsSlice';
import type { MuxSlice } from './slices/muxSlice';
import type { DownloadDataSlice, EngineStatus } from './slices/downloadSlice';

export type { ViewMode, EngineStatus };

export interface StagedDownload {
  url: string;
  sourceUrl?: string;
  headers: string[];
  filename?: string;
  fileSize?: number;
  mediaFormats?: YtDlpFormat[];
  checksum?: DetectedChecksum;
  /**
   * When set (e.g. redownloading a YouTube/stream item), the previous entry is deleted
   * only after the user confirms the replacement download.
   */
  replaceGid?: string;
}

export interface MuxAudioTrackMeta {
  gid: string;
  language?: string;   // ISO-639-2/T code (e.g., 'hin', 'eng')
  label?: string;      // Human-readable title (e.g., 'Hindi', 'English')
  isDefault?: boolean;
}

export interface AudioDownloadInput {
  url: string;
  ext?: string;
  language?: string;   // ISO-639-2/T or normalized base code
  label?: string;
  isDefault?: boolean;
}

export interface PendingMux {
  videoGid: string;
  audioGid: string;                 // Primary audio GID (backward-compatible)
  audioTracks?: MuxAudioTrackMeta[]; // Ordered 1..N audio tracks
  finalFilename: string;
  status: 'waiting' | 'muxing' | 'error';
  progress?: number;
}

export interface CompletionOptions {
  notifyOnComplete?: boolean;
  openFileOnComplete?: boolean;
  revealInFolderOnComplete?: boolean;
}

export interface BatchDownloadItem {
  url: string;
  filename?: string;
  cookies?: string;
}

export interface BatchDownloadPayload {
  urls: BatchDownloadItem[];
  referrer?: string;
  cookies?: string;
  userAgent?: string;
  pageUrl?: string;
}

export interface DownloadMetadata {
  sourceUrl?: string;
  title?: string;
  downloadUrl?: string;
  maxDownloadLimit?: string;
  completionOptions?: CompletionOptions;
}

export type SettingsState = SettingsSlice;

export type DownloadState = UISlice & SettingsSlice & MuxSlice & DownloadDataSlice;
