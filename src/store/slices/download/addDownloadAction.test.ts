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
    addDownloadGuarded: vi.fn().mockResolvedValue('gid-1'),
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

  it('rejects download when addDownloadGuarded fails closed (e.g. proxy or SSRF error)', async () => {
    vi.mocked(aria2Client.addDownloadGuarded).mockRejectedValueOnce(new Error('Proxy forwarder failed'));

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

  it('respects skipAutoRoute and falls back to defaultDownloadDir instead of routing rules', async () => {
    vi.mocked(coreApi.invoke).mockImplementation(async (cmd) => {
      if (cmd === 'resolve_aria2_proxy_options') return {};
      return undefined;
    });

    const ctx = {
      set: vi.fn(),
      get: () => ({
        defaultDownloadDir: '/downloads/default',
        autoRouteByCategory: true,
        categoryFolders: { archives: '/downloads/archives' },
        folderRules: [
          {
            id: 'r1',
            matchType: 'domain',
            pattern: 'example.com',
            targetDir: '/downloads/example',
            enabled: true,
          },
        ],
        splitConnections: 16,
        dynamicConnections: false,
        autoOpenProgressWindow: false,
        fetchDownloads: vi.fn().mockResolvedValue(undefined),
      }),
      bumpMutationGeneration: vi.fn(),
      reservedFilenames: new Set<string>(),
      resolveUniqueFilename: vi.fn(async (name: string) => ({ uniqueName: name })),
    } as unknown as DownloadSliceContext;

    const capturedCalls: Array<{
      url: string;
      dir?: string;
      out?: string;
      extraOptions?: Record<string, string>;
    }> = [];
    vi.mocked(aria2Client.addDownloadGuarded).mockImplementationOnce(async (params) => {
      capturedCalls.push({
        url: params.url,
        dir: params.dir,
        out: params.out,
        extraOptions: params.extraOptions,
      });
      return 'gid-skip-route';
    });

    const addDownload = createAddDownloadAction(ctx);
    await addDownload(
      'https://example.com/archive.zip',
      [],
      '',
      'archive.zip',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { skipAutoRoute: true }
    );

    const allowedKeys = new Set([
      'split',
      'max-connection-per-server',
      'min-split-size',
      'stream-piece-selector',
      'max-download-limit',
      'continue',
      'auto-file-renaming',
      'allow-overwrite',
    ]);
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0].url).toBe('https://example.com/archive.zip');
    expect(capturedCalls[0].dir).toBe('/downloads/default');
    expect(capturedCalls[0].out).toBe('archive.zip');
    expect(Object.keys(capturedCalls[0].extraOptions ?? {})).not.toContain('check-certificate');
    expect(
      Object.keys(capturedCalls[0].extraOptions ?? {}).every((k) => allowedKeys.has(k))
    ).toBe(true);
  });

  it('re-evaluates target directory after HEAD resolves Content-Disposition filename', async () => {
    vi.mocked(coreApi.invoke).mockImplementation(async (cmd) => {
      if (cmd === 'resolve_aria2_proxy_options') return {};
      if (cmd === 'fetch_public_url') {
        return {
          ok: true,
          status: 200,
          finalUrl: 'https://cdn.redirected.org/blob',
          headers: {
            'content-disposition': 'attachment; filename="installer.tar.gz"',
          },
        };
      }
      return undefined;
    });

    const ctx = {
      set: vi.fn(),
      get: () => ({
        defaultDownloadDir: '/downloads/default',
        autoRouteByCategory: true,
        categoryFolders: { archives: '/downloads/archives' },
        folderRules: [
          {
            id: 'r-targz',
            matchType: 'extension',
            pattern: 'tar.gz',
            targetDir: '/downloads/tarballs',
            enabled: true,
          },
        ],
        splitConnections: 16,
        dynamicConnections: false,
        autoOpenProgressWindow: false,
        fetchDownloads: vi.fn().mockResolvedValue(undefined),
      }),
      bumpMutationGeneration: vi.fn(),
      reservedFilenames: new Set<string>(),
      resolveUniqueFilename: vi.fn(async (name: string) => ({ uniqueName: name })),
    } as unknown as DownloadSliceContext;

    const capturedCalls: Array<{ url: string; dir?: string; out?: string }> = [];
    vi.mocked(aria2Client.addDownloadGuarded).mockImplementationOnce(async (params) => {
      capturedCalls.push({ url: params.url, dir: params.dir, out: params.out });
      return 'gid-head-route';
    });

    const addDownload = createAddDownloadAction(ctx);
    await addDownload('https://example.com/download?id=42', []);

    expect(capturedCalls).toEqual([
      {
        url: 'https://example.com/download?id=42',
        dir: '/downloads/tarballs',
        out: 'installer.tar.gz',
      },
    ]);
  });
});
