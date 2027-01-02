import { describe, expect, it } from 'vitest';
import type { Aria2Download } from '@/lib/aria2Client';
import type { DownloadMetadata } from '@/store/types';
import {
  MAX_QUEUE_FILE_BYTES,
  parsePlainTextUrls,
  parseQueueFileContent,
  parseQueueJson,
  serializeQueueJson,
  serializeQueueTxt,
} from './queueImportExport';

function makeDownload(overrides: Partial<Aria2Download> & { gid: string; uri: string; path?: string }): Aria2Download {
  return {
    gid: overrides.gid,
    status: overrides.status ?? 'waiting',
    totalLength: overrides.totalLength ?? '0',
    completedLength: overrides.completedLength ?? '0',
    downloadSpeed: overrides.downloadSpeed ?? '0',
    dir: overrides.dir ?? '/home/user/Downloads',
    files: [
      {
        path: overrides.path ?? '/home/user/Downloads/file.bin',
        length: '0',
        completedLength: '0',
        uris: [{ status: 'used', uri: overrides.uri }],
      },
    ],
  };
}

describe('parsePlainTextUrls', () => {
  it('trims, skips blanks and comments, dedupes preserving order, and counts rejects', () => {
    const input = [
      '',
      '  # comment line',
      '  https://example.com/a.zip  ',
      'https://example.com/b.iso',
      'https://example.com/a.zip',
      'ftp://example.com/c.bin',
      'javascript:alert(1)',
      'http://127.0.0.1:49152/stream/abc123token',
      'HTTP://127.0.0.1:49152/stream/tok?x=1',
      'http://[::1]:49152/stream/tok#frag',
      'https://user:pass@example.com/secret.bin',
      'not a url',
      '   ',
      '# another comment',
      'http://example.org/d.tar.gz',
    ].join('\r\n');

    const result = parsePlainTextUrls(input);
    expect(result.items).toEqual([
      { url: 'https://example.com/a.zip' },
      { url: 'https://example.com/b.iso' },
      { url: 'http://example.org/d.tar.gz' },
    ]);
    expect(result.rejectedCount).toBe(7);
  });

  it('allows non-stream loopback HTTP URLs while blocking /stream/ proxy paths', () => {
    const input = [
      'http://127.0.0.1:8080/files/archive.zip',
      'HTTP://127.0.0.1:49152/stream/tok?x=1',
      'http://[::1]:49152/stream/tok',
    ].join('\n');

    const result = parsePlainTextUrls(input);
    expect(result.items).toEqual([{ url: 'http://127.0.0.1:8080/files/archive.zip' }]);
    expect(result.rejectedCount).toBe(2);
  });

  it('rejects oversized input over 2 MB', () => {
    const oversized = `https://example.com/${'a'.repeat(MAX_QUEUE_FILE_BYTES)}`;
    const result = parsePlainTextUrls(oversized);
    expect(result.items).toEqual([]);
    expect(result.rejectedCount).toBe(1);
  });
});

