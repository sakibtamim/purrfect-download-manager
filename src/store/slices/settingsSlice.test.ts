import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { create, StoreApi } from 'zustand';
import { createSettingsSlice, SettingsSlice, _resetSettingsStoreForTesting } from './settingsSlice';
import { DownloadState } from '../types';
import * as autostartPlugin from '@tauri-apps/plugin-autostart';
import * as coreApi from '@tauri-apps/api/core';

vi.mock('@tauri-apps/plugin-autostart', () => ({
  enable: vi.fn().mockResolvedValue(undefined),
  disable: vi.fn().mockResolvedValue(undefined),
  isEnabled: vi.fn().mockResolvedValue(true),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/plugin-store', () => ({
  load: vi.fn().mockResolvedValue({
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    save: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/lib/aria2Client', () => ({
  aria2Client: {
    changeGlobalOption: vi.fn().mockResolvedValue(undefined),
  },
}));

describe('settingsSlice - autostart sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSettingsStoreForTesting();
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('toggles autostart and notifies tray via sync_tray_autostart when in Tauri environment', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const ops: string[] = [];
    vi.mocked(autostartPlugin.enable).mockImplementationOnce(async () => {
      ops.push('enable');
    });
    vi.mocked(autostartPlugin.disable).mockImplementationOnce(async () => {
      ops.push('disable');
    });
    vi.mocked(coreApi.invoke).mockImplementation(async (cmd, args) => {
      ops.push(`${cmd}:${String((args as { enabled?: boolean } | undefined)?.enabled)}`);
    });

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    const states: boolean[] = [];
    await useTestStore.getState().setAutoStart(true);
    states.push(useTestStore.getState().autoStart);

    await useTestStore.getState().setAutoStart(false);
    states.push(useTestStore.getState().autoStart);

    expect(states).toEqual([true, false]);
    expect(ops).toEqual([
      'enable',
      'sync_tray_autostart:true',
      'disable',
      'sync_tray_autostart:false',
    ]);
  });

  it('updates store without calling invoke when not in Tauri environment', async () => {
    delete (globalThis as unknown as { window?: unknown }).window;

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().setAutoStart(true);
    expect(autostartPlugin.enable).toHaveBeenCalled();
    expect(useTestStore.getState().autoStart).toBe(true);
    expect(coreApi.invoke).not.toHaveBeenCalled();
  });

  it('syncs autostart state to tray on initSettings in Tauri environment', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().initSettings();
    expect(autostartPlugin.isEnabled).toHaveBeenCalled();
    expect(useTestStore.getState().autoStart).toBe(true);
    await vi.waitFor(() => {
      expect(coreApi.invoke).toHaveBeenCalledWith('sync_tray_autostart', { enabled: true });
    });
  });

  it('skips autostart check and tray sync on initSettings in non-main windows', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'progress-805ad8f455e06daf' } },
      },
    };

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().initSettings();
    expect(useTestStore.getState().autoStart).toBe(false);
    expect(autostartPlugin.isEnabled).not.toHaveBeenCalled();
    expect(coreApi.invoke).not.toHaveBeenCalledWith('sync_tray_autostart', expect.anything());
  });

  it('updates aria2 default download dir when setDefaultDownloadDir is called', async () => {
    const { aria2Client } = await import('@/lib/aria2Client');
    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().setDefaultDownloadDir('/home/user/Downloads/Custom');
    expect(useTestStore.getState().defaultDownloadDir).toBe('/home/user/Downloads/Custom');
    expect(aria2Client.changeGlobalOption).toHaveBeenCalledWith({
      dir: '/home/user/Downloads/Custom',
    });
  });

  it('applies dir to aria2 options on initSettings if stored in settings', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    const { aria2Client } = await import('@/lib/aria2Client');
    const storePlugin = await import('@tauri-apps/plugin-store');
    vi.mocked(storePlugin.load).mockResolvedValueOnce({
      get: vi.fn().mockImplementation(async (key: string) => {
        if (key === 'defaultDownloadDir') return '/my/stored/dir';
        return null;
      }),
      set: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof storePlugin.load>>);

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().initSettings();
    expect(useTestStore.getState().defaultDownloadDir).toBe('/my/stored/dir');
    expect(useTestStore.getState().autoOpenProgressWindow).toBe(true);
    expect(aria2Client.changeGlobalOption).toHaveBeenCalledWith(
      expect.objectContaining({ dir: '/my/stored/dir' })
    );
  });

  it('defaults autoOpenProgressWindow and showCompletionDialog to true and persists updates', async () => {
    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().autoOpenProgressWindow).toBe(true);
    expect(useTestStore.getState().showCompletionDialog).toBe(true);
    await useTestStore.getState().setAutoOpenProgressWindow(false);
    await useTestStore.getState().setShowCompletionDialog(false);
    expect(useTestStore.getState().autoOpenProgressWindow).toBe(false);
    expect(useTestStore.getState().showCompletionDialog).toBe(false);
  });

  it('defaults, hydrates, validates, and persists bandwidthSchedule', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    const storedSchedule = {
      enabled: true,
      defaultLimitKbps: 500,
      rules: [
        {
          id: 'night',
          days: [0, 1, 2, 3, 4],
          startMin: 23 * 60,
          endMin: 6 * 60,
          action: 'unlimited' as const,
          label: 'Night',
        },
      ],
    };
    const storePlugin = await import('@tauri-apps/plugin-store');
    vi.mocked(storePlugin.load).mockResolvedValueOnce({
      get: vi.fn().mockImplementation(async (key: string) => {
        if (key === 'bandwidthSchedule') return storedSchedule;
        return null;
      }),
      set: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof storePlugin.load>>);

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().bandwidthSchedule).toEqual({
      enabled: false,
      defaultLimitKbps: 0,
      rules: [],
    });

    await useTestStore.getState().initSettings();
    expect(useTestStore.getState().bandwidthSchedule).toEqual(storedSchedule);
    await vi.waitFor(() => {
      expect(coreApi.invoke).toHaveBeenCalledWith('update_bandwidth_schedule', {
        config: storedSchedule,
      });
    });

    await expect(
      useTestStore.getState().setBandwidthSchedule({
        enabled: true,
        defaultLimitKbps: 0,
        rules: [
          { id: 'bad', days: [], startMin: 60, endMin: 120, action: 'limit', limitKbps: 100 },
        ],
      })
    ).rejects.toThrow(/at least one day/i);
  });

  it('hydrates, validates, strips hasPassword, and persists proxyConfig', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    const storedProxyConfig = {
      enabled: true,
      allowLocalProxy: true,
      defaultMode: 'direct' as const,
      proxies: [
        {
          id: 'p1',
          name: 'Local Clash',
          protocol: 'http' as const,
          host: '127.0.0.1',
          port: 7890,
          hasPassword: false,
          enabled: true,
          priority: 1,
        },
      ],
      rules: [
        { id: 'r1', pattern: '*.example.com', target: 'p1', enabled: true },
      ],
    };
    const setMock = vi.fn().mockResolvedValue(undefined);
    const saveMock = vi.fn().mockResolvedValue(undefined);
    const storePlugin = await import('@tauri-apps/plugin-store');
    vi.mocked(storePlugin.load).mockResolvedValueOnce({
      get: vi.fn().mockImplementation(async (key: string) => {
        if (key === 'proxyConfig') return storedProxyConfig;
        return null;
      }),
      set: setMock,
      save: saveMock,
    } as unknown as Awaited<ReturnType<typeof storePlugin.load>>);

    vi.mocked(coreApi.invoke).mockImplementation(async (cmd) => {
      if (cmd === 'get_proxy_config_status' || cmd === 'update_proxy_config') {
        return { config: storedProxyConfig, revision: 2, credentialBackend: 'file-0600' };
      }
      return undefined;
    });

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().initSettings();
    expect(useTestStore.getState().proxyConfig).toEqual(storedProxyConfig);

    await expect(
      useTestStore.getState().setProxyConfig({
        ...storedProxyConfig,
        allowLocalProxy: false,
      })
    ).rejects.toThrow(/Allow local\/LAN proxy/i);

    await useTestStore.getState().setProxyConfig({
      ...storedProxyConfig,
      proxies: [{ ...storedProxyConfig.proxies[0], hasPassword: true }],
    });
    expect(setMock).toHaveBeenCalledWith(
      'proxyConfig',
      expect.objectContaining({
        proxies: [expect.objectContaining({ hasPassword: false })],
      })
    );
    expect(saveMock).toHaveBeenCalled();
  });

  it('defaults, hydrates, and persists autoRouteByCategory, categoryFolders, and folderRules', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    const storedCategoryFolders = { media: '/dl/media', archives: '/dl/archives' };
    const storedFolderRules = [
      { id: 'r1', matchType: 'domain' as const, pattern: '*.github.com', targetDir: '/dl/gh', enabled: true },
    ];
    const setMock = vi.fn().mockResolvedValue(undefined);
    const saveMock = vi.fn().mockResolvedValue(undefined);
    const storePlugin = await import('@tauri-apps/plugin-store');
    vi.mocked(storePlugin.load).mockResolvedValueOnce({
      get: vi.fn().mockImplementation(async (key: string) => {
        if (key === 'autoRouteByCategory') return true;
        if (key === 'categoryFolders') return storedCategoryFolders;
        if (key === 'folderRules') return storedFolderRules;
        return null;
      }),
      set: setMock,
      save: saveMock,
    } as unknown as Awaited<ReturnType<typeof storePlugin.load>>);

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    expect(useTestStore.getState().autoRouteByCategory).toBe(false);
    expect(useTestStore.getState().categoryFolders).toEqual({});
    expect(useTestStore.getState().folderRules).toEqual([]);

    await useTestStore.getState().initSettings();
    expect(useTestStore.getState().autoRouteByCategory).toBe(true);
    expect(useTestStore.getState().categoryFolders).toEqual(storedCategoryFolders);
    expect(useTestStore.getState().folderRules).toEqual(storedFolderRules);

    await useTestStore.getState().setAutoRouteByCategory(false);
    expect(useTestStore.getState().autoRouteByCategory).toBe(false);
    expect(setMock).toHaveBeenCalledWith('autoRouteByCategory', false);

    await useTestStore.getState().setCategoryFolder('documents', '/dl/docs');
    expect(useTestStore.getState().categoryFolders).toEqual({
      ...storedCategoryFolders,
      documents: '/dl/docs',
    });

    await useTestStore.getState().setCategoryFolder('media', '   ');
    expect(useTestStore.getState().categoryFolders).toEqual({
      archives: '/dl/archives',
      documents: '/dl/docs',
    });

    const nextRules = [
      { id: 'r2', matchType: 'extension' as const, pattern: 'iso', targetDir: '/dl/isos', enabled: true },
    ];
    await useTestStore.getState().setFolderRules(nextRules);
    expect(useTestStore.getState().folderRules).toEqual(nextRules);
    expect(setMock).toHaveBeenCalledWith('folderRules', nextRules);
    expect(saveMock).toHaveBeenCalled();
  });

  it('hydrates keyboardShortcuts with fallback for corrupt entries and persists updates', async () => {
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
    const setMock = vi.fn().mockResolvedValue(undefined);
    const saveMock = vi.fn().mockResolvedValue(undefined);
    const storePlugin = await import('@tauri-apps/plugin-store');
    vi.mocked(storePlugin.load).mockResolvedValueOnce({
      get: vi.fn().mockImplementation(async (key: string) => {
        if (key === 'keyboardShortcuts') {
          return {
            commandPalette: 'ctrl+p',
            newDownload: 'Tab',
            focusSearch: 'Escape',
            togglePauseResume: 'P',
            deleteSelected: 123,
          };
        }
        return null;
      }),
      set: setMock,
      save: saveMock,
    } as unknown as Awaited<ReturnType<typeof storePlugin.load>>);

    const useTestStore = create<SettingsSlice>()((set, get, api) =>
      createSettingsSlice(set, get as () => DownloadState, api as unknown as StoreApi<DownloadState>)
    );

    await useTestStore.getState().initSettings();
    expect(useTestStore.getState().keyboardShortcuts).toEqual({
      commandPalette: 'Mod+P',
      newDownload: 'Mod+N',
      focusSearch: 'Mod+F',
      togglePauseResume: 'P',
      deleteSelected: 'Delete',
    });

    await expect(
      useTestStore.getState().setKeyboardShortcut('newDownload', 'Tab')
    ).rejects.toThrow(/Invalid shortcut binding/i);

    await expect(
      useTestStore.getState().setKeyboardShortcut('newDownload', 'Mod+P')
    ).rejects.toThrow(/already assigned/i);

    await useTestStore.getState().setKeyboardShortcut('newDownload', 'alt+n');
    expect(useTestStore.getState().keyboardShortcuts.newDownload).toBe('Alt+N');
    expect(setMock).toHaveBeenCalledWith(
      'keyboardShortcuts',
      expect.objectContaining({ commandPalette: 'Mod+P', newDownload: 'Alt+N' })
    );

    await useTestStore.getState().resetKeyboardShortcuts();
    expect(useTestStore.getState().keyboardShortcuts).toEqual({
      commandPalette: 'Mod+K',
      newDownload: 'Mod+N',
      focusSearch: 'Mod+F',
      togglePauseResume: 'Space',
      deleteSelected: 'Delete',
    });
    expect(saveMock).toHaveBeenCalled();
  });
});
