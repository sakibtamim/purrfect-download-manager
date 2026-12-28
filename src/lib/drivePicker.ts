import { isTauri } from './platform';
import type { SystemDrive } from './utils';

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
