import { describe, it, expect, beforeEach } from 'vitest';
import {
  decodeBitfield,
  buildSegmentBuckets,
  isLoopbackProxyUri,
  mapServerRows,
  formatMaskedUpstreamLabel,
  resolveEmptyServerStatusLabel,
  formatProgressTitle,
  clampSpeedLimitKbps,
  parseAria2LimitToKbps,
  resolveProgressStatusLabel,
  runCompletionActionsOnce,
  MAX_EXECUTED_COMPLETION_GIDS,
  _resetCompletionGuardForTesting,
} from './progressHelpers';

describe('progressHelpers', () => {
  beforeEach(() => {
    _resetCompletionGuardForTesting();
  });

  it('decodes hex bitfield strings and clamps to numPieces', () => {
    // 0xA = 1010, 0x5 = 0101
    expect(decodeBitfield('a5', 8)).toEqual([
      true, false, true, false,
      false, true, false, true,
    ]);
    expect(decodeBitfield('ff', 5)).toEqual([true, true, true, true, true]);
    expect(decodeBitfield('', 10)).toEqual([]);
    expect(decodeBitfield('ff', 0)).toEqual([]);
  });

  it('aggregates bitfield pieces into horizontal segment bucket ratios', () => {
    // 0xF0 = 1111 0000 -> 2 buckets => [1, 0]
    expect(buildSegmentBuckets('f0', 8, 2)).toEqual([1, 0]);
    // 0xA0 = 1010 0000 -> 2 buckets => [0.5, 0]
    expect(buildSegmentBuckets('a0', 8, 2)).toEqual([0.5, 0]);
    // Caps bucket count to numPieces when fewer pieces than requested buckets
    expect(buildSegmentBuckets('c', 2, 48)).toEqual([1, 1]);
    expect(buildSegmentBuckets('', 10, 48)).toEqual([]);
  });

  it('maps aria2.getServers output into honest rows without fabricated byte counts', () => {
    const rows = mapServerRows([
      {
        index: '1',
        servers: [
          {
            uri: 'https://origin.example.com/file.iso',
            currentUri: 'https://cdn1.example.com/file.iso',
            downloadSpeed: '2048000',
          },
          {
            uri: 'https://mirror.example.com/file.iso',
            currentUri: '',
            downloadSpeed: '0',
          },
        ],
      },
    ]);

    expect(rows).toEqual([
      {
        index: 1,
        uri: 'https://cdn1.example.com/file.iso',
        speedBytesPerSec: 2048000,
        status: 'receiving',
      },
      {
        index: 2,
        uri: 'https://mirror.example.com/file.iso',
        speedBytesPerSec: 0,
        status: 'connected',
      },
    ]);
    expect(mapServerRows([])).toEqual([]);
    expect(mapServerRows(null)).toEqual([]);
  });

  it('masks internal loopback range proxy URLs and tokens with clean upstream host labels', () => {
    const proxyUri = 'http://127.0.0.1:34921/stream/53c39c47c8ce9999deadbeef';
    const proxiedServers = [
      {
        index: '1',
        servers: [
          {
            uri: proxyUri,
            currentUri: proxyUri,
            downloadSpeed: '512000',
          },
        ],
      },
    ];

    const withCdn = mapServerRows(
      proxiedServers,
      'https://rr3---sn-abc.googlevideo.com/videoplayback?expire=1700000000'
    );
    expect(withCdn).toEqual([
      {
        index: 1,
        uri: 'rr3---sn-abc.googlevideo.com (Range Proxy)',
        speedBytesPerSec: 512000,
        status: 'receiving',
      },
    ]);
    expect(withCdn[0].uri).not.toContain('127.0.0.1');
    expect(withCdn[0].uri).not.toContain('53c39c47c8ce');

    const withSourcePage = mapServerRows(proxiedServers, 'https://www.youtube.com/watch?v=abc123');
    expect(withSourcePage[0].uri).toBe('youtube.com (Range Proxy)');

    const withoutUpstream = mapServerRows(proxiedServers);
    expect(withoutUpstream[0].uri).toBe('PDM Range Proxy');

    // Never leaks a proxy URL even if passed as displayUpstreamUrl
    const withProxyUpstream = mapServerRows(proxiedServers, proxyUri);
    expect(withProxyUpstream[0].uri).toBe('PDM Range Proxy');
  });

  it('formats masked upstream labels and empty server status labels cleanly', () => {
    expect(formatMaskedUpstreamLabel('https://www.youtube.com/watch?v=abc')).toBe('youtube.com');
    expect(formatMaskedUpstreamLabel('http://127.0.0.1:34921/stream/secret')).toBe('Download server');
    expect(formatMaskedUpstreamLabel('')).toBe('Download server');

    expect(resolveEmptyServerStatusLabel('paused')).toBe('Paused');
    expect(resolveEmptyServerStatusLabel('waiting')).toBe('Waiting...');
    expect(resolveEmptyServerStatusLabel('active')).toBe('Connecting...');
    expect(resolveEmptyServerStatusLabel('error')).toBe('Stopped');
    expect(resolveEmptyServerStatusLabel('removed')).toBe('Stopped');
    expect(resolveEmptyServerStatusLabel(undefined)).toBe('No active connections');
  });

  it('formats compact progress window title with clamped percentage', () => {
    expect(formatProgressTitle(42.6, 'ubuntu.iso')).toBe('43% ubuntu.iso');
    expect(formatProgressTitle(-5, 'file.zip')).toBe('0% file.zip');
    expect(formatProgressTitle(150, 'movie.mp4')).toBe('100% movie.mp4');
    expect(formatProgressTitle(12, '   ')).toBe('12% Download');
  });

  it('clamps speed limits and parses aria2 max-download-limit units', () => {
    expect(clampSpeedLimitKbps(0)).toBe(1);
    expect(clampSpeedLimitKbps(-50)).toBe(1);
    expect(clampSpeedLimitKbps(2_000_000)).toBe(1_000_000);
    expect(clampSpeedLimitKbps(512.7)).toBe(513);

    expect(parseAria2LimitToKbps('0')).toBeNull();
    expect(parseAria2LimitToKbps('')).toBeNull();
    expect(parseAria2LimitToKbps('512K')).toBe(512);
    expect(parseAria2LimitToKbps('2M')).toBe(2048);
    expect(parseAria2LimitToKbps('10240')).toBe(10);
  });

  it('maps download states to concise IDM-style status labels', () => {
    expect(resolveProgressStatusLabel('active', 1024, 500)).toBe('Receiving data...');
    expect(resolveProgressStatusLabel('active', 0, 500)).toBe('Buffering / Flushing disk...');
    expect(resolveProgressStatusLabel('active', 0, 0)).toBe('Connecting...');
    expect(resolveProgressStatusLabel('waiting', 0, 0)).toBe('Waiting...');
    expect(resolveProgressStatusLabel('paused', 0, 100)).toBe('Paused');
    expect(resolveProgressStatusLabel('complete', 0, 100)).toBe('Complete');
    expect(resolveProgressStatusLabel('error', 0, 0)).toBe('Error');
    expect(resolveProgressStatusLabel('removed', 0, 0)).toBe('Cancelled');
  });

  it('executes completion actions at most once per GID', async () => {
    const events: string[] = [];
    const guard = new Set<string>();
    const deps = {
      notify: async (title: string, body: string) => {
        events.push(`notify:${title}:${body}`);
      },
      openFile: async (path: string) => {
        events.push(`open:${path}`);
      },
      revealInFolder: async (path?: string, dir?: string) => {
        events.push(`reveal:${path ?? ''}:${dir ?? ''}`);
      },
    };

    const first = await runCompletionActionsOnce(
      'gid-once',
      'file.zip',
      '/downloads/file.zip',
      '/downloads',
      { notifyOnComplete: true, openFileOnComplete: true, revealInFolderOnComplete: true },
      deps,
      guard
    );
    const second = await runCompletionActionsOnce(
      'gid-once',
      'file.zip',
      '/downloads/file.zip',
      '/downloads',
      { notifyOnComplete: true, openFileOnComplete: true, revealInFolderOnComplete: true },
      deps,
      guard
    );

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(events).toEqual([
      'notify:Download Complete:file.zip',
      'open:/downloads/file.zip',
      'reveal:/downloads/file.zip:/downloads',
    ]);
  });

  it('detects loopback proxy URIs across 127.0.0.1, localhost, and [::1] case-insensitively', () => {
    expect(isLoopbackProxyUri('http://127.0.0.1:34921/stream/abc')).toBe(true);
    expect(isLoopbackProxyUri('HTTP://LOCALHOST:8080/STREAM/abc?x=1')).toBe(true);
    expect(isLoopbackProxyUri('http://[::1]:9000/stream/tok?foo=bar')).toBe(true);
    expect(isLoopbackProxyUri('http://localhost/stream/tok')).toBe(true);
    expect(isLoopbackProxyUri('https://cdn.example.com/stream/tok')).toBe(false);
    expect(isLoopbackProxyUri('http://127.0.0.1:8080/other/tok')).toBe(false);
  });

  it('bounds executed completion GIDs to MAX_EXECUTED_COMPLETION_GIDS with FIFO eviction', async () => {
    const guard = new Set<string>();
    const noopDeps = {
      notify: async () => {},
      openFile: async () => {},
      revealInFolder: async () => {},
    };
    for (let i = 0; i < MAX_EXECUTED_COMPLETION_GIDS + 5; i++) {
      await runCompletionActionsOnce(
        `gid-${i}`,
        'f.zip',
        undefined,
        undefined,
        { notifyOnComplete: true },
        noopDeps,
        guard
      );
    }
    expect(guard.size).toBe(MAX_EXECUTED_COMPLETION_GIDS);
    expect(guard.has('gid-0')).toBe(false);
    expect(guard.has('gid-4')).toBe(false);
    expect(guard.has('gid-5')).toBe(true);
    expect(guard.has(`gid-${MAX_EXECUTED_COMPLETION_GIDS + 4}`)).toBe(true);
  });
});
