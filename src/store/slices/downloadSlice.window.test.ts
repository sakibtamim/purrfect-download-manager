import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { create, StoreApi } from 'zustand';
import { BatchDownloadPayload, DownloadState, StagedDownload } from '../types';
import { invoke } from '@tauri-apps/api/core';
import { UserAttentionType } from '@tauri-apps/api/window';
import { sendNotification } from '@tauri-apps/plugin-notification';
import { _resetWindowAttentionForTesting } from '@/lib/windowAttention';
import { createUISlice, UISlice } from './uiSlice';
import { createDownloadSlice, DownloadDataSlice } from './downloadSlice';
import {
  createDownloadTestStore,
  createWindowFake,
  restoreWindow,
  setTauriWindow,
  stubDefaultAria2,
} from './downloadSliceTestHarness';

const windowFake = createWindowFake();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowFake.window,
  UserAttentionType: {
    Critical: 1,
    Informational: 2,
  },
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: vi.fn().mockResolvedValue(true),
  requestPermission: vi.fn().mockResolvedValue('granted'),
  sendNotification: vi.fn(),
}));

describe('stageDownload and clearStagedDownload window elevation lifecycle', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  beforeEach(() => {
    vi.clearAllMocks();
    windowFake.reset();
    _resetWindowAttentionForTesting();
    stubDefaultAria2();
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      windowFake.ops.push(`invoke:${cmd}`);
      return undefined;
    });
    restoreWindow(originalWindow);
  });

  afterEach(() => {
    restoreWindow(originalWindow);
  });

  afterAll(() => {
    restoreWindow(originalWindow);
  });

  const sampleStaged: StagedDownload = {
    url: 'https://example.com/archive.tar.gz',
    filename: 'archive.tar.gz',
    headers: ['User-Agent: Mozilla/5.0'],
  };

  it('stores stagedDownload and clears state in non-Tauri environment', async () => {
    const useTestStore = createDownloadTestStore();

    expect(useTestStore.getState().stagedDownload).toBeNull();

    await useTestStore.getState().stageDownload(sampleStaged);
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);

    await useTestStore.getState().clearStagedDownload();
    expect(useTestStore.getState().stagedDownload).toBeNull();
  });

  it('unminimizes, shows, focuses, and elevates window without revoking alwaysOnTop while staged', async () => {
    setTauriWindow();

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().stageDownload(sampleStaged);

    expect(windowFake.ops).toEqual([
      'invoke:raise_window',
      'unminimize',
      'show',
      'setAlwaysOnTop:true',
      'setFocus',
      `requestUserAttention:${UserAttentionType.Critical}`,
    ]);
    expect(windowFake.ops).not.toContain('setAlwaysOnTop:false');
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
  });

  it('resets alwaysOnTop to false when clearStagedDownload is called', async () => {
    setTauriWindow();

    const useTestStore = createDownloadTestStore();
    await useTestStore.getState().stageDownload(sampleStaged);
    const opsWhileStaged = [...windowFake.ops];

    await useTestStore.getState().clearStagedDownload();

    expect(opsWhileStaged).toContain('setAlwaysOnTop:true');
    expect(opsWhileStaged).not.toContain('setAlwaysOnTop:false');
    expect(windowFake.ops.at(-1)).toBe('setAlwaysOnTop:false');
    expect(useTestStore.getState().stagedDownload).toBeNull();
  });

  it('handles requestUserAttention rejection gracefully without throwing or blocking staging', async () => {
    setTauriWindow();
    windowFake.failNext.requestUserAttention = new Error('Unsupported platform');

    const useTestStore = createDownloadTestStore();
    await expect(useTestStore.getState().stageDownload(sampleStaged)).resolves.not.toThrow();
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
    expect(windowFake.ops).toContain('setAlwaysOnTop:true');
  });

  it('handles window unminimize/focus failures gracefully without throwing', async () => {
    setTauriWindow();
    windowFake.failNext.unminimize = new Error('Compositor error');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const useTestStore = createDownloadTestStore();
    await expect(useTestStore.getState().stageDownload(sampleStaged)).resolves.not.toThrow();
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
    expect(warnSpy).toHaveBeenCalledWith('Failed to focus window', expect.any(Error));
  });

  it('handles invoke(raise_window) failure gracefully and continues window elevation', async () => {
    setTauriWindow();
    vi.mocked(invoke).mockRejectedValueOnce(new Error('KWin DBus unavailable'));

    const useTestStore = createDownloadTestStore();
    await expect(useTestStore.getState().stageDownload(sampleStaged)).resolves.not.toThrow();
    expect(windowFake.ops).toContain('unminimize');
    expect(windowFake.ops).toContain('show');
    expect(windowFake.ops).toContain('setAlwaysOnTop:true');
    expect(useTestStore.getState().stagedDownload).toEqual(sampleStaged);
  });
});

