import { describe, it, expect } from 'vitest';
import { resolveConnectionEndpoint, resolveActiveTransferDisplay } from './download-details-panel';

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
