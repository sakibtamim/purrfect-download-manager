import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { StagedDownload } from '../types';
import { invoke } from '@tauri-apps/api/core';
import { UserAttentionType } from '@tauri-apps/api/window';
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