function createCombinedWindowTestStore() {
  return create<DownloadDataSlice & UISlice>()((set, get, api) => ({
    ...createUISlice(
      set as unknown as StoreApi<DownloadState>['setState'],
      get as unknown as () => DownloadState,
      api as unknown as StoreApi<DownloadState>
    ),
    ...createDownloadSlice(
      set as unknown as StoreApi<DownloadState>['setState'],
      get as unknown as () => DownloadState,
      api as unknown as StoreApi<DownloadState>
    ),
  }));
}

describe('stageBatch and clearStagedBatch window elevation lifecycle', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  const sampleBatch: BatchDownloadPayload = {
    urls: [
      { url: 'https://example.com/a.zip', filename: 'a.zip' },
      { url: 'https://example.com/b.zip', filename: 'b.zip' },
    ],
  };

  const sampleStaged: StagedDownload = {
    url: 'https://example.com/single.zip',
    filename: 'single.zip',
    headers: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    windowFake.reset();
    _resetWindowAttentionForTesting();
    stubDefaultAria2();
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      windowFake.ops.push(`invoke:${cmd}`);
      return undefined;
    });
    restoreWindow(originalWindow);
  });

  afterEach(() => {
    restoreWindow(originalWindow);
  });

  afterAll(() => {
    restoreWindow(originalWindow);
  });

  it('raises, focuses, elevates, and notifies on stageBatch in Tauri mode', async () => {
    setTauriWindow();

    const useTestStore = createCombinedWindowTestStore();
    await useTestStore.getState().stageBatch(sampleBatch);

    expect(useTestStore.getState().stagedBatch).toEqual(sampleBatch);
    expect(windowFake.ops).toEqual([
      'invoke:raise_window',
      'unminimize',
      'show',
      'setAlwaysOnTop:true',
      'setFocus',
      `requestUserAttention:${UserAttentionType.Critical}`,
    ]);
    expect(sendNotification).toHaveBeenCalledWith({
      title: 'New Batch Download Ready',
      body: '2 link(s) require your confirmation.',
    });
  });

  it('shares raise/notify debounce window between stageDownload and stageBatch', async () => {
    setTauriWindow();

    const useTestStore = createCombinedWindowTestStore();
    await useTestStore.getState().stageDownload(sampleStaged);
    windowFake.ops.length = 0;
    vi.mocked(sendNotification).mockClear();

    await useTestStore.getState().stageBatch(sampleBatch);

    expect(useTestStore.getState().stagedBatch).toEqual(sampleBatch);
    expect(windowFake.ops).toEqual([]);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('resets alwaysOnTop to false on clearStagedBatch only when no stagedDownload is open', async () => {
    setTauriWindow();

    const useTestStore = createCombinedWindowTestStore();
    await useTestStore.getState().stageBatch(sampleBatch);
    await useTestStore.getState().clearStagedBatch();

    expect(useTestStore.getState().stagedBatch).toBeNull();
    expect(windowFake.ops.at(-1)).toBe('setAlwaysOnTop:false');

    _resetWindowAttentionForTesting();
    windowFake.ops.length = 0;
    await useTestStore.getState().stageDownload(sampleStaged);
    await useTestStore.getState().stageBatch(sampleBatch);
    windowFake.ops.length = 0;

    await useTestStore.getState().clearStagedBatch();
    expect(useTestStore.getState().stagedBatch).toBeNull();
    expect(windowFake.ops).not.toContain('setAlwaysOnTop:false');

    await useTestStore.getState().clearStagedDownload();
    expect(useTestStore.getState().stagedDownload).toBeNull();
    expect(windowFake.ops.at(-1)).toBe('setAlwaysOnTop:false');
  });

  it('keeps alwaysOnTop true on clearStagedDownload while stagedBatch is open', async () => {
    setTauriWindow();

    const useTestStore = createCombinedWindowTestStore();
    await useTestStore.getState().stageDownload(sampleStaged);
    await useTestStore.getState().stageBatch(sampleBatch);
    windowFake.ops.length = 0;

    await useTestStore.getState().clearStagedDownload();
    expect(useTestStore.getState().stagedDownload).toBeNull();
    expect(windowFake.ops).not.toContain('setAlwaysOnTop:false');

    await useTestStore.getState().clearStagedBatch();
    expect(useTestStore.getState().stagedBatch).toBeNull();
    expect(windowFake.ops.at(-1)).toBe('setAlwaysOnTop:false');
  });
});
