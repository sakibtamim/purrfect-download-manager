import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Aria2Download } from '@/lib/aria2Client';

const mockStoreState = vi.hoisted(() => ({
  selectedDownloadId: null as string | null,
  active: [] as Aria2Download[],
  completed: [] as Aria2Download[],
  failed: [] as Aria2Download[],
  downloadMetadata: {} as Record<string, { sourceUrl?: string; downloadUrl?: string }>,
  isPlayfulMode: false,
  speedUnit: 'MBps' as const,
  setSelectedDownload: vi.fn(),
  deleteDownload: vi.fn(),
  redownload: vi.fn(),
  setDownloadSpeedLimit: vi.fn(),
}));

vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (s: typeof mockStoreState) => unknown) => selector(mockStoreState),
    { getState: () => mockStoreState }
  ),
}));

import {
  DownloadDetailsPanel,
  parseKbpsInputToBytes,
  resolveConnectionEndpoint,
  resolveActiveTransferDisplay,
} from './download-details-panel';
import { OverviewTab } from './download-details/overview-tab';

describe('resolveConnectionEndpoint', () => {
  it('maps local range proxy URI to upstream CDN host from downloadUrl', () => {
    const endpoint = resolveConnectionEndpoint('http://127.0.0.1:38901/stream/abc', {
      downloadUrl: 'https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?expire=1700000000&itag=137',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });

    expect(endpoint).toEqual({
      host: 'rr4---sn-jpgjax-q5je7.googlevideo.com',
      protocol: 'HTTPS',
      port: '443',
      viaProxy: true,
    });
  });

  it('falls back to sourceUrl when downloadUrl is missing or invalid', () => {
    const endpoint = resolveConnectionEndpoint('http://127.0.0.1:38901/stream/abc', {
      downloadUrl: 'not-a-valid-url',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });

    expect(endpoint).toEqual({
      host: 'www.youtube.com',
      protocol: 'HTTPS',
      port: '443',
      viaProxy: true,
    });
  });

  it('falls back to Local Range Proxy when no upstream URL parses cleanly', () => {
    const endpoint = resolveConnectionEndpoint('http://127.0.0.1:38901/stream/abc', {
      downloadUrl: 'http://127.0.0.1:38901/stream/other',
    });

    expect(endpoint).toEqual({
      host: 'Local Range Proxy',
      protocol: 'HTTPS',
      port: '443',
      viaProxy: true,
    });
  });

  it('parses non-proxy URLs directly with viaProxy false', () => {
    expect(resolveConnectionEndpoint('https://cdn.example.com/archive.tar.gz')).toEqual({
      host: 'cdn.example.com',
      protocol: 'HTTPS',
      port: '443',
      viaProxy: false,
    });

    expect(resolveConnectionEndpoint('http://mirror.example.org:8080/file.iso')).toEqual({
      host: 'mirror.example.org',
      protocol: 'HTTP',
      port: '8080',
      viaProxy: false,
    });
  });

  it('handles malformed non-proxy URIs gracefully', () => {
    expect(resolveConnectionEndpoint('not-a-url')).toEqual({
      host: 'Unknown',
      protocol: 'HTTP',
      port: 'Unknown',
      viaProxy: false,
    });
  });
});

describe('resolveActiveTransferDisplay', () => {
  it('formats live speed and singular/plural split connection count when speed > 0', () => {
    expect(resolveActiveTransferDisplay(1024 * 1024 * 5, 1024, 8, 'MBps')).toEqual({
      primary: '5 MB/s',
      secondary: '• 8 split connections',
    });

    expect(resolveActiveTransferDisplay(125_000, 500, 1, 'Mbps')).toEqual({
      primary: '1 Mbps',
      secondary: '• 1 split connection',
    });

    expect(resolveActiveTransferDisplay(1024, 0, 0, 'MBps')).toEqual({
      primary: '1 KB/s',
      secondary: '• 1 split connection',
    });
  });

  it('shows Buffering / Flushing disk... when speed === 0 and completedLength > 0', () => {
    expect(resolveActiveTransferDisplay(0, 1024 * 1024, 16, 'MBps')).toEqual({
      primary: 'Buffering / Flushing disk...',
      secondary: '• 16 active sockets • Waiting on I/O',
    });

    expect(resolveActiveTransferDisplay(0, 512, 1, 'MBps')).toEqual({
      primary: 'Buffering / Flushing disk...',
      secondary: '• 1 active socket • Waiting on I/O',
    });

    expect(resolveActiveTransferDisplay(0, 512, 0, 'MBps')).toEqual({
      primary: 'Buffering / Flushing disk...',
      secondary: '• Waiting on disk/network I/O',
    });
  });

  it('shows Connecting... only when speed === 0 and completedLength === 0', () => {
    expect(resolveActiveTransferDisplay(0, 0, 4, 'MBps')).toEqual({
      primary: 'Connecting...',
      secondary: '• Negotiating stream...',
    });

    expect(resolveActiveTransferDisplay(0, 0, 0, 'MBps')).toEqual({
      primary: 'Connecting...',
      secondary: '',
    });
  });
});

