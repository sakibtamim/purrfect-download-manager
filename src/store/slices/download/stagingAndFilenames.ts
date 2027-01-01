import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { aria2Client } from '@/lib/aria2Client';
import { isTauri } from '@/lib/platform';
import type { StagedDownload } from '../../types';
import {
  MAX_UNIQUE_FILENAME_ATTEMPTS,
  type DownloadSliceGet,
  type DownloadSliceSet,
  type UniqueFilenameResolution,
} from './runtimeState';

function makeReservationKey(dirPath: string, fileName: string): string {
  return `${dirPath.replace(/\\/g, '/').replace(/\/+$/, '')}/${fileName}`;
}

export function createResolveUniqueFilename(
  get: DownloadSliceGet,
  reservedFilenames: Set<string>
) {
  return async (
    name: string,
    dir?: string,
    reserve = false
  ): Promise<UniqueFilenameResolution> => {
    let targetDir = dir || get().defaultDownloadDir;
    if (!targetDir) {
      try {
        const globalOpts = await aria2Client.getGlobalOption();
        targetDir = globalOpts['dir'] || '';
      } catch (e) {
        console.warn('Failed to get aria2c global dir', e);
      }
    }

    if (!targetDir || !isTauri()) {
      return { uniqueName: name };
    }

    let uniqueName = name;
    let counter = 1;

    const lastDotIndex = name.lastIndexOf('.');
    const hasExt = lastDotIndex !== -1 && lastDotIndex > 0;
    let base = hasExt ? name.substring(0, lastDotIndex) : name;
    const ext = hasExt ? name.substring(lastDotIndex) : '';

    const match = base.match(/ \((\d+)\)$/);
    if (match) {
      base = base.substring(0, base.length - match[0].length);
      counter = parseInt(match[1], 10) + 1;
    }

    try {
      for (let attempt = 0; attempt < MAX_UNIQUE_FILENAME_ATTEMPTS; attempt++) {
        const key = makeReservationKey(targetDir, uniqueName);
        if (reservedFilenames.has(key)) {
          uniqueName = `${base} (${counter})${ext}`;
          counter++;
          continue;
        }
        let candidatePath: string;
        try {
          const joined = await join(targetDir, uniqueName);
          candidatePath =
            typeof joined === 'string' && joined.length > 0
              ? joined
              : `${targetDir.replace(/[\\/]+$/, '')}/${uniqueName}`;
        } catch {
          candidatePath = `${targetDir.replace(/[\\/]+$/, '')}/${uniqueName}`;
        }
        const exists = await invoke<boolean>('check_downloaded_file_exists', {
          path: candidatePath,
        });
        if (!exists && !reservedFilenames.has(makeReservationKey(targetDir, uniqueName))) {
          break;
        }
        uniqueName = `${base} (${counter})${ext}`;
        counter++;
      }
    } catch (e) {
      console.warn('Failed to check file existence', e);
    }

    if (reserve) {
      const reservationKey = makeReservationKey(targetDir, uniqueName);
      reservedFilenames.add(reservationKey);
      return { uniqueName, reservationKey };
    }
    return { uniqueName };
  };
}

export const MAX_STAGED_QUEUE_ITEMS = 25;
const RAISE_AND_NOTIFY_DEBOUNCE_MS = 1500;

export function createStageActions(set: DownloadSliceSet, get: DownloadSliceGet) {
  const stagedQueue: StagedDownload[] = [];
  let lastRaiseAt = 0;
  let lastNotifyAt = 0;

  const stageDownload = async (download: StagedDownload): Promise<void> => {
    const current = get().stagedDownload;
    if (current) {
      // Coalesce duplicate URLs already shown or queued
      if (current.url === download.url || stagedQueue.some((item) => item.url === download.url)) {
        return;
      }
      if (stagedQueue.length >= MAX_STAGED_QUEUE_ITEMS) {
        console.warn(`stagedQueue cap (${MAX_STAGED_QUEUE_ITEMS}) reached; dropping incoming item`);
        return;
      }
      stagedQueue.push(download);
      return;
    }

    set({ stagedDownload: download });

    const now = Date.now();
    if (now - lastRaiseAt >= RAISE_AND_NOTIFY_DEBOUNCE_MS) {
      lastRaiseAt = now;
      try {
        if (isTauri()) {
          try {
            await invoke('raise_window');
          } catch {
            // fallback
          }
          const appWindow = getCurrentWindow();
          await appWindow.unminimize();
          await appWindow.show();
          await appWindow.setAlwaysOnTop(true);
          await appWindow.setFocus();
          try {
            await appWindow.requestUserAttention(UserAttentionType.Critical);
          } catch {
            // ignore if platform does not support user attention
          }
        }
      } catch (e) {
        console.warn('Failed to focus window', e);
      }
    }

    if (now - lastNotifyAt >= RAISE_AND_NOTIFY_DEBOUNCE_MS) {
      lastNotifyAt = now;
      try {
        if (isTauri()) {
          let permissionGranted = await isPermissionGranted();
          if (!permissionGranted) {
            const permission = await requestPermission();
            permissionGranted = permission === 'granted';
          }
          if (permissionGranted) {
            sendNotification({
              title: 'New Download Ready',
              body: download.filename
                ? `Confirmation required for: ${download.filename}`
                : 'A new download requires your confirmation.',
            });
          }
        }
      } catch (e) {
        console.warn('Notification failed', e);
      }
    }
  };

  const clearStagedDownload = async (): Promise<void> => {
    const nextQueued = stagedQueue.shift() ?? null;
    set({ stagedDownload: nextQueued });
    if (nextQueued) {
      return;
    }
    try {
      if (isTauri()) {
        const appWindow = getCurrentWindow();
        await appWindow.setAlwaysOnTop(false);
      }
    } catch (e) {
      console.warn('Failed to reset always on top', e);
    }
  };

  return { stageDownload, clearStagedDownload };
}
