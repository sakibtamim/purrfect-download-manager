import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Aria2Download } from '@/lib/aria2Client';

const mockInvoke = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { applyDownloadQuarantineBestEffort, resolveQuarantineUrls } from './metaRehydration';
import { runCompletionActionsOnce } from '@/components/progress/progressHelpers';

function makeDownload(uri?: string): Aria2Download {
  return {
    gid: 'gid-test-1',
    status: 'complete',
    totalLength: '100',
    completedLength: '100',
    downloadSpeed: '0',
    dir: '/home/user/Downloads',
    files: [
      {
        path: '/home/user/Downloads/file.exe',
        length: '100',
        completedLength: '100',
        uris: uri ? [{ status: 'used', uri }] : [],
      },
    ],
  };
}

describe('metaRehydration quarantine helpers', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it('prefers non-loopback downloadUrl, falls back to file uri then sourceUrl, and sets distinct referrerUrl', () => {
    const dl = makeDownload('http://127.0.0.1:49123/stream/abc123');
    expect(
      resolveQuarantineUrls(dl, {
        downloadUrl: 'https://cdn.example.com/setup.exe',
        sourceUrl: 'https://example.com/downloads',
      })
    ).toEqual({
      sourceUrl: 'https://cdn.example.com/setup.exe',
      referrerUrl: 'https://example.com/downloads',
    });

    // Rejects loopback range-proxy URI and falls back to sourceUrl
    expect(
      resolveQuarantineUrls(dl, {
        downloadUrl: 'http://127.0.0.1:49123/stream/abc123',
        sourceUrl: 'https://example.com/page',
      })
    ).toEqual({
      sourceUrl: 'https://example.com/page',
      referrerUrl: null,
    });

    // Uses file URI when downloadUrl is absent
    expect(
      resolveQuarantineUrls(makeDownload('https://files.example.org/app.zip'), {
        sourceUrl: 'https://example.org/list',
      })
    ).toEqual({
      sourceUrl: 'https://files.example.org/app.zip',
      referrerUrl: 'https://example.org/list',
    });

    // Omits non-http and loopback-only URLs
    expect(resolveQuarantineUrls(dl, null)).toEqual({
      sourceUrl: null,
      referrerUrl: null,
    });
  });

  it('applies quarantine before runCompletionActionsOnce openFile and handles invoke errors gracefully', async () => {
    const order: string[] = [];
    mockInvoke.mockImplementation(async (cmd: string) => {
      order.push(`invoke:${cmd}`);
      return undefined;
    });

    const dl = makeDownload('https://cdn.example.com/app.dmg');
    await applyDownloadQuarantineBestEffort(dl, '/home/user/Downloads/app.dmg', {
      sourceUrl: 'https://example.com/dl',
    });
    await runCompletionActionsOnce(
      'gid-order-1',
      'app.dmg',
      '/home/user/Downloads/app.dmg',
      '/home/user/Downloads',
      { notifyOnComplete: false, openFileOnComplete: true, revealInFolderOnComplete: false },
      {
        notify: async () => {
          order.push('notify');
        },
        openFile: async () => {
          order.push('openFile');
        },
        revealInFolder: async () => {
          order.push('reveal');
        },
      },
      new Set()
    );

    expect(order).toEqual(['invoke:mark_download_quarantine', 'openFile']);
    expect(mockInvoke).toHaveBeenCalledWith('mark_download_quarantine', {
      path: '/home/user/Downloads/app.dmg',
      sourceUrl: 'https://cdn.example.com/app.dmg',
      referrerUrl: 'https://example.com/dl',
    });

    // Error handling: never throws
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockInvoke.mockRejectedValueOnce(new Error('xattr unsupported'));
    await expect(
      applyDownloadQuarantineBestEffort(dl, '/home/user/Downloads/app.dmg', null)
    ).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
