import type { StateCreator } from 'zustand';
import type { DownloadState } from '../types';

export type ViewMode = 'table' | 'cards';

export interface UISlice {
  isPlayfulMode: boolean;
  selectedDownloadId: string | null;
  viewMode: ViewMode;
  isAddDownloadOpen: boolean;
  togglePlayfulMode: () => void;
  setSelectedDownload: (gid: string | null) => void;
  setViewMode: (mode: ViewMode) => void;
  setAddDownloadOpen: (open: boolean) => void;
}

export const createUISlice: StateCreator<DownloadState, [], [], UISlice> = (set) => ({
  isPlayfulMode: false,
  selectedDownloadId: null,
  viewMode: 'table',
  isAddDownloadOpen: false,
  togglePlayfulMode: () => set((state) => ({ isPlayfulMode: !state.isPlayfulMode })),
  setSelectedDownload: (gid) => set({ selectedDownloadId: gid }),
  setViewMode: (mode) => set({ viewMode: mode }),
  setAddDownloadOpen: (open) => set({ isAddDownloadOpen: open }),
});
