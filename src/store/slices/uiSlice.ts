import type { StateCreator } from 'zustand';
import type { BatchDownloadPayload, DownloadState } from '../types';

export type ViewMode = 'table' | 'cards';

export interface UISlice {
  isPlayfulMode: boolean;
  selectedDownloadId: string | null;
  viewMode: ViewMode;
  isAddDownloadOpen: boolean;
  stagedBatch: BatchDownloadPayload | null;
  togglePlayfulMode: () => void;
  setSelectedDownload: (gid: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setAddDownloadOpen: (open: boolean) => void;
  stageBatch: (payload: BatchDownloadPayload) => void;
  clearStagedBatch: () => void;
}

export const createUISlice: StateCreator<DownloadState, [], [], UISlice> = (set) => ({
  isPlayfulMode: false,
  selectedDownloadId: null,
  viewMode: 'table',
  isAddDownloadOpen: false,
  stagedBatch: null,
  togglePlayfulMode: () => set((state) => ({ isPlayfulMode: !state.isPlayfulMode })),
  setSelectedDownload: (gid) => set({ selectedDownloadId: gid }),
  setViewMode: (mode) => set({ viewMode: mode }),
  setAddDownloadOpen: (open) => set({ isAddDownloadOpen: open }),
  stageBatch: (payload) => set({ stagedBatch: payload }),
  clearStagedBatch: () => set({ stagedBatch: null }),
});
