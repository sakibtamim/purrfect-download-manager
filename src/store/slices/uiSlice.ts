import type { StateCreator } from 'zustand';
import { clearWindowAlwaysOnTop, raiseAndNotifyWindow } from '@/lib/windowAttention';
import type { YtDlpPlaylistInfo } from '@/lib/ytdlpClient';
import type { BatchDownloadPayload, DownloadState } from '../types';

export type ViewMode = 'table' | 'cards';

export type PostQueueAction = 'none' | 'notify' | 'quit' | 'sleep' | 'shutdown';
export type PostQueueCountdownAction = Exclude<PostQueueAction, 'none' | 'notify'>;

export interface PostQueueSnapshot {
  postQueueAction: PostQueueAction;
  postQueueArmed: boolean;
  postQueueSawError: boolean;
  pendingPostQueueAction: PostQueueCountdownAction | null;
}

export interface PostQueueEvalInput extends PostQueueSnapshot {
  wasInitialFetch: boolean;
  activeCount: number;
  nonErrorPendingMuxCount: number;
  sawNewError: boolean;
}

export interface PostQueueEvalResult {
  patch: Partial<PostQueueSnapshot>;
  triggerNotify?: { title: string; body: string };
}

export function evaluatePostQueueTransition(input: PostQueueEvalInput): PostQueueEvalResult {
  const {
    postQueueAction,
    postQueueArmed,
    postQueueSawError,
    pendingPostQueueAction,
    wasInitialFetch,
    activeCount,
    nonErrorPendingMuxCount,
    sawNewError,
  } = input;

  const patch: Partial<PostQueueSnapshot> = {};

  if (pendingPostQueueAction !== null && (activeCount > 0 || nonErrorPendingMuxCount > 0)) {
    patch.pendingPostQueueAction = null;
  }

  if (wasInitialFetch) {
    return { patch };
  }

  const hasWork = activeCount > 0 || nonErrorPendingMuxCount > 0;

  if (postQueueAction === 'none') {
    if (postQueueArmed) {
      patch.postQueueArmed = false;
    }
    if (postQueueSawError) {
      patch.postQueueSawError = false;
    }
    return { patch };
  }

  if (!postQueueArmed) {
    if (hasWork) {
      patch.postQueueArmed = true;
      patch.postQueueSawError = sawNewError;
    }
    return { patch };
  }

  const nextSawError = postQueueSawError || sawNewError;
  if (hasWork) {
    if (nextSawError !== postQueueSawError) {
      patch.postQueueSawError = nextSawError;
    }
    return { patch };
  }

  patch.postQueueArmed = false;
  patch.postQueueSawError = false;
  patch.postQueueAction = 'none';

  if (postQueueAction === 'notify') {
    return {
      patch,
      triggerNotify: {
        title: 'Queue Complete',
        body: nextSawError
          ? 'All downloads finished, but one or more failed.'
          : 'All queued downloads have finished.',
      },
    };
  }

  if (nextSawError && (postQueueAction === 'sleep' || postQueueAction === 'shutdown')) {
    return {
      patch,
      triggerNotify: {
        title: 'Post-Queue Action Skipped',
        body: `Skipped ${postQueueAction} because one or more downloads failed.`,
      },
    };
  }

  patch.pendingPostQueueAction = postQueueAction;
  return { patch };
}

export interface UISlice extends PostQueueSnapshot {
  isPlayfulMode: boolean;
  selectedDownloadId: string | null;
  viewMode: ViewMode;
  isAddDownloadOpen: boolean;
  isCommandPaletteOpen: boolean;
  deleteRequestGid: string | null;
  isClearCompletedOpen: boolean;
  stagedBatch: BatchDownloadPayload | null;
  stagedPlaylist: YtDlpPlaylistInfo | null;
  togglePlayfulMode: () => void;
  setSelectedDownload: (gid: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setAddDownloadOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  requestDeleteDownload: (gid: string) => void;
  clearDeleteRequest: () => void;
  setClearCompletedOpen: (open: boolean) => void;
  stageBatch: (payload: BatchDownloadPayload) => void | Promise<void>;
  clearStagedBatch: () => void | Promise<void>;
  stagePlaylist: (payload: YtDlpPlaylistInfo) => void;
  clearStagedPlaylist: () => void;
  setPostQueueAction: (action: PostQueueAction) => void;
  setPostQueueState: (patch: Partial<PostQueueSnapshot>) => void;
  cancelPostQueueCountdown: () => void;
  clearPostQueueAction: () => void;
}

export const createUISlice: StateCreator<DownloadState, [], [], UISlice> = (set, get) => ({
  isPlayfulMode: false,
  selectedDownloadId: null,
  viewMode: 'table',
  isAddDownloadOpen: false,
  isCommandPaletteOpen: false,
  deleteRequestGid: null,
  isClearCompletedOpen: false,
  stagedBatch: null,
  stagedPlaylist: null,
  postQueueAction: 'none',
  postQueueArmed: false,
  postQueueSawError: false,
  pendingPostQueueAction: null,
  togglePlayfulMode: () => set((state) => ({ isPlayfulMode: !state.isPlayfulMode })),
  setSelectedDownload: (gid) =>
    set((state) => ({
      selectedDownloadId: gid,
      deleteRequestGid: state.deleteRequestGid === gid ? state.deleteRequestGid : null,
    })),
  setViewMode: (mode) => set({ viewMode: mode }),
  setAddDownloadOpen: (open) => set({ isAddDownloadOpen: open }),
  setCommandPaletteOpen: (open) => set({ isCommandPaletteOpen: open }),
  requestDeleteDownload: (gid) => set({ deleteRequestGid: gid }),
  clearDeleteRequest: () => set({ deleteRequestGid: null }),
  setClearCompletedOpen: (open) => set({ isClearCompletedOpen: open }),
  stageBatch: (payload) => {
    set({ stagedBatch: payload });
    return raiseAndNotifyWindow({
      title: 'New Batch Download Ready',
      body: `${payload.urls.length} link(s) require your confirmation.`,
    });
  },
  clearStagedBatch: () => {
    set({ stagedBatch: null });
    if (get().stagedDownload) {
      return;
    }
    return clearWindowAlwaysOnTop();
  },
  stagePlaylist: (payload) => set({ stagedPlaylist: payload }),
  clearStagedPlaylist: () => set({ stagedPlaylist: null }),
  setPostQueueAction: (action) =>
    set({
      postQueueAction: action,
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: null,
    }),
  setPostQueueState: (patch) => set(patch),
  cancelPostQueueCountdown: () => set({ pendingPostQueueAction: null }),
  clearPostQueueAction: () =>
    set({
      postQueueAction: 'none',
      postQueueArmed: false,
      postQueueSawError: false,
      pendingPostQueueAction: null,
    }),
});
