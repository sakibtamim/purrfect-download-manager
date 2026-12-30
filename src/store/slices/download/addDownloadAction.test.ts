import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAddDownloadAction } from './addDownloadAction';
import type { DownloadSliceContext } from './runtimeState';
import { aria2Client } from '@/lib/aria2Client';
import * as coreApi from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@/lib/aria2Client', () => ({
  aria2Client: {
    addUri: vi.fn().mockResolvedValue('gid-1'),
    getGlobalOption: vi.fn().mockResolvedValue({ dir: '/tmp' }),
  },
}));

describe('addDownloadAction - fail-closed proxy resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('rejects download and does not call aria2Client.addUri when resolve_aria2_proxy_options fails', async () => {
    vi.mocked(coreApi.invoke).mockImplementation(async (cmd) => {
      if (cmd === 'resolve_aria2_proxy_options') {
        throw new Error('Proxy forwarder failed');
      }
      return undefined;
    });

    const ctx = {
      set: vi.fn(),
      get: () => ({
        defaultDownloadDir: '/tmp',
        splitConnections: 16,
        dynamicConnections: false,
        autoOpenProgressWindow: false,
        fetchDownloads: vi.fn().mockResolvedValue(undefined),
      }),
      bumpMutationGeneration: vi.fn(),
      reservedFilenames: new Set<string>(),
      resolveUniqueFilename: vi.fn(async (name: string) => ({ uniqueName: name })),
    } as unknown as DownloadSliceContext;

    const addDownload = createAddDownloadAction(ctx);

    await expect(
      addDownload('https://example.com/file.zip', [], '/tmp', 'file.zip')
    ).rejects.toThrow(/Proxy forwarder failed/);
    expect(aria2Client.addUri).not.toHaveBeenCalled();
  });
});
