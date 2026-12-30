import { describe, it, expect } from 'vitest';
import type { Aria2Download } from '@/lib/aria2Client';
import {
  findDuplicateDownload,
  normalizeUrlForDuplicateCheck,
  type DuplicateDetectionState,
} from './duplicateDetection';

function makeDownload(overrides: Partial<Aria2Download> & { gid: string }): Aria2Download {
  return {
    status: 'complete',
    totalLength: '1024',
    completedLength: '1024',
    downloadSpeed: '0',
    dir: '/downloads',
    files: [
      {
        path: '/downloads/sample.iso',
        length: '1024',
        completedLength: '1024',
        uris: [{ status: 'used', uri: 'https://cdn.example.com/sample.iso' }],
      },
    ],
    ...overrides,
  };
}

function emptyState(): DuplicateDetectionState {
  return {
    active: [],
    completed: [],
    failed: [],
    downloadMetadata: {},
  };
}

describe('normalizeUrlForDuplicateCheck', () => {
  it('lowercases scheme/host and strips #hash', () => {
    expect(
      normalizeUrlForDuplicateCheck('HTTPS://CDN.Example.COM/path/file.iso?v=1#section')
    ).toBe('https://cdn.example.com/path/file.iso?v=1');
  });

  it('skips loopback range-proxy URIs', () => {
    expect(
      normalizeUrlForDuplicateCheck('http://127.0.0.1:43210/stream/abc-123')
    ).toBeNull();
    expect(
      normalizeUrlForDuplicateCheck('http://127.0.0.1:43210/stream/abc-123?token=xyz')
    ).toBeNull();
    expect(
      normalizeUrlForDuplicateCheck('http://[::1]:49152/stream/tok')
    ).toBeNull();
  });

  it('rejects non-http URLs', () => {
    expect(normalizeUrlForDuplicateCheck('file:///etc/passwd')).toBeNull();
    expect(normalizeUrlForDuplicateCheck('not a url')).toBeNull();
  });
});

describe('findDuplicateDownload', () => {
  it('matches normalized URL across metadata and aria2 uri', () => {
    const dl = makeDownload({ gid: 'g-1', status: 'complete' });
    const state: DuplicateDetectionState = {
      ...emptyState(),
      completed: [dl],
      downloadMetadata: {
        'g-1': {
          downloadUrl: 'https://cdn.example.com/sample.iso',
        },
      },
    };

    const match = findDuplicateDownload(
      { url: 'HTTPS://CDN.EXAMPLE.COM/sample.iso#top' },
      state
    );
    expect(match).toEqual({
      download: dl,
      matchReason: 'url',
      status: 'complete',
      filePath: '/downloads/sample.iso',
    });
  });

  it('matches case-insensitive filename and positive matching totalLength', () => {
    const dl = makeDownload({
      gid: 'g-2',
      status: 'active',
      totalLength: '4096',
      files: [
        {
          path: '/downloads/Ubuntu.ISO',
          length: '4096',
          completedLength: '512',
          uris: [{ status: 'used', uri: 'https://mirror-a.example.com/ubuntu.iso' }],
        },
      ],
    });
    const state: DuplicateDetectionState = {
      ...emptyState(),
      active: [dl],
    };

    const match = findDuplicateDownload(
      {
        url: 'https://mirror-b.example.com/ubuntu.iso',
        filename: 'ubuntu.iso',
        fileSize: 4096,
      },
      state
    );
    expect(match?.matchReason).toBe('name_and_size');
    expect(match?.download.gid).toBe('g-2');
    expect(match?.status).toBe('active');
  });

  it('does not false-positive when candidate or existing file size is zero', () => {
    const dl = makeDownload({
      gid: 'g-zero',
      totalLength: '0',
      files: [
        {
          path: '/downloads/same.zip',
          length: '0',
          completedLength: '0',
          uris: [{ status: 'used', uri: 'https://a.example.com/same.zip' }],
        },
      ],
    });
    const state: DuplicateDetectionState = {
      ...emptyState(),
      failed: [dl],
    };

    expect(
      findDuplicateDownload(
        { url: 'https://b.example.com/same.zip', filename: 'same.zip', fileSize: 0 },
        state
      )
    ).toBeNull();
  });

  it('skips replaceGid so redownloading an item does not warn about itself', () => {
    const dl = makeDownload({ gid: 'g-replace' });
    const state: DuplicateDetectionState = {
      ...emptyState(),
      completed: [dl],
      downloadMetadata: {
        'g-replace': { downloadUrl: 'https://cdn.example.com/sample.iso' },
      },
    };

    expect(
      findDuplicateDownload(
        { url: 'https://cdn.example.com/sample.iso', replaceGid: 'g-replace' },
        state
      )
    ).toBeNull();
  });

  it('skips companion audio and subtitle rows', () => {
    const audioDl = makeDownload({
      gid: 'g-audio',
      files: [
        {
          path: '/downloads/video.audio.m4a',
          length: '1024',
          completedLength: '1024',
          uris: [{ status: 'used', uri: 'https://cdn.example.com/audio.m4a' }],
        },
      ],
    });
    const subDl = makeDownload({
      gid: 'g-sub',
      files: [
        {
          path: '/downloads/video.en.vtt',
          length: '1024',
          completedLength: '1024',
          uris: [{ status: 'used', uri: 'https://cdn.example.com/sub.vtt' }],
        },
      ],
    });
    const state: DuplicateDetectionState = {
      ...emptyState(),
      completed: [audioDl, subDl],
      downloadMetadata: {
        'g-audio': {
          downloadUrl: 'https://cdn.example.com/audio.m4a',
          isCompanionAudio: true,
        },
        'g-sub': {
          downloadUrl: 'https://cdn.example.com/sub.vtt',
          companionVideoGid: 'g-vid',
        },
      },
    };

    expect(
      findDuplicateDownload({ url: 'https://cdn.example.com/audio.m4a' }, state)
    ).toBeNull();
    expect(
      findDuplicateDownload({ url: 'https://cdn.example.com/sub.vtt' }, state)
    ).toBeNull();
  });

  it('ignores loopback range proxy URIs during URL matching', () => {
    const dl = makeDownload({
      gid: 'g-proxy',
      files: [
        {
          path: '/downloads/stream.mp4',
          length: '1024',
          completedLength: '1024',
          uris: [{ status: 'used', uri: 'http://127.0.0.1:45555/stream/token-1' }],
        },
      ],
    });
    const ipv6Dl = makeDownload({
      gid: 'g-proxy-v6',
      files: [
        {
          path: '/downloads/stream-v6.mp4',
          length: '1024',
          completedLength: '1024',
          uris: [{ status: 'used', uri: 'http://[::1]:49152/stream/tok' }],
        },
      ],
    });
    const state: DuplicateDetectionState = {
      ...emptyState(),
      active: [dl, ipv6Dl],
    };

    expect(
      findDuplicateDownload({ url: 'http://127.0.0.1:45555/stream/token-1' }, state)
    ).toBeNull();
    expect(
      findDuplicateDownload({ url: 'http://[::1]:49152/stream/tok' }, state)
    ).toBeNull();
  });
});
