import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../index';

export const useActiveDownloads = () =>
  useAppStore(useShallow((state) => state.active));

export const useCompletedDownloads = () =>
  useAppStore(useShallow((state) => state.completed));

export const useFailedDownloads = () =>
  useAppStore(useShallow((state) => state.failed));