describe('parseQueueJson', () => {
  it('parses valid version 1 JSON, ignores untrusted dir/headers/cookies, and sanitizes filenames', () => {
    const raw = JSON.stringify({
      version: 1,
      items: [
        {
          url: 'https://example.com/archive.zip',
          filename: '../../etc/passwd',
          dir: '/etc',
          headers: ['Cookie: sid=secret', 'Authorization: Bearer tok', 'Proxy-Authorization: Basic abc'],
          cookies: 'sid=secret',
        },
        {
          url: 'https://example.com/plain.bin',
          filename: '..',
        },
        {
          url: 'https://example.com/unknown.bin',
          filename: 'Unknown',
        },
        {
          url: 'https://example.com/archive.zip',
          filename: 'duplicate.zip',
        },
        {
          url: 'http://127.0.0.1:50000/stream/proxy-id',
          filename: 'proxied.mp4',
        },
        {
          url: 'file:///etc/shadow',
        },
        null,
        'not-an-object',
        { url: 123 },
      ],
    });

    const result = parseQueueJson(raw);
    expect(result.items).toEqual([
      { url: 'https://example.com/archive.zip', filename: 'passwd' },
      { url: 'https://example.com/plain.bin' },
      { url: 'https://example.com/unknown.bin' },
    ]);
    expect(result.rejectedCount).toBe(5);
    for (const item of result.items) {
      expect(item).not.toHaveProperty('dir');
      expect(item).not.toHaveProperty('headers');
      expect(item).not.toHaveProperty('cookies');
    }
  });

  it('rejects malformed JSON, unsupported version, non-array items, and oversized payloads', () => {
    expect(parseQueueJson('{bad json')).toEqual({ items: [], rejectedCount: 1 });
    expect(parseQueueJson(JSON.stringify({ version: 2, items: [] }))).toEqual({
      items: [],
      rejectedCount: 1,
    });
    expect(parseQueueJson(JSON.stringify({ version: 1, items: {} }))).toEqual({
      items: [],
      rejectedCount: 1,
    });
    expect(parseQueueJson('[]')).toEqual({ items: [], rejectedCount: 1 });

    const oversized = JSON.stringify({
      version: 1,
      items: [{ url: `https://example.com/${'x'.repeat(MAX_QUEUE_FILE_BYTES)}` }],
    });
    expect(parseQueueJson(oversized)).toEqual({ items: [], rejectedCount: 1 });
  });
});

describe('parseQueueFileContent', () => {
  it('dispatches based on case-insensitive .json extension', () => {
    const jsonRes = parseQueueFileContent(
      'QUEUE.JSON',
      JSON.stringify({ version: 1, items: [{ url: 'https://example.com/one.bin' }] })
    );
    expect(jsonRes).toEqual({ items: [{ url: 'https://example.com/one.bin' }], rejectedCount: 0 });

    const txtRes = parseQueueFileContent('urls.txt', 'https://example.com/two.bin\n# note');
    expect(txtRes).toEqual({ items: [{ url: 'https://example.com/two.bin' }], rejectedCount: 0 });
  });
});

describe('serializeQueueTxt and serializeQueueJson', () => {
  const downloads: Aria2Download[] = [
    makeDownload({
      gid: '1',
      uri: 'https://example.com/a.zip',
      path: '/home/user/Downloads/a.zip',
    }),
    makeDownload({
      gid: '2',
      uri: 'http://127.0.0.1:41234/stream/proxy-only',
      path: '/home/user/Downloads/proxy-only.mp4',
    }),
    makeDownload({
      gid: '3',
      uri: 'http://127.0.0.1:41234/stream/rebound',
      path: '/home/user/Downloads/video.mp4',
    }),
    makeDownload({
      gid: '4',
      uri: 'https://example.com/a.zip',
      path: '/home/user/Downloads/a-dup.zip',
    }),
  ];

  const metadata: Record<string, DownloadMetadata> = {
    '3': {
      downloadUrl: 'https://cdn.example.com/video.mp4',
      title: 'My Video.mp4',
    },
  };

  it('serializes deduplicated non-proxy URLs as plain text', () => {
    expect(serializeQueueTxt(downloads, metadata)).toBe(
      ['https://example.com/a.zip', 'https://cdn.example.com/video.mp4'].join('\n')
    );
  });

  it('serializes versioned JSON excluding proxy URIs, dirs, and sensitive headers', () => {
    const raw = serializeQueueJson(downloads, metadata);
    const parsed = JSON.parse(raw);

    expect(parsed.version).toBe(1);
    expect(typeof parsed.exportedAt).toBe('string');
    expect(parsed.items).toEqual([
      { url: 'https://example.com/a.zip', filename: 'a.zip' },
      { url: 'https://cdn.example.com/video.mp4', filename: 'My Video.mp4' },
    ]);
    for (const item of parsed.items) {
      expect(item).not.toHaveProperty('dir');
      expect(item).not.toHaveProperty('headers');
      expect(item).not.toHaveProperty('cookies');
    }
  });
});
