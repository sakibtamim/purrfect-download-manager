import { describe, it, expect } from 'vitest';
import {
  applyFilenameTemplate,
  splitNameAndExt,
  validateFilenameTemplate,
} from './filenameTemplate';

describe('splitNameAndExt', () => {
  it('splits normal filename extensions', () => {
    expect(splitNameAndExt('video.mp4')).toEqual({ name: 'video', ext: 'mp4' });
  });

  it('preserves compound tar archive extensions', () => {
    expect(splitNameAndExt('archive-1.0.tar.gz')).toEqual({
      name: 'archive-1.0',
      ext: 'tar.gz',
    });
    expect(splitNameAndExt('backup.TAR.BZ2')).toEqual({
      name: 'backup',
      ext: 'tar.bz2',
    });
    expect(splitNameAndExt('source.tar.xz')).toEqual({
      name: 'source',
      ext: 'tar.xz',
    });
  });

  it('handles files without extensions', () => {
    expect(splitNameAndExt('README')).toEqual({ name: 'README', ext: '' });
  });
});

describe('applyFilenameTemplate', () => {
  it('returns sanitized original filename when template is empty or whitespace', () => {
    expect(applyFilenameTemplate('', { filename: 'movie.mkv' })).toBe('movie.mkv');
    expect(applyFilenameTemplate('   ', { filename: 'movie.mkv' })).toBe('movie.mkv');
  });

  it('supports all 6 allowlisted tokens', () => {
    const result = applyFilenameTemplate(
      '{date}_{domain}_{category}_{resolution}_{name}.{ext}',
      {
        filename: 'Big Buck Bunny.mp4',
        url: 'https://www.example.com/media/bbb.mp4',
        resolution: '1080p',
        date: '2026-12-30',
      }
    );
    expect(result).toBe('2026-12-30_example.com_media_1080p_Big Buck Bunny.mp4');
  });

  it('appends original extension cleanly when template omits {ext}', () => {
    expect(
      applyFilenameTemplate('{date}-{name}', {
        filename: 'ubuntu.iso',
        date: '2026-12-30',
      })
    ).toBe('2026-12-30-ubuntu.iso');
  });

  it('does not produce a trailing dot when original file has no extension and template uses {ext}', () => {
    expect(
      applyFilenameTemplate('{date}-{name}.{ext}', {
        filename: 'LICENSE',
        date: '2026-12-30',
      })
    ).toBe('2026-12-30-LICENSE');
  });

  it('preserves compound .tar.gz extension with {ext}', () => {
    expect(
      applyFilenameTemplate('{domain}-{name}.{ext}', {
        filename: 'node-v22.tar.gz',
        url: 'https://nodejs.org/dist/node-v22.tar.gz',
      })
    ).toBe('nodejs.org-node-v22.tar.gz');
  });

  it('preserves literal braces inside substituted token values', () => {
    expect(
      applyFilenameTemplate('{name}.{ext}', {
        filename: 'clip-{date}.mp4',
        date: '2026-12-30',
      })
    ).toBe('clip-{date}.mp4');
  });

  it('strips unknown tokens safely', () => {
    expect(
      applyFilenameTemplate('{unknown}_{name}_{secret}.{ext}', {
        filename: 'report.pdf',
      })
    ).toBe('_report_.pdf');
  });

  it('sanitizes traversal, separators, control chars, and leading dashes', () => {
    expect(
      applyFilenameTemplate('---../../foo\\bar\x00_{name}.{ext}', {
        filename: '-evil\x07file.zip',
      })
    ).toBe('foobar_evilfile.zip');
  });

  it('falls back to original filename when rendered output becomes empty or Unknown', () => {
    expect(
      applyFilenameTemplate('{unknown}', {
        filename: 'keep-me.bin',
      })
    ).toBe('keep-me.bin');
    expect(
      applyFilenameTemplate('..', {
        filename: 'keep-me.bin',
      })
    ).toBe('keep-me.bin');
  });

  it('collapses repeated whitespace', () => {
    expect(
      applyFilenameTemplate('{domain}   {name}.{ext}', {
        filename: 'my   file.txt',
        url: 'https://docs.example.com/my%20file.txt',
      })
    ).toBe('docs.example.com my file.txt');
  });
});

describe('validateFilenameTemplate', () => {
  it('accepts blank and allowlisted templates', () => {
    expect(validateFilenameTemplate('')).toEqual({ valid: true, warnings: [] });
    expect(
      validateFilenameTemplate('{date}-{domain}-{category}-{resolution}-{name}.{ext}')
    ).toEqual({ valid: true, warnings: [] });
  });

  it('warns on disallowed chars and unknown tokens', () => {
    const result = validateFilenameTemplate('../{foo}/{bar}\x01-{name}');
    expect(result.valid).toBe(false);
    expect(result.warnings.length).toBeGreaterThanOrEqual(3);
  });

  it('detects control characters deterministically across repeated calls', () => {
    const first = validateFilenameTemplate('bad\x07file-{name}');
    const second = validateFilenameTemplate('bad\x07file-{name}');
    expect(first.valid).toBe(false);
    expect(second.valid).toBe(false);
    expect(first.warnings).toEqual(second.warnings);
  });
});
