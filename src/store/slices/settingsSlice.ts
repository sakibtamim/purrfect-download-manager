import type { StateCreator } from 'zustand';
import { enable as enableAutostart, disable as disableAutostart, isEnabled as isAutostartEnabled } from '@tauri-apps/plugin-autostart';
import { aria2Client } from '@/lib/aria2Client';
import { isMainTauriWindow, isTauri } from '@/lib/platform';
import { getSettingsStore, _resetSettingsStoreForTesting } from '@/lib/settingsStore';
import {
  DEFAULT_BANDWIDTH_SCHEDULE,
  normalizeBandwidthSchedule,
  validateBandwidthSchedule,
  type BandwidthScheduleConfig,
} from '@/lib/bandwidthSchedule';
import {
  DEFAULT_PROXY_CONFIG,
  normalizeProxyConfig,
  stripProxySecretsForPersistence,
  validateProxyConfig,
  type ProxyConfig,
  type ProxyConfigStatus,
} from '@/lib/proxyConfig';
import {
  normalizeCategoryFolders,
  normalizeFolderRules,
  type CategoryFolders,
  type FolderRule,
} from '@/lib/folderRouting';
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUT_ACTION_META,
  findShortcutConflict,
  normalizeKeyboardShortcutBindings,
  normalizeShortcutBinding,
  type KeyboardShortcutActionId,
  type KeyboardShortcutBindings,
} from '@/lib/keyboardShortcuts';
import type { SpeedUnit } from '@/lib/utils';
import type { DownloadState } from '../types';

export { getSettingsStore, _resetSettingsStoreForTesting };

let initSettingsInFlight: Promise<void> | null = null;

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export interface SettingsSlice {
  defaultDownloadDir: string;
  maxConcurrentDownloads: number;
  splitConnections: number;
  dynamicConnections: boolean;
  speedUnit: SpeedUnit;
  autoStart: boolean;
  closeToTray: boolean;
  minimizeToTray: boolean;
  freeMemoryInTray: boolean;
  startMinimized: boolean;
  showTaskbarProgress: boolean;
  autoOpenProgressWindow: boolean;
  showCompletionDialog: boolean;
  bandwidthSchedule: BandwidthScheduleConfig;
  proxyConfig: ProxyConfig;
  autoRouteByCategory: boolean;
  categoryFolders: CategoryFolders;
  folderRules: FolderRule[];
  filenameTemplate: string;
  keyboardShortcuts: KeyboardShortcutBindings;

  initSettings: () => Promise<void>;
  setDefaultDownloadDir: (dir: string) => Promise<void>;
  setMaxConcurrentDownloads: (max: number) => Promise<void>;
  setSplitConnections: (split: number) => Promise<void>;
  setDynamicConnections: (enabled: boolean) => Promise<void>;
  setSpeedUnit: (unit: SpeedUnit) => Promise<void>;
  setAutoStart: (enabled: boolean) => Promise<void>;
  setCloseToTray: (enabled: boolean) => Promise<void>;
  setMinimizeToTray: (enabled: boolean) => Promise<void>;
  setFreeMemoryInTray: (enabled: boolean) => Promise<void>;
  setStartMinimized: (enabled: boolean) => Promise<void>;
  setShowTaskbarProgress: (enabled: boolean) => Promise<void>;
  setAutoOpenProgressWindow: (enabled: boolean) => Promise<void>;
  setShowCompletionDialog: (enabled: boolean) => Promise<void>;
  setBandwidthSchedule: (config: BandwidthScheduleConfig) => Promise<void>;
  setProxyConfig: (config: ProxyConfig) => Promise<void>;
  setAutoRouteByCategory: (enabled: boolean) => Promise<void>;
  setCategoryFolder: (category: keyof CategoryFolders, dir: string) => Promise<void>;
  setFolderRules: (rules: FolderRule[]) => Promise<void>;
  setFilenameTemplate: (template: string) => Promise<void>;
  setKeyboardShortcuts: (bindings: KeyboardShortcutBindings) => Promise<void>;
  setKeyboardShortcut: (actionId: KeyboardShortcutActionId, binding: string) => Promise<void>;
  resetKeyboardShortcuts: () => Promise<void>;
}

