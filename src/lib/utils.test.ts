import { describe, it, expect } from 'vitest';
import {
  getFileCategory,
  validateChecksum,
  formatChecksum,
  formatSpeed,
  decodeFilename,
  parseContentDispositionFilename,
  formatDriveSpace,
  resolveSafeDriveDownloadPath,
  isSafeHttpUrl,
  isLoopbackRangeProxyUrl,
  isPublicHttpUrl,
  isYouTubePageUrl,
  isPlaylistLikeUrl,
  isDirectMediaUrl,
  isManifestUrl,
  sanitizeHeaderLines,
  sanitizeHeaderRecord,
  DetectedChecksum,
} from './utils';

describe('getFileCategory', () => {
  it('correctly categorizes software files', () => {
    expect(getFileCategory('app.deb')).toBe('software');
    expect(getFileCategory('setup.exe')).toBe('software');
    expect(getFileCategory('package.pkg')).toBe('software');
  });

  it('correctly categorizes media files', () => {
    expect(getFileCategory('video.mp4')).toBe('media');
    expect(getFileCategory('song.flac')).toBe('media');
    expect(getFileCategory('image.png')).toBe('media');
  });

  it('correctly categorizes document files', () => {
    expect(getFileCategory('document.pdf')).toBe('documents');
    expect(getFileCategory('notes.md')).toBe('documents');
  });

  it('correctly categorizes archive files', () => {
    expect(getFileCategory('archive.tar.gz')).toBe('archives');
    expect(getFileCategory('backup.7z')).toBe('archives');
    expect(getFileCategory('files.zip')).toBe('archives');
  });

  it('falls back to other for unknown or extensionless filenames', () => {
    expect(getFileCategory('unknown.xyz')).toBe('other');
    expect(getFileCategory('mp4')).toBe('other');
    expect(getFileCategory('/downloads/pdf')).toBe('other');
    expect(getFileCategory('.gitignore')).toBe('other');
    expect(getFileCategory('README')).toBe('other');
  });
});

describe('validateChecksum', () => {
  it('validates correct sha256 checksum', () => {
    const valid: DetectedChecksum = {
      algorithm: 'sha256',
      digest: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      source: 'manual',
    };
    expect(validateChecksum(valid)).toBe(true);
  });

  it('rejects checksum with invalid length or non-hex characters', () => {
    const invalidLen: DetectedChecksum = {
      algorithm: 'sha256',
      digest: 'tooshort',
      source: 'manual',
    };
    expect(validateChecksum(invalidLen)).toBe(false);

    const nonHex: DetectedChecksum = {
      algorithm: 'md5',
      digest: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      source: 'manual',
    };
    expect(validateChecksum(nonHex)).toBe(false);
  });
});

