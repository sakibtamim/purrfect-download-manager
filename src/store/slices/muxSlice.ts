import type { StateCreator } from 'zustand';
import type { DownloadState, PendingMux } from '../types';

export interface MuxSlice {
  pendingMuxes: PendingMux[];
  setPendingMuxes: (muxes: PendingMux[]) => void;
  addPendingMux: (mux: PendingMux) => void;
  removePendingMux: (mux: PendingMux) => void;
}

export function isSamePendingMux(a: PendingMux, b: PendingMux): boolean {
  if (a.videoGid !== b.videoGid) {
    return false;
  }
  if (a.audioGid === b.audioGid) {
    return true;
  }
  if (a.audioTracks?.length && b.audioTracks?.length && a.audioTracks.length === b.audioTracks.length) {
    return a.audioTracks.every((track, index) => track.gid === b.audioTracks?.[index]?.gid);
  }
  return false;
}

export const createMuxSlice: StateCreator<DownloadState, [], [], MuxSlice> = (set) => ({
  pendingMuxes: [],
  setPendingMuxes: (muxes) => set({ pendingMuxes: muxes }),
  addPendingMux: (mux) => set((state) => ({ pendingMuxes: [...state.pendingMuxes, mux] })),
  removePendingMux: (mux) => set((state) => ({
    pendingMuxes: state.pendingMuxes.filter((m) => !isSamePendingMux(m, mux)),
  })),
});
