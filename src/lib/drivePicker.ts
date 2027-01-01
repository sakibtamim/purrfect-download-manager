import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { isTauri } from './platform';
import type { SystemDrive } from './utils';

export interface PickDownloadDirectoryOptions {
  title?: string;
  currentPath?: string;
  defaultDownloadDir?: string;
  fallbackPath?: string;
}

/**
 * Opens the native directory picker dialog with consistent fallback path resolution.
 * Returns the selected directory path string, or `null` if cancelled or unavailable.
 */
export async function pickDownloadDirectory(
  options: PickDownloadDirectoryOptions = {}
): Promise<string | null> {
  try {
    const defaultPath =
      options.currentPath || options.defaultDownloadDir || options.fallbackPath || '/mnt';
    const chosen = await openDialog({
      directory: true,
      multiple: false,
      title: options.title ?? 'Select Destination Folder',
      defaultPath,
    });
    return chosen && typeof chosen === 'string' ? chosen : null;
  } catch (err) {
    console.error('Failed to open folder picker:', err);
    return null;
  }
}

/**
 * Queries mounted drives from the Tauri backend. Returns an empty array outside Tauri or on error.
 */
export async function loadSystemDrives(): Promise<SystemDrive[]> {
  if (!isTauri()) {
    return [];
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<SystemDrive[]>('get_system_drives');
    return Array.isArray(result) ? result : [];
  } catch (err) {
    console.warn('Failed to query system drives:', err);
    return [];
  }
}
