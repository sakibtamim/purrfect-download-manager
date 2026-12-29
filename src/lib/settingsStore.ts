import { Store, load } from '@tauri-apps/plugin-store';
import { isTauri } from './platform';

const mockStore = new Map<string, unknown>();
let settingsStoreCache: Store | null = null;
let settingsStorePromise: Promise<Store> | null = null;

/**
 * Shared singleton accessor for `settings.json` used by both `settingsSlice` and `themeStore`.
 * Falls back to an in-memory map outside the Tauri runtime.
 */
export async function getSettingsStore(): Promise<Store> {
  if (settingsStoreCache) {
    return settingsStoreCache;
  }
  if (!settingsStorePromise) {
    settingsStorePromise = (async () => {
      if (isTauri()) {
        settingsStoreCache = await load('settings.json');
      } else {
        settingsStoreCache = {
          get: async <T>(key: string) => (mockStore.get(key) ?? null) as T | null,
          set: async (key: string, value: unknown) => {
            mockStore.set(key, value);
          },
          delete: async (key: string) => {
            mockStore.delete(key);
          },
          save: async () => {},
        } as unknown as Store;
      }
      return settingsStoreCache;
    })().catch((err) => {
      settingsStorePromise = null;
      throw err;
    });
  }
  return settingsStorePromise;
}

export function _resetSettingsStoreForTesting(): void {
  settingsStoreCache = null;
  settingsStorePromise = null;
  mockStore.clear();
}