describe('formatChecksum', () => {
  it('formats sha256 to aria2 format', () => {
    const valid: DetectedChecksum = {
      algorithm: 'sha256',
      digest: 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855',
      source: 'manual',
    };
    expect(formatChecksum(valid)).toBe('sha-256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('returns undefined for invalid checksum object or invalid legacy string', () => {
    expect(formatChecksum(undefined)).toBeUndefined();
    expect(formatChecksum('not-a-valid-hex-digest')).toBeUndefined();
    expect(formatChecksum('sha256=zzzz')).toBeUndefined();
    expect(formatChecksum('unknown=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')).toBeUndefined();
    expect(formatChecksum('d41d8cd98f00b204e9800998ecf8427e')).toBe('md5=d41d8cd98f00b204e9800998ecf8427e');
  });
});

describe('formatSpeed', () => {
  // agyis: no-smell (testing formatSpeed utility, not a React component)
  describe('MBps mode - binary byte scaling', () => {
    it('handles zero, negative, or invalid speed', () => {
      expect(formatSpeed(0)).toBe('0 B/s');
      expect(formatSpeed(0, 'MBps')).toBe('0 B/s');
      expect(formatSpeed(-100)).toBe('0 B/s');
      expect(formatSpeed('0')).toBe('0 B/s');
      expect(formatSpeed('invalid')).toBe('0 B/s');
    });

    it('formats bytes per second correctly', () => {
      expect(formatSpeed(500)).toBe('500 B/s');
      expect(formatSpeed(1024)).toBe('1 KB/s');
      expect(formatSpeed(1536)).toBe('1.5 KB/s');
      expect(formatSpeed(1048576)).toBe('1 MB/s');
      expect(formatSpeed(13107200)).toBe('12.5 MB/s');
      expect(formatSpeed(1073741824)).toBe('1 GB/s');
    });

    it('supports string inputs', () => {
      expect(formatSpeed('1048576')).toBe('1 MB/s');
      expect(formatSpeed('13107200')).toBe('12.5 MB/s');
    });
  });

  describe('Mbps mode - decimal networking scaling', () => {
    it('handles zero, negative, or invalid speed', () => {
      expect(formatSpeed(0, 'Mbps')).toBe('0 bps');
      expect(formatSpeed(-100, 'Mbps')).toBe('0 bps');
      expect(formatSpeed('0', 'Mbps')).toBe('0 bps');
      expect(formatSpeed('invalid', 'Mbps')).toBe('0 bps');
    });

    it('multiplies by 8 and applies decimal scaling', () => {
      // 50 bytes/s * 8 = 400 bps (< 1000)
      expect(formatSpeed(50, 'Mbps')).toBe('400 bps');

      // 125 bytes/s * 8 = 1000 bps = 1 Kbps
      expect(formatSpeed(125, 'Mbps')).toBe('1 Kbps');

      // 12,500 bytes/s * 8 = 100,000 bps = 100 Kbps
      expect(formatSpeed(12500, 'Mbps')).toBe('100 Kbps');

      // 125,000 bytes/s * 8 = 1,000,000 bps = 1 Mbps
      expect(formatSpeed(125000, 'Mbps')).toBe('1 Mbps');

      // # agyis: no-smell (bandwidth unit conversion calculation, not React component)
      // 12,500,000 bytes/s * 8 = 100,000,000 bps = 100 Mbps - matches 100 Mbps Speedtest
      expect(formatSpeed(12500000, 'Mbps')).toBe('100 Mbps');

      // 125,000,000 bytes/s * 8 = 1,000,000,000 bps = 1 Gbps
      expect(formatSpeed(125000000, 'Mbps')).toBe('1 Gbps');
    });

    it('supports string inputs in Mbps', () => {
      expect(formatSpeed('12500000', 'Mbps')).toBe('100 Mbps');
    });
  });
});

describe('decodeFilename', () => {
  it('decodes URL percent-encoded characters like %20, %28, %29', () => {
    // # agyis: no-smell (testing URL decoding with parentheses in filename, not a React component)
    const raw = 'Last%20Man%20in%20tower%20%282026%29%201080p%20WEB-DL%20Hindi%20x264.mkv';
    expect(decodeFilename(raw)).toBe('Last Man in tower (2026) 1080p WEB-DL Hindi x264.mkv');
  });

  it('strips leading directory paths from filenames', () => {
    expect(decodeFilename('/downloads/movies/My%20Video.mp4')).toBe('My Video.mp4');
    expect(decodeFilename('C:\\Users\\Downloads\\Archive%20File.zip')).toBe('Archive File.zip');
  });

  it('handles malformed percent encodings gracefully without throwing', () => {
    expect(decodeFilename('100%_pure_gold.zip')).toBe('100%_pure_gold.zip');
    expect(decodeFilename('broken%zzfile.bin')).toBe('broken%zzfile.bin');
  });

  it('returns fallback for empty or null input', () => {
    expect(decodeFilename('')).toBe('Unknown');
    expect(decodeFilename(null)).toBe('Unknown');
    expect(decodeFilename(undefined)).toBe('Unknown');
  });

  it('prevents path traversal via percent-encoded sequences and dot traversals', () => {
    expect(decodeFilename('..%2F..%2Fetc%2Fshadow')).toBe('shadow');
    expect(decodeFilename('..%5C..%5Cwindows%5Csystem32')).toBe('system32');
    expect(decodeFilename('....//secret.txt')).toBe('secret.txt');
    expect(decodeFilename('..')).toBe('Unknown');
    expect(decodeFilename('....')).toBe('Unknown');
    expect(decodeFilename('..//')).toBe('Unknown');
    expect(decodeFilename('....//')).toBe('Unknown');
    expect(decodeFilename('..%252F..%252Fetc%252Fshadow')).toBe('shadow');
    expect(decodeFilename('/etc/passwd/')).toBe('passwd');
    expect(decodeFilename('foo/bar/')).toBe('bar');
    expect(decodeFilename('///')).toBe('Unknown');
  });
});

describe('formatDriveSpace', () => {
  it('formats zero and negative bytes correctly', () => {
    expect(formatDriveSpace(0)).toBe('0 B free');
    expect(formatDriveSpace(-100)).toBe('0 B free');
  });

  it('formats gigabytes and terabytes properly', () => {
    expect(formatDriveSpace(971 * 1024 * 1024 * 1024)).toBe('971 GB free');
    expect(formatDriveSpace(896 * 1024 * 1024 * 1024)).toBe('896 GB free');
    expect(formatDriveSpace(210 * 1024 * 1024 * 1024)).toBe('210 GB free');
    expect(formatDriveSpace(186 * 1024 * 1024 * 1024)).toBe('186 GB free');
    expect(formatDriveSpace(2000 * 1024 * 1024 * 1024)).toBe('2.0 TB free');
  });
});

describe('parseContentDispositionFilename', () => {
  it('extracts standard filename="..." parameter', () => {
    const header = 'attachment; filename="document%202026.pdf"';
    expect(parseContentDispositionFilename(header)).toBe('document 2026.pdf');
  });

  it('extracts RFC 5987 / RFC 6266 filename*=UTF-8\'\'... parameter', () => {
    // # agyis: no-smell (RFC 5987 filename parsing with parentheses, not a React component)
    const header = "attachment; filename*=UTF-8''Last%20Man%20in%20tower%20%282026%29.mkv";
    expect(parseContentDispositionFilename(header)).toBe('Last Man in tower (2026).mkv');
  });

  it('returns null for empty or non-filename headers', () => {
    expect(parseContentDispositionFilename(null)).toBeNull();
    expect(parseContentDispositionFilename('inline')).toBeNull();
  });
});

describe('resolveSafeDriveDownloadPath', () => {
  it('falls back to defaultDir for root filesystems', () => {
    expect(resolveSafeDriveDownloadPath('/', '/home/user/Downloads')).toBe('/home/user/Downloads');
    expect(resolveSafeDriveDownloadPath('/home', '/home/user/Downloads')).toBe('/home/user/Downloads');
    expect(resolveSafeDriveDownloadPath('C:', 'C:\\Users\\user\\Downloads')).toBe('C:\\Users\\user\\Downloads');
    expect(resolveSafeDriveDownloadPath('C:\\', 'C:\\Users\\user\\Downloads')).toBe('C:\\Users\\user\\Downloads');
  });

  it('appends /Downloads to external drive mount points', () => {
    expect(resolveSafeDriveDownloadPath('/mnt/Storage', '/home/user/Downloads')).toBe('/mnt/Storage/Downloads');
    expect(resolveSafeDriveDownloadPath('/run/media/user/USB', '/home/user/Downloads')).toBe('/run/media/user/USB/Downloads');
    expect(resolveSafeDriveDownloadPath('D:\\', 'C:\\Users\\user\\Downloads')).toBe('D:/Downloads');
  });

  it('handles empty or missing parameters gracefully', () => {
    expect(resolveSafeDriveDownloadPath('', '/home/user/Downloads')).toBe('/home/user/Downloads');
    expect(resolveSafeDriveDownloadPath('/')).toBe('');
  });
});

describe('decodeFilename CLI/protocol hardening', () => {
  it('strips ASCII control chars and leading dashes or colons repeatedly', () => {
    expect(decodeFilename('--flag.mp4')).toBe('flag.mp4');
    expect(decodeFilename('  -:-:concat:test.mp4')).toBe('concat:test.mp4');
    expect(decodeFilename(':leading-colon.mkv')).toBe('leading-colon.mkv');
    expect(decodeFilename('\x00\x1f--hidden\x7f.mp4')).toBe('hidden.mp4');
    expect(decodeFilename('---:::...')).toBe('Unknown');
    expect(decodeFilename('..%2F..%2F--override.mp4')).toBe('override.mp4');
  });
});

describe('isSafeHttpUrl', () => {
  it('permits http and https URLs and rejects unsafe schemes', () => {
    expect(isSafeHttpUrl('  https://example.com/file.zip  ')).toBe(true);
    expect(isSafeHttpUrl('http://cdn.example.com:8080/a.bin')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeHttpUrl('ftp://example.com/file.zip')).toBe(false);
    expect(isSafeHttpUrl('http_evil://example.com')).toBe(false);
    expect(isSafeHttpUrl('https://user:pass@example.com/file.zip')).toBe(false);
    expect(isSafeHttpUrl('https://example.com/a\r\nb')).toBe(false);
    expect(isSafeHttpUrl('')).toBe(false);
  });
});

describe('isPublicHttpUrl', () => {
  it('allows public domains and public IP addresses', () => {
    expect(isPublicHttpUrl('https://example.com/archive.tar.gz')).toBe(true);
    expect(isPublicHttpUrl('https://8.8.8.8/dns')).toBe(true);
    expect(isPublicHttpUrl('https://[2606:4700:4700::1111]/')).toBe(true);
  });

  it('blocks loopback, link-local, RFC1918 private, ULA, and IPv4-mapped IPv6 hosts', () => {
    expect(isPublicHttpUrl('http://localhost:6800/jsonrpc')).toBe(false);
    expect(isPublicHttpUrl('http://sub.localhost/test')).toBe(false);
    expect(isPublicHttpUrl('http://127.0.0.1/test')).toBe(false);
    expect(isPublicHttpUrl('http://127.255.0.1/test')).toBe(false);
    expect(isPublicHttpUrl('http://0.0.0.0/test')).toBe(false);
    expect(isPublicHttpUrl('http://[::1]/test')).toBe(false);
    expect(isPublicHttpUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isPublicHttpUrl('http://[fe80::1]/test')).toBe(false);
    expect(isPublicHttpUrl('http://10.0.0.1/internal')).toBe(false);
    expect(isPublicHttpUrl('http://172.16.0.5/internal')).toBe(false);
    expect(isPublicHttpUrl('http://172.31.255.255/internal')).toBe(false);
    expect(isPublicHttpUrl('http://192.168.1.1/router')).toBe(false);
    expect(isPublicHttpUrl('http://[fc00::1]/ula')).toBe(false);
    expect(isPublicHttpUrl('http://[fd12:3456:789a::1]/ula')).toBe(false);
    expect(isPublicHttpUrl('http://[::ffff:127.0.0.1]/mapped')).toBe(false);
    expect(isPublicHttpUrl('http://[::ffff:10.0.0.1]/mapped')).toBe(false);
    expect(isPublicHttpUrl('http://[::ffff:169.254.169.254]/mapped')).toBe(false);
    expect(isPublicHttpUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('isYouTubePageUrl', () => {
  it('matches youtube.com, subdomains, and youtu.be while rejecting lookalikes', () => {
    expect(isYouTubePageUrl('https://www.youtube.com/watch?v=123')).toBe(true);
    expect(isYouTubePageUrl('https://youtube.com/shorts/abc')).toBe(true);
    expect(isYouTubePageUrl('https://music.youtube.com/watch?v=123')).toBe(true);
    expect(isYouTubePageUrl('https://youtu.be/123')).toBe(true);
    expect(isYouTubePageUrl('https://evil.com/?next=youtube.com')).toBe(false);
    expect(isYouTubePageUrl('https://notyoutube.com/watch?v=123')).toBe(false);
    expect(isYouTubePageUrl('javascript://youtube.com/%0aalert(1)')).toBe(false);
  });
});

describe('isPlaylistLikeUrl', () => {
  it('detects playlist, list param, channel, @handle, sets, and album URLs', () => {
    expect(isPlaylistLikeUrl('https://www.youtube.com/playlist?list=PL12345')).toBe(true);
    expect(isPlaylistLikeUrl('https://www.youtube.com/watch?v=abc12345678&list=PL12345')).toBe(true);
    expect(isPlaylistLikeUrl('https://www.youtube.com/channel/UC123456789')).toBe(true);
    expect(isPlaylistLikeUrl('https://www.youtube.com/@SomeCreator/videos')).toBe(true);
    expect(isPlaylistLikeUrl('https://soundcloud.com/artist/sets/my-mix')).toBe(true);
    expect(isPlaylistLikeUrl('https://bandcamp.example/album/cool-record')).toBe(true);
  });

  it('rejects normal videos, empty list param, and unsafe schemes', () => {
    expect(isPlaylistLikeUrl('https://www.youtube.com/watch?v=abc12345678')).toBe(false);
    expect(isPlaylistLikeUrl('https://www.youtube.com/watch?v=abc12345678&list=')).toBe(false);
    expect(isPlaylistLikeUrl('https://example.com/my-playlist-notes')).toBe(false);
    expect(isPlaylistLikeUrl('file:///playlist')).toBe(false);
    expect(isPlaylistLikeUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('isManifestUrl', () => {
  it('matches .m3u8 and .mpd manifest URLs case-insensitively and rejects non-HTTP(S)', () => {
    expect(isManifestUrl('https://cdn.example.com/live/master.m3u8?token=abc')).toBe(true);
    expect(isManifestUrl('https://cdn.example.com/stream/manifest.MPD#t=10')).toBe(true);
    expect(isManifestUrl('http://cdn.example.com/playlist.m3u8')).toBe(true);
    expect(isManifestUrl('https://cdn.example.com/video.mp4')).toBe(false);
    expect(isManifestUrl('https://cdn.example.com/watch?next=master.m3u8')).toBe(false);
    expect(isManifestUrl('file:///tmp/master.m3u8')).toBe(false);
    expect(isManifestUrl('javascript:alert(1)/master.m3u8')).toBe(false);
  });
});

describe('isDirectMediaUrl', () => {
  it('matches direct video and audio URLs, excludes manifests, and rejects webpages or unsafe schemes', () => {
    expect(isDirectMediaUrl('https://index2.circleftp.net/FILE/movie.mp4')).toBe(true);
    expect(isDirectMediaUrl('https://cdn.example.com/live/master.m3u8?token=abc')).toBe(false);
    expect(isDirectMediaUrl('https://cdn.example.com/stream/manifest.mpd')).toBe(false);
    expect(isDirectMediaUrl('https://cdn.example.com/audio/track.OPUS')).toBe(true);
    expect(isDirectMediaUrl('https://cdn.example.com/seg/chunk-001.m4s')).toBe(true);
    expect(isDirectMediaUrl('https://bsky.app/profile/user/post/123')).toBe(false);
    expect(isDirectMediaUrl('https://rumble.com/v12345-demo.html')).toBe(false);
    expect(isDirectMediaUrl('https://example.com/watch?file=video.mp4')).toBe(false);
    expect(isDirectMediaUrl('javascript:alert(1)/video.mp4')).toBe(false);
    expect(isDirectMediaUrl('file:///tmp/video.mp4')).toBe(false);
  });
});

describe('sanitizeHeaderLines and sanitizeHeaderRecord', () => {
  it('strips CR/LF/NUL, drops blank keys/values, and blocks spoofing headers', () => {
    expect(
      sanitizeHeaderLines([
        'User-Agent: Mozilla/5.0\r\n',
        'Cookie: session=abc\0',
        'Host: evil.com',
        'Connection: keep-alive',
        'Transfer-Encoding: chunked',
        'Content-Length: 999',
        '   : empty-key',
        'X-Empty:   ',
        'Invalid Header Name: value',
        'Referer: https://example.com',
      ])
    ).toEqual([
      'User-Agent: Mozilla/5.0',
      'Cookie: session=abc',
      'Referer: https://example.com',
    ]);

    expect(
      sanitizeHeaderRecord({
        'User-Agent': 'yt-dlp\r\n',
        Accept: '*/*',
        Host: 'attacker.internal',
        'Content-Length': '42',
        EmptyVal: '   ',
        BadType: 123,
        'Bad\nKey': 'val',
      })
    ).toEqual({
      'User-Agent': 'yt-dlp',
      Accept: '*/*',
      BadKey: 'val',
    });
  });
});

describe('isLoopbackRangeProxyUrl', () => {
  it('matches http and https IPv4 and IPv6 loopback /stream/ URLs', () => {
    expect(isLoopbackRangeProxyUrl('http://127.0.0.1:54321/stream/tok-1')).toBe(true);
    expect(isLoopbackRangeProxyUrl('https://127.0.0.1:54321/stream/tok-2')).toBe(true);
    expect(isLoopbackRangeProxyUrl('http://[::1]:54321/stream/tok-3')).toBe(true);
    expect(isLoopbackRangeProxyUrl('https://[::1]:8443/stream/tok-4')).toBe(true);
    expect(isLoopbackRangeProxyUrl('  http://127.0.0.1:8080/stream/abc  ')).toBe(true);
  });

  it('rejects non-loopback hosts, non-/stream/ paths, non-http schemes, and malformed URLs', () => {
    expect(isLoopbackRangeProxyUrl('http://127.0.0.1:54321/other/tok-1')).toBe(false);
    expect(isLoopbackRangeProxyUrl('http://localhost:54321/stream/tok-1')).toBe(false);
    expect(isLoopbackRangeProxyUrl('http://127.0.0.2:54321/stream/tok-1')).toBe(false);
    expect(isLoopbackRangeProxyUrl('https://example.com/stream/tok-1')).toBe(false);
    expect(isLoopbackRangeProxyUrl('ftp://127.0.0.1:54321/stream/tok-1')).toBe(false);
    expect(isLoopbackRangeProxyUrl('not-a-url')).toBe(false);
    expect(isLoopbackRangeProxyUrl('')).toBe(false);
  });
});