export const createSettingsSlice: StateCreator<DownloadState, [], [], SettingsSlice> = (set, get) => ({
  defaultDownloadDir: '',
  maxConcurrentDownloads: 5,
  splitConnections: 32,
  dynamicConnections: true,
  speedUnit: 'MBps',
  autoStart: false,
  closeToTray: true,
  minimizeToTray: false,
  freeMemoryInTray: false,
  startMinimized: false,
  showTaskbarProgress: true,
  autoOpenProgressWindow: true,
  showCompletionDialog: true,
  bandwidthSchedule: DEFAULT_BANDWIDTH_SCHEDULE,
  proxyConfig: DEFAULT_PROXY_CONFIG,
  autoRouteByCategory: false,
  categoryFolders: {},
  folderRules: [],
  filenameTemplate: '',
  keyboardShortcuts: { ...DEFAULT_SHORTCUT_BINDINGS },

  initSettings: async () => {
    if (initSettingsInFlight) {
      return initSettingsInFlight;
    }

    initSettingsInFlight = (async () => {
      const store = await getSettingsStore();
      const rawMaxConcurrent = await store.get<number>('maxConcurrentDownloads');
      const maxConcurrent = clampInt(typeof rawMaxConcurrent === 'number' ? rawMaxConcurrent : 5, 1, 16, 5);
      const rawSplit = await store.get<number>('splitConnections');
      const split = clampInt(typeof rawSplit === 'number' ? rawSplit : 32, 1, 32, 32);
      const storedDynamic = await store.get<boolean>('dynamicConnections');
      const dynamicConn = storedDynamic !== null && storedDynamic !== undefined ? storedDynamic : true;
      const storedSpeedUnit = await store.get<SpeedUnit>('speedUnit');
      const speedUnit: SpeedUnit = (storedSpeedUnit === 'Mbps' || storedSpeedUnit === 'MBps') ? storedSpeedUnit : 'MBps';
      const dir = (await store.get<string>('defaultDownloadDir')) || '';

      const storedCloseToTray = await store.get<boolean>('closeToTray');
      const closeToTray = storedCloseToTray !== null && storedCloseToTray !== undefined ? storedCloseToTray : true;
      const storedMinimizeToTray = await store.get<boolean>('minimizeToTray');
      const minimizeToTray = storedMinimizeToTray !== null && storedMinimizeToTray !== undefined ? storedMinimizeToTray : false;
      const storedFreeMemoryInTray = await store.get<boolean>('freeMemoryInTray');
      const freeMemoryInTray = storedFreeMemoryInTray === true;
      const storedStartMinimized = await store.get<boolean>('startMinimized');
      const startMinimized = storedStartMinimized !== null && storedStartMinimized !== undefined ? storedStartMinimized : false;
      const storedShowTaskbarProgress = await store.get<boolean>('showTaskbarProgress');
      const showTaskbarProgress = storedShowTaskbarProgress !== null && storedShowTaskbarProgress !== undefined ? storedShowTaskbarProgress : true;
      const storedAutoOpenProgress = await store.get<boolean>('autoOpenProgressWindow');
      const autoOpenProgressWindow =
        storedAutoOpenProgress !== null && storedAutoOpenProgress !== undefined ? storedAutoOpenProgress : true;
      const storedShowCompletionDialog = await store.get<boolean>('showCompletionDialog');
      const showCompletionDialog =
        storedShowCompletionDialog !== null && storedShowCompletionDialog !== undefined ? storedShowCompletionDialog : true;
      const storedSchedule = await store.get<unknown>('bandwidthSchedule');
      const bandwidthSchedule = normalizeBandwidthSchedule(storedSchedule);
      const storedProxyConfig = await store.get<unknown>('proxyConfig');
      const proxyConfig = normalizeProxyConfig(storedProxyConfig);
      const storedAutoRoute = await store.get<boolean>('autoRouteByCategory');
      const autoRouteByCategory = storedAutoRoute === true;
      const storedCategoryFolders = await store.get<unknown>('categoryFolders');
      const categoryFolders = normalizeCategoryFolders(storedCategoryFolders);
      const storedFolderRules = await store.get<unknown>('folderRules');
      const folderRules = normalizeFolderRules(storedFolderRules);
      const storedFilenameTemplate = await store.get<string>('filenameTemplate');
      const filenameTemplate = typeof storedFilenameTemplate === 'string' ? storedFilenameTemplate : '';
      const storedKeyboardShortcuts = await store.get<unknown>('keyboardShortcuts');
      const keyboardShortcuts = normalizeKeyboardShortcutBindings(storedKeyboardShortcuts);

      const shouldSyncAutostart = isMainTauriWindow();
      let autoStartEnabled = get().autoStart;
      if (shouldSyncAutostart) {
        autoStartEnabled = false;
        try {
          autoStartEnabled = await isAutostartEnabled();
        } catch (err) {
          console.warn('Failed to check autostart status:', err);
        }
      }

      set({
        maxConcurrentDownloads: maxConcurrent,
        splitConnections: split,
        dynamicConnections: dynamicConn,
        speedUnit,
        defaultDownloadDir: dir,
        autoStart: autoStartEnabled,
        closeToTray,
        minimizeToTray,
        freeMemoryInTray,
        startMinimized,
        showTaskbarProgress,
        autoOpenProgressWindow,
        showCompletionDialog,
        bandwidthSchedule,
        proxyConfig,
        autoRouteByCategory,
        categoryFolders,
        folderRules,
        filenameTemplate,
        keyboardShortcuts,
      });

      if (shouldSyncAutostart) {
        import('@tauri-apps/api/core').then(({ invoke }) => {
          invoke('sync_tray_autostart', { enabled: autoStartEnabled }).catch(console.warn);
          invoke('set_free_memory_in_tray', { enabled: freeMemoryInTray }).catch(console.warn);
          invoke('update_bandwidth_schedule', { config: bandwidthSchedule }).catch(console.warn);
          invoke<ProxyConfigStatus>('get_proxy_config_status')
            .then((status) => {
              if (status?.config) {
                set({ proxyConfig: status.config });
              }
            })
            .catch(console.warn);
        }).catch(console.warn);
      }

      try {
        const options: Record<string, string> = {
          'max-concurrent-downloads': maxConcurrent.toString(),
          'split': split.toString(),
          'max-connection-per-server': Math.min(split, 16).toString(),
          'min-split-size': '1M',
        };
        if (dir && dir.trim()) {
          options['dir'] = dir;
        }
        await aria2Client.changeGlobalOption(options);
      } catch (err) {
        console.warn('Failed to apply initial aria2 settings:', err);
      }
    })().finally(() => {
      initSettingsInFlight = null;
    });

    return initSettingsInFlight;
  },

  setDefaultDownloadDir: async (dir: string) => {
    if (dir && dir.trim()) {
      await aria2Client.changeGlobalOption({ dir });
    }
    const store = await getSettingsStore();
    await store.set('defaultDownloadDir', dir);
    await store.save();
    set({ defaultDownloadDir: dir });
  },

  setMaxConcurrentDownloads: async (max: number) => {
    const clamped = clampInt(max, 1, 16, get().maxConcurrentDownloads || 5);
    const prev = get().maxConcurrentDownloads;
    await aria2Client.changeGlobalOption({ 'max-concurrent-downloads': clamped.toString() }).catch((err) => {
      set({ maxConcurrentDownloads: prev });
      throw err;
    });
    const store = await getSettingsStore();
    await store.set('maxConcurrentDownloads', clamped);
    await store.save();
    set({ maxConcurrentDownloads: clamped });
  },

  setSplitConnections: async (split: number) => {
    const clamped = clampInt(split, 1, 32, get().splitConnections || 32);
    const prev = get().splitConnections;
    await aria2Client.changeGlobalOption({
      'split': clamped.toString(),
      'max-connection-per-server': Math.min(clamped, 16).toString(),
      'min-split-size': '1M',
    }).catch((err) => {
      set({ splitConnections: prev });
      throw err;
    });
    const store = await getSettingsStore();
    await store.set('splitConnections', clamped);
    await store.save();
    set({ splitConnections: clamped });
  },

  setDynamicConnections: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('dynamicConnections', enabled);
    await store.save();
    set({ dynamicConnections: enabled });
  },

  setSpeedUnit: async (unit: SpeedUnit) => {
    const store = await getSettingsStore();
    await store.set('speedUnit', unit);
    await store.save();
    set({ speedUnit: unit });
  },

  setAutoStart: async (enabled: boolean) => {
    try {
      if (enabled) {
        await enableAutostart();
      } else {
        await disableAutostart();
      }
      set({ autoStart: enabled });
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core');
        invoke('sync_tray_autostart', { enabled }).catch(console.warn);
      }
    } catch (e) {
      console.error('Failed to toggle autostart', e);
    }
  },

  setCloseToTray: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('closeToTray', enabled);
    await store.save();
    set({ closeToTray: enabled });
  },

  setMinimizeToTray: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('minimizeToTray', enabled);
    await store.save();
    set({ minimizeToTray: enabled });
  },

  setFreeMemoryInTray: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('freeMemoryInTray', enabled);
    await store.save();
    set({ freeMemoryInTray: enabled });
    if (isMainTauriWindow()) {
      const { invoke } = await import('@tauri-apps/api/core');
      invoke('set_free_memory_in_tray', { enabled }).catch(console.warn);
    }
  },

  setStartMinimized: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('startMinimized', enabled);
    await store.save();
    set({ startMinimized: enabled });
  },

  setShowTaskbarProgress: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('showTaskbarProgress', enabled);
    await store.save();
    set({ showTaskbarProgress: enabled });
  },

  setAutoOpenProgressWindow: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('autoOpenProgressWindow', enabled);
    await store.save();
    set({ autoOpenProgressWindow: enabled });
  },

  setShowCompletionDialog: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('showCompletionDialog', enabled);
    await store.save();
    set({ showCompletionDialog: enabled });
  },

  setBandwidthSchedule: async (config: BandwidthScheduleConfig) => {
    const validationError = validateBandwidthSchedule(config);
    if (validationError) {
      throw new Error(validationError);
    }
    if (isTauri()) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('update_bandwidth_schedule', { config });
    }
    const store = await getSettingsStore();
    await store.set('bandwidthSchedule', config);
    await store.save();
    set({ bandwidthSchedule: config });
  },

  setProxyConfig: async (config: ProxyConfig) => {
    const validationError = validateProxyConfig(config);
    if (validationError) {
      throw new Error(validationError);
    }
    const persisted = stripProxySecretsForPersistence(config);
    let nextConfig = config;
    if (isTauri()) {
      const { invoke } = await import('@tauri-apps/api/core');
      const status = await invoke<ProxyConfigStatus>('update_proxy_config', { config: persisted });
      if (status?.config) {
        nextConfig = status.config;
      }
    }
    const store = await getSettingsStore();
    await store.set('proxyConfig', persisted);
    await store.save();
    set({ proxyConfig: nextConfig });
  },

  setAutoRouteByCategory: async (enabled: boolean) => {
    const store = await getSettingsStore();
    await store.set('autoRouteByCategory', enabled);
    await store.save();
    set({ autoRouteByCategory: enabled });
  },

  setCategoryFolder: async (category: keyof CategoryFolders, dir: string) => {
    const trimmed = dir.trim();
    const next: CategoryFolders = { ...get().categoryFolders };
    if (trimmed) {
      next[category] = trimmed;
    } else {
      delete next[category];
    }
    const store = await getSettingsStore();
    await store.set('categoryFolders', next);
    await store.save();
    set({ categoryFolders: next });
  },

  setFolderRules: async (rules: FolderRule[]) => {
    const normalized = normalizeFolderRules(rules);
    const store = await getSettingsStore();
    await store.set('folderRules', normalized);
    await store.save();
    set({ folderRules: normalized });
  },

  setFilenameTemplate: async (template: string) => {
    const store = await getSettingsStore();
    await store.set('filenameTemplate', template);
    await store.save();
    set({ filenameTemplate: template });
  },

  setKeyboardShortcuts: async (bindings: KeyboardShortcutBindings) => {
    const normalized = normalizeKeyboardShortcutBindings(bindings);
    const store = await getSettingsStore();
    await store.set('keyboardShortcuts', normalized);
    await store.save();
    set({ keyboardShortcuts: normalized });
  },

  setKeyboardShortcut: async (actionId: KeyboardShortcutActionId, binding: string) => {
    const normalized = normalizeShortcutBinding(binding);
    if (!normalized) {
      throw new Error('Invalid shortcut binding. Escape, Tab, and bare modifiers cannot be used.');
    }
    const current = get().keyboardShortcuts;
    const conflictId = findShortcutConflict(current, actionId, normalized);
    if (conflictId) {
      throw new Error(`Shortcut is already assigned to "${SHORTCUT_ACTION_META[conflictId].label}".`);
    }
    const next: KeyboardShortcutBindings = {
      ...current,
      [actionId]: normalized,
    };
    const store = await getSettingsStore();
    await store.set('keyboardShortcuts', next);
    await store.save();
    set({ keyboardShortcuts: next });
  },

  resetKeyboardShortcuts: async () => {
    const defaults: KeyboardShortcutBindings = { ...DEFAULT_SHORTCUT_BINDINGS };
    const store = await getSettingsStore();
    await store.set('keyboardShortcuts', defaults);
    await store.save();
    set({ keyboardShortcuts: defaults });
  },
});