describe('DownloadDetailsPanel URL sanitization, keying & ARIA', () => {
  const baseDownload: Aria2Download = {
    gid: 'gid-1',
    status: 'complete',
    totalLength: '1048576',
    completedLength: '1048576',
    downloadSpeed: '0',
    dir: '/downloads',
    addedAt: Date.now(),
    files: [
      {
        path: '/downloads/archive.zip',
        length: '1048576',
        completedLength: '1048576',
        uris: [{ status: 'used', uri: 'https://example.com/archive.zip' }],
      },
    ],
  };

  beforeEach(() => {
    mockStoreState.selectedDownloadId = null;
    mockStoreState.active = [];
    mockStoreState.completed = [];
    mockStoreState.failed = [];
    mockStoreState.downloadMetadata = {};
  });

  it('blocks non-HTTP(S) URLs and "Unknown URL" from rendering an <a href> in OverviewTab', () => {
    const blockedUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'Unknown URL',
    ];

    for (const displayUrl of blockedUrls) {
      const html = renderToStaticMarkup(
        React.createElement(OverviewTab, {
          download: baseDownload,
          activeTransferDisplay: { primary: 'Finished', secondary: '• Status: Done' },
          progress: 100,
          completedLength: 1048576,
          totalLength: 1048576,
          eta: null,
          isMuxing: false,
          ext: 'zip',
          filePath: '/downloads/archive.zip',
          displayUrl,
          copiedPath: false,
          copiedUrl: false,
          onCopyPath: () => {},
          onCopyUrl: () => {},
          checksumOpt: null,
          isChecksumError: false,
          hashAlgo: 'SHA-256',
          hashDigest: 'No hash specified',
        })
      );

      expect(html).not.toContain('<a ');
      expect(html).not.toContain('href=');
      expect(html).toContain('<span');
    }

    const safeHtml = renderToStaticMarkup(
      React.createElement(OverviewTab, {
        download: baseDownload,
        activeTransferDisplay: { primary: 'Finished', secondary: '• Status: Done' },
        progress: 100,
        completedLength: 1048576,
        totalLength: 1048576,
        eta: null,
        isMuxing: false,
        ext: 'zip',
        filePath: '/downloads/archive.zip',
        displayUrl: 'https://example.com/archive.zip',
        copiedPath: false,
        copiedUrl: false,
        onCopyPath: () => {},
        onCopyUrl: () => {},
        checksumOpt: null,
        isChecksumError: false,
        hashAlgo: 'SHA-256',
        hashDigest: 'No hash specified',
      })
    );
    expect(safeHtml).toContain('<a ');
    expect(safeHtml).toContain('href="https://example.com/archive.zip"');
  });

  it('keys inner content by selectedDownloadId to reset local state on selection switch and emits ARIA roles', () => {
    const dl1: Aria2Download = { ...baseDownload, gid: 'gid-alpha' };
    const dl2: Aria2Download = {
      ...baseDownload,
      gid: 'gid-beta',
      files: [
        {
          path: '/downloads/malicious.bin',
          length: '1024',
          completedLength: '1024',
          uris: [{ status: 'used', uri: 'javascript:alert(document.domain)' }],
        },
      ],
    };

    mockStoreState.selectedDownloadId = 'gid-alpha';
    mockStoreState.completed = [dl1, dl2];

    const element1 = React.createElement(DownloadDetailsPanel);
    const html1 = renderToStaticMarkup(element1);
    expect(html1).toContain('role="tablist"');
    expect(html1).toContain('role="tab"');
    expect(html1).toContain('aria-selected="true"');
    expect(html1).toContain('aria-label="Delete Download"');
    expect(html1).toContain('aria-label="Close details panel"');
    expect(html1).toContain('href="https://example.com/archive.zip"');
    expect(html1).toContain('GID: gid-alpha');

    mockStoreState.selectedDownloadId = 'gid-beta';

    const element2 = React.createElement(DownloadDetailsPanel);
    const html2 = renderToStaticMarkup(element2);
    expect(html2).toContain('GID: gid-beta');
    expect(html2).not.toContain('href="javascript:');
    expect(html2).not.toContain('<a ');
  });
});

describe('parseKbpsInputToBytes and OverviewTab speed limit input', () => {
  it('converts KB/s input strings to bytes/sec and rejects invalid values', () => {
    expect(parseKbpsInputToBytes('')).toBe('0');
    expect(parseKbpsInputToBytes('0')).toBe('0');
    expect(parseKbpsInputToBytes('512')).toBe('524288');
    expect(parseKbpsInputToBytes(' 1024 ')).toBe('1048576');
    expect(() => parseKbpsInputToBytes('-5')).toThrow(/non-negative/i);
    expect(() => parseKbpsInputToBytes('12.5')).toThrow(/non-negative/i);
    expect(() => parseKbpsInputToBytes('999999999999999')).toThrow(/too large|non-negative/i);
    expect(() => parseKbpsInputToBytes('abc')).toThrow(/non-negative/i);
  });

  it('renders inline speed limit input when canEditSpeedLimit is true', () => {
    const dl: Aria2Download = {
      gid: 'gid-limit',
      status: 'active',
      totalLength: '1024',
      completedLength: '256',
      downloadSpeed: '128',
      dir: '/downloads',
      files: [{ path: '/downloads/a.bin', length: '1024', completedLength: '256', uris: [] }],
    };

    const html = renderToStaticMarkup(
      React.createElement(OverviewTab, {
        download: dl,
        activeTransferDisplay: { primary: '128 B/s', secondary: '• 1 split connection' },
        progress: 25,
        completedLength: 256,
        totalLength: 1024,
        eta: '6s',
        isMuxing: false,
        ext: 'bin',
        filePath: '/downloads/a.bin',
        displayUrl: 'https://example.com/a.bin',
        copiedPath: false,
        copiedUrl: false,
        onCopyPath: vi.fn(),
        onCopyUrl: vi.fn(),
        checksumOpt: null,
        isChecksumError: false,
        hashAlgo: 'SHA-256',
        hashDigest: 'No hash specified',
        canEditSpeedLimit: true,
        speedLimitInput: '512',
        speedLimitError: 'Invalid speed limit',
      })
    );

    expect(html).toContain('aria-label="Per-download speed limit in KB/s"');
    expect(html).toContain('value="512"');
    expect(html).toContain('Invalid speed limit');
  });
});
