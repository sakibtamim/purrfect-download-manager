import type { StateCreator } from 'zustand';
import type { Aria2Download } from '@/lib/aria2Client';
import type { DetectedChecksum } from '@/lib/utils';
import type {
  AddDownloadOptions,
  AudioDownloadInput,
  DownloadMetadata,
  DownloadState,
  StagedDownload,
} from '../types';
import {
  type CachedMeta,
  type MuxFfmpegAudioInput,
  type MuxFfmpegSubtitleInput,
  getMuxAudioTracks,
  getMuxAudioGids,
  getMuxSubtitleTracks,
  getMuxSubtitleGids,
  buildMuxFfmpegArgs,
} from './muxRunner';
import { isGooglevideoUrl } from './rangeProxyHelpers';
import {
  BINARY_MEDIA_EXTENSIONS,
  getMetaStore,
  _resetMetaStoreForTesting,
  type DownloadSliceContext,
} from './download/runtimeState';
import {
  createResolveUniqueFilename,
  createStageActions,
} from './download/stagingAndFilenames';
import { createFetchDownloadsController } from './download/fetchDownloadsAction';
import { createAddDownloadAction } from './download/addDownloadAction';
import { createDownloadControlActions } from './download/downloadControlActions';
import { createDownloadRemovalActions } from './download/downloadRemovalActions';

export type { CachedMeta, MuxFfmpegAudioInput, MuxFfmpegSubtitleInput };
export {
  getMuxAudioTracks,
  getMuxAudioGids,
  getMuxSubtitleTracks,
  getMuxSubtitleGids,
  buildMuxFfmpegArgs,
  isGooglevideoUrl,
  BINARY_MEDIA_EXTENSIONS,
  getMetaStore,
  _resetMetaStoreForTesting,
};

export type EngineStatus = 'connected' | 'connecting' | 'disconnected' | 'error';

export interface DownloadDataSlice {
  active: Aria2Download[];
  completed: Aria2Download[];
  failed: Aria2Download[];
  globalSpeed: string;
  stagedDownload: StagedDownload | null;
  downloadMetadata: Record<string, DownloadMetadata>;
  engineStatus: EngineStatus;
  engineError: string | null;

  setEngineStatus: (status: EngineStatus, error?: string | null) => void;
  stageDownload: (download: StagedDownload) => Promise<void>;
  clearStagedDownload: () => void | Promise<void>;
  fetchDownloads: () => Promise<void>;
  addDownload: (
    url: string,
    headers?: string[],
    dir?: string,
    filename?: string,
    audioUrl?: string,
    checksum?: DetectedChecksum | string,
    sourceUrl?: string,
    fileSize?: number,
    audioTracks?: AudioDownloadInput[],
    addOptions?: AddDownloadOptions
  ) => Promise<void>;
  pauseDownload: (gid: string) => Promise<void>;
  resumeDownload: (gid: string) => Promise<void>;
  cancelDownload: (gid: string) => Promise<void>;
  deleteDownload: (gid: string, removeLocalFile: boolean) => Promise<void>;
  pauseAllDownloads: () => Promise<void>;
  resumeAllDownloads: () => Promise<void>;
  clearCompletedDownloads: () => Promise<void>;
  redownload: (gid: string) => Promise<void>;
  refreshDownloadAddress: (
    gid: string,
    newUrl: string,
    extraHeaders?: string[]
  ) => Promise<string>;
  setSpeedLimit: (bytesPerSecond: string) => Promise<void>;
  setDownloadSpeedLimit: (gid: string, bytesPerSecond: string) => Promise<void>;
  moveDownloadPosition: (
    gid: string,
    pos: number,
    how: 'POS_SET' | 'POS_CUR' | 'POS_END'
  ) => Promise<number>;
  getUniqueFilename: (name: string, dir?: string) => Promise<string>;
}

export const createDownloadSlice: StateCreator<DownloadState, [], [], DownloadDataSlice> = (
  set,
  get
) => {
  const reservedFilenames = new Set<string>();
  const resolveUniqueFilename = createResolveUniqueFilename(get, reservedFilenames);
  const fetchController = createFetchDownloadsController();

  const ctx: DownloadSliceContext = {
    set,
    get,
    bumpMutationGeneration: fetchController.bumpMutationGeneration,
    getFetchGeneration: fetchController.getFetchGeneration,
    reservedFilenames,
    resolveUniqueFilename,
  };

  const { stageDownload, clearStagedDownload } = createStageActions(set, get);
  const fetchDownloads = fetchController.createFetchDownloads(ctx);
  const addDownload = createAddDownloadAction(ctx);
  const {
    pauseDownload,
    resumeDownload,
    pauseAllDownloads,
    resumeAllDownloads,
    redownload,
    refreshDownloadAddress,
    setSpeedLimit,
    setDownloadSpeedLimit,
    moveDownloadPosition,
  } = createDownloadControlActions(ctx);
  const { cancelDownload, deleteDownload, clearCompletedDownloads } =
    createDownloadRemovalActions(ctx);

  return {
    active: [],
    completed: [],
    failed: [],
    globalSpeed: '0',
    stagedDownload: null,
    downloadMetadata: {},
    engineStatus: 'connecting',
    engineError: null,

    setEngineStatus: (status, error) => {
      set({
        engineStatus: status,
        engineError: error ?? null,
      });
    },

    stageDownload,
    clearStagedDownload,
    fetchDownloads,
    addDownload,
    pauseDownload,
    resumeDownload,
    cancelDownload,
    deleteDownload,
    pauseAllDownloads,
    resumeAllDownloads,
    clearCompletedDownloads,
    redownload,
    refreshDownloadAddress,
    setSpeedLimit,
    setDownloadSpeedLimit,
    moveDownloadPosition,

    getUniqueFilename: async (name: string, dir?: string): Promise<string> => {
      const { uniqueName } = await resolveUniqueFilename(name, dir, false);
      return uniqueName;
    },
  };
};
