import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Aria2Download } from '@/lib/aria2Client';

const mockInvoke = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { applyDownloadQuarantineBestEffort, resolveQuarantineUrls } from './metaRehydration';
import { runCompletionActionsOnce } from '@/components/progress/progressHelpers';
import { _resetMetaStoreForTesting, invalidateMetaCache } from './runtimeState';
import { aria2Client } from '@/lib/aria2Client';
import { createDownloadTestStore, seedMeta, stubDefaultAria2 } from '../downloadSliceTestHarness';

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

describe('metaRehydration key-sweep caching', () => {
  beforeEach(() => {
    _resetMetaStoreForTesting();
    stubDefaultAria2();
  });

  it('sweeps metaStore.keys() and historical entries once across repeated polls until invalidated', async () => {
    const metaStore = await seedMeta({
      'hist-1': {
        status: 'complete',
        totalLength: '5000',
        completedLength: '5000',
        title: 'hist-1.bin',
        path: '/downloads/hist-1.bin',
        dir: '/downloads',
        addedAt: 1700000000000,
      },
      'hist-2': {
        status: 'complete',
        totalLength: '8000',
        completedLength: '8000',
        title: 'hist-2.bin',
        path: '/downloads/hist-2.bin',
        dir: '/downloads',
        addedAt: 1700000001000,
      },
    });
    const keysSpy = vi.spyOn(metaStore, 'keys');
    const getSpy = vi.spyOn(metaStore, 'get');
    vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockResolvedValue({
      active: [],
      waiting: [],
      stopped: [],
      stats: { downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' },
    });

    const store = createDownloadTestStore();
    await store.getState().fetchDownloads();
    expect(keysSpy).toHaveBeenCalledTimes(1);
    const getCallsAfterFirst = getSpy.mock.calls.length;
    expect(store.getState().completed).toHaveLength(2);

    // Subsequent steady-state polls must skip full keys() sweep and per-entry get() reads
    await store.getState().fetchDownloads();
    await store.getState().fetchDownloads();
    expect(keysSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(getCallsAfterFirst);
    expect(store.getState().completed).toHaveLength(2);

    // Explicit invalidation triggers a fresh sweep
    invalidateMetaCache();
    await store.getState().fetchDownloads();
    expect(keysSpy).toHaveBeenCalledTimes(2);

    // Adding a new entry updates the index without forcing a keys() sweep
    await metaStore.set('hist-3', {
      status: 'complete',
      totalLength: '9000',
      completedLength: '9000',
      title: 'hist-3.bin',
      path: '/downloads/hist-3.bin',
      dir: '/downloads',
      addedAt: 1700000002000,
    });
    await store.getState().fetchDownloads();
    expect(keysSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().completed.some((d) => d.gid === 'hist-3')).toBe(true);

    // Deleting an entry removes it from cached index cleanly
    await metaStore.delete('hist-3');
    await store.getState().fetchDownloads();
    expect(keysSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().completed.some((d) => d.gid === 'hist-3')).toBe(false);
  });

  it('does not commit a stale metaStore.keys() snapshot when concurrent set/delete occurs in flight', async () => {
    const metaStore = await seedMeta({
      'old-1': {
        status: 'complete',
        totalLength: '1000',
        completedLength: '1000',
        title: 'old-1.bin',
        path: '/downloads/old-1.bin',
        dir: '/downloads',
        addedAt: 1700000000000,
      },
    });
    vi.spyOn(aria2Client, 'fetchStatusSnapshot').mockResolvedValue({
      active: [],
      waiting: [],
      stopped: [],
      stats: { downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' },
    });

    let resolveKeys!: (keys: string[]) => void;
    const keysSpy = vi.spyOn(metaStore, 'keys').mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolveKeys = resolve;
        })
    );

    const store = createDownloadTestStore();
    const firstFetch = store.getState().fetchDownloads();
    await vi.waitFor(() => expect(keysSpy).toHaveBeenCalledTimes(1));

    // Concurrent set & delete while metaStore.keys() is pending
    await metaStore.set('concurrent-new', {
      status: 'complete',
      totalLength: '2000',
      completedLength: '2000',
      title: 'concurrent-new.bin',
      path: '/downloads/concurrent-new.bin',
      dir: '/downloads',
      addedAt: 1700000001000,
    });
    await metaStore.delete('old-1');

    // Now resolve the stale snapshot containing only 'old-1'
    resolveKeys(['old-1']);
    await firstFetch;

    // Next poll must NOT rely on the stale snapshot; it must see 'concurrent-new' and not 'old-1'
    await store.getState().fetchDownloads();
    expect(keysSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().completed.some((d) => d.gid === 'concurrent-new')).toBe(true);
    expect(store.getState().completed.some((d) => d.gid === 'old-1')).toBe(false);
  });
});
