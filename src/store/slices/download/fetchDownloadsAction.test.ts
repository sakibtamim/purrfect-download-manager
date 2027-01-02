import { describe, expect, it, vi } from 'vitest';
import type { Aria2Download } from '@/lib/aria2Client';
import { reconcileDownloadItem, reconcileDownloadList } from './fetchDownloadsAction';
import { createMuxProgressThrottler, MUX_PROGRESS_FLUSH_INTERVAL_MS } from '../muxRunner';

function makeDl(overrides: Partial<Aria2Download> = {}): Aria2Download {
  return {
    gid: 'gid-1',
    status: 'active',
    totalLength: '1000',
    completedLength: '250',
    downloadSpeed: '50',
    dir: '/downloads',
    files: [
      {
        path: '/downloads/a.bin',
        length: '1000',
        completedLength: '250',
        uris: [{ status: 'used', uri: 'https://example.com/a.bin' }],
      },
    ],
    ...overrides,
  };
}

describe('fetchDownloadsAction ref reconciliation', () => {
  it('reuses previous download and list references when fields are unchanged', () => {
    const prevItem = makeDl();
    const prevList = [prevItem];
    const nextItem = makeDl();

    const reconciledItem = reconcileDownloadItem(prevItem, nextItem);
    expect(reconciledItem).toBe(prevItem);
    expect(reconciledItem.files).toBe(prevItem.files);

    const reconciledList = reconcileDownloadList(prevList, [nextItem]);
    expect(reconciledList).toBe(prevList);
  });

  it('replaces changed items while preserving unchanged sibling and file references', () => {
    const unchanged = makeDl({ gid: 'gid-1', status: 'paused', downloadSpeed: '0' });
    const changedPrev = makeDl({ gid: 'gid-2', completedLength: '250' });
    const changedNext = makeDl({
      gid: 'gid-2',
      completedLength: '500',
      files: changedPrev.files.map((f) => ({ ...f })),
    });
    const prevList = [unchanged, changedPrev];

    const nextList = reconcileDownloadList(prevList, [makeDl({ gid: 'gid-1', status: 'paused', downloadSpeed: '0' }), changedNext]);
    expect(nextList).not.toBe(prevList);
    expect(nextList[0]).toBe(unchanged);
    expect(nextList[1]).not.toBe(changedPrev);
    expect(nextList[1].completedLength).toBe('500');
    expect(nextList[1].files).toBe(changedPrev.files);
  });
});

describe('createMuxProgressThrottler', () => {
  it('throttles updates to MUX_PROGRESS_FLUSH_INTERVAL_MS and skips unchanged pct', () => {
    let now = 1_000;
    const flushed: number[] = [];
    const onFlush = vi.fn((pct: number) => flushed.push(pct));
    const push = createMuxProgressThrottler(onFlush, MUX_PROGRESS_FLUSH_INTERVAL_MS, () => now);

    push(10);
    push(10); // same pct -> skipped
    now += 100;
    push(20); // within 250ms window -> skipped
    now += 150;
    push(20); // 250ms elapsed, new pct -> flushed
    now += 250;
    push(20); // same pct as last flushed -> skipped
    now += 10;
    push(35); // within 250ms -> skipped
    now += 240;
    push(35); // 250ms elapsed -> flushed
    now += 10;
    push(99); // terminal 99% bypasses throttle window immediately
    push(99); // duplicate 99% skipped

    expect(MUX_PROGRESS_FLUSH_INTERVAL_MS).toBe(250);
    expect(flushed).toEqual([10, 20, 35, 99]);
    expect(onFlush).toHaveBeenCalledTimes(4);
  });
});
