import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  computeSha256,
  mirrorSidecar,
  parseCliArgs,
  processTarget,
  resolveTargetTriple,
  validateTarEntries,
  verifySha256,
} from './setup-sidecars.js';

describe('setup-sidecars', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-sidecar-test-'));
    tempDirs.push(dir);
    return dir;
  }

  describe('verifySha256', () => {
    it('passes when SHA-256 matches (case-insensitive)', () => {
      const dir = makeTempDir();
      const file = path.join(dir, 'sample.bin');
      const content = Buffer.from('purrfect-sidecar-content');
      fs.writeFileSync(file, content);
      const expected = crypto.createHash('sha256').update(content).digest('hex');

      expect(computeSha256(file)).toBe(expected);
      expect(verifySha256(file, expected.toUpperCase())).toEqual({ ok: true, actual: expected });
    });

    it('rejects on SHA-256 mismatch', () => {
      const dir = makeTempDir();
      const file = path.join(dir, 'sample.bin');
      fs.writeFileSync(file, 'tampered');
      const wrongHash = '0'.repeat(64);

      expect(() => verifySha256(file, wrongHash)).toThrow(/SHA-256 mismatch/);
    });

    it('rejects malformed or missing expected hash', () => {
      const dir = makeTempDir();
      const file = path.join(dir, 'sample.bin');
      fs.writeFileSync(file, 'data');

      expect(() => verifySha256(file, 'not-a-hash')).toThrow(/Invalid expected SHA-256/);
      expect(() => verifySha256(file, null)).toThrow(/Invalid expected SHA-256/);
    });
  });

  describe('validateTarEntries', () => {
    it('accepts clean regular file listing matching required entry', () => {
      const listing = '-rwxr-xr-x root/root 9872840 2021-08-22 12:00 aria2c\n';
      expect(validateTarEntries(listing, 'aria2c')).toEqual(['aria2c']);
    });

    it('rejects path traversal entries (..)', () => {
      expect(() => validateTarEntries('../evil\n', 'aria2c')).toThrow(/path traversal/);
      expect(() => validateTarEntries('dir/../../evil\n', 'aria2c')).toThrow(/path traversal/);
    });

    it('rejects absolute paths', () => {
      expect(() => validateTarEntries('/etc/passwd\n', 'aria2c')).toThrow(/absolute path/);
    });

    it('rejects symlink and hardlink entries', () => {
      const symlinkListing = 'lrwxrwxrwx root/root 0 2021-08-22 12:00 aria2c -> /bin/sh\n';
      expect(() => validateTarEntries(symlinkListing, 'aria2c')).toThrow(/link entry/);

      const hardlinkListing = 'hrw-r--r-- root/root 0 2021-08-22 12:00 aria2c link to /bin/sh\n';
      expect(() => validateTarEntries(hardlinkListing, 'aria2c')).toThrow(/link entry/);
    });

    it('rejects device/FIFO special entries and missing required files', () => {
      const devListing = 'crw-rw-rw- root/root 0 2021-08-22 12:00 aria2c\n';
      expect(() => validateTarEntries(devListing, 'aria2c')).toThrow(/special device/);

      const plainListing = '-rwxr-xr-x root/root 123 2021-08-22 12:00 other\n';
      expect(() => validateTarEntries(plainListing, 'aria2c')).toThrow(/not found in archive/);
    });
  });

  describe('resolveTargetTriple', () => {
    it('returns expected triples for supported Linux architectures', () => {
      expect(resolveTargetTriple('linux', 'x64')).toBe('x86_64-unknown-linux-gnu');
      expect(resolveTargetTriple('linux', 'arm64')).toBe('aarch64-unknown-linux-gnu');
    });

    it('throws for unsupported architectures instead of falling back to x86_64', () => {
      expect(() => resolveTargetTriple('linux', 'ia32')).toThrow(/Unsupported Linux architecture/);
      expect(() => resolveTargetTriple('linux', 'riscv64')).toThrow(/Unsupported Linux architecture/);
      expect(() => resolveTargetTriple('win32', 'x64')).toThrow(/Unsupported platform/);
    });
  });

  describe('parseCliArgs & fail-closed processTarget', () => {
    it('parses --allow-unverified, --update, and filter arguments', () => {
      expect(parseCliArgs(['--allow-unverified', '--update', 'ffmpeg'])).toEqual({
        allowUnverified: true,
        forceUpdate: true,
        filterPattern: 'ffmpeg',
      });
      expect(parseCliArgs([])).toEqual({
        allowUnverified: false,
        forceUpdate: false,
        filterPattern: '',
      });
    });

    it('refuses unverified downloads when no expected SHA-256 is configured', async () => {
      const destDir = makeTempDir();
      await expect(
        processTarget(
          {
            url: 'https://example.invalid/sidecar',
            name: 'pdm-test-x86_64-unknown-linux-gnu',
          },
          { destDir, force: true, expectedSha256: null, allowUnverified: false }
        )
      ).rejects.toThrow(/No verified SHA-256 digest configured/);
    });

    it('refuses unverified archive downloads before touching the network', async () => {
      const destDir = makeTempDir();
      await expect(
        processTarget(
          {
            url: 'https://example.invalid/sidecar.tar.gz',
            name: 'pdm-aria2c-test',
            archive: true,
            extractPath: 'aria2c',
          },
          { destDir, force: true, expectedSha256: null, allowUnverified: false }
        )
      ).rejects.toThrow(/No verified SHA-256 digest configured/);
    });
  });

  describe('mirrorSidecar', () => {
    it('hardlinks sidecars by default, replaces existing targets, and preserves executable mode', () => {
      const dir = makeTempDir();
      const src = path.join(dir, 'pdm-aria2c-x86_64-unknown-linux-gnu');
      const dest = path.join(dir, 'pdm-aria2c');
      fs.writeFileSync(src, 'binary-v2', { mode: 0o644 });
      fs.writeFileSync(dest, 'binary-v1', { mode: 0o755 });

      const mode = mirrorSidecar(src, dest);
      expect(mode).toBe('hardlink');
      expect(fs.readFileSync(dest, 'utf8')).toBe('binary-v2');
      expect(fs.statSync(dest).ino).toBe(fs.statSync(src).ino);
      expect(fs.statSync(dest).mode & 0o111).toBe(0o111);
    });

    it('falls back to symlink on EXDEV and to copy when symlink also fails with EPERM', () => {
      const dir = makeTempDir();
      const src = path.join(dir, 'src-bin');
      const destSym = path.join(dir, 'dest-sym');
      const destCopy = path.join(dir, 'dest-copy');
      fs.writeFileSync(src, 'payload', { mode: 0o755 });

      const exdevFs = {
        ...fs,
        linkSync: () => {
          const err = Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
          throw err;
        },
      };
      const relSrc = path.relative(process.cwd(), src);
      expect(mirrorSidecar(relSrc, destSym, exdevFs)).toBe('symlink');
      expect(fs.lstatSync(destSym).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(destSym)).toBe(path.resolve(src));
      expect(fs.readFileSync(destSym, 'utf8')).toBe('payload');

      const copyOnlyFs = {
        ...exdevFs,
        symlinkSync: () => {
          const err = Object.assign(new Error('not permitted'), { code: 'EPERM' });
          throw err;
        },
      };
      expect(mirrorSidecar(src, destCopy, copyOnlyFs)).toBe('copy');
      expect(fs.lstatSync(destCopy).isSymbolicLink()).toBe(false);
      expect(fs.statSync(destCopy).ino).not.toBe(fs.statSync(src).ino);
      expect(fs.readFileSync(destCopy, 'utf8')).toBe('payload');
      expect(fs.statSync(destCopy).mode & 0o111).toBe(0o111);
    });
  });
});
