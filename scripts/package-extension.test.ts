import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildTargetManifest,
  collectExtensionFiles,
  packageExtension,
  shouldExcludeExtensionFile,
} from './package-extension.js';

function listZipEntries(zipBuffer: Buffer): string[] {
  const names: string[] = [];
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    const sig = zipBuffer.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    names.push(zipBuffer.subarray(nameStart, nameStart + nameLen).toString('utf8'));
    offset = nameStart + nameLen + extraLen + compressedSize;
  }
  return names;
}

describe('packageExtension', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const sampleManifest = {
    manifest_version: 3,
    name: 'Purrfect Download Manager',
    version: '0.1.2',
    permissions: ['downloads', 'cookies', 'storage', 'contextMenus', 'notifications'],
    browser_specific_settings: {
      gecko: {
        id: 'pdm-extension@purrfecthq.com',
        strict_min_version: '109.0',
      },
    },
    background: {
      scripts: ['background.js'],
      service_worker: 'background.js',
    },
  };

  it('strips Firefox keys for Chrome store bundle and keeps service_worker', () => {
    const chromeManifest = JSON.parse(buildTargetManifest(sampleManifest, 'chrome').toString('utf8'));
    expect(chromeManifest.background).toEqual({ service_worker: 'background.js' });
    expect(chromeManifest.browser_specific_settings).toBeUndefined();
    expect(chromeManifest.version).toBe('0.1.2');
  });

  it('strips service_worker for Firefox AMO bundle and keeps gecko settings', () => {
    const firefoxManifest = JSON.parse(buildTargetManifest(sampleManifest, 'firefox').toString('utf8'));
    expect(firefoxManifest.background).toEqual({ scripts: ['background.js'] });
    expect(firefoxManifest.browser_specific_settings).toEqual(sampleManifest.browser_specific_settings);
    expect(firefoxManifest.version).toBe('0.1.2');
  });

  it('rejects unsupported browser targets', () => {
    expect(() => buildTargetManifest(sampleManifest, 'safari')).toThrow(/Unsupported extension target/);
  });

  it('builds valid non-empty zip bundles in distDir without leaking .DS_Store', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-ext-pkg-'));
    tempDirs.push(tmpRoot);
    const extDir = path.join(tmpRoot, 'extension');
    const distDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(path.join(extDir, 'icons'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(sampleManifest, null, 2));
    fs.writeFileSync(path.join(extDir, 'background.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(extDir, 'icons/icon16.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(extDir, '.DS_Store'), 'junk');

    const outputs = packageExtension(extDir, distDir);
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toMatch(/pdm-extension-chrome-v0\.1\.2\.zip$/);
    expect(outputs[1]).toMatch(/pdm-extension-firefox-v0\.1\.2\.zip$/);

    for (const file of outputs) {
      const buf = fs.readFileSync(file);
      // ZIP magic PK\x03\x04
      expect(buf.subarray(0, 4).toString('binary')).toBe('PK\x03\x04');
      expect(buf.toString('utf8')).not.toContain('.DS_Store');
    }
  });

  it('rejects extension manifest with missing or whitespace version', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-ext-invalid-'));
    tempDirs.push(tmpRoot);
    const extDir = path.join(tmpRoot, 'extension');
    const distDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'manifest.json'),
      JSON.stringify({ ...sampleManifest, version: '   ' }, null, 2)
    );

    expect(() => packageExtension(extDir, distDir)).toThrow(/missing a valid "version"/);
  });

  it('rejects path-traversal or unsafe version strings in manifest.json', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-ext-traversal-'));
    tempDirs.push(tmpRoot);
    const extDir = path.join(tmpRoot, 'extension');
    const distDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'manifest.json'),
      JSON.stringify({ ...sampleManifest, version: '../../evil' }, null, 2)
    );

    expect(() => packageExtension(extDir, distDir)).toThrow(/missing a valid "version"/);
  });

  it('produces reproducible zip bytes across different file mtimes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-ext-repro-'));
    tempDirs.push(tmpRoot);
    const extDir = path.join(tmpRoot, 'extension');
    const distA = path.join(tmpRoot, 'distA');
    const distB = path.join(tmpRoot, 'distB');
    fs.mkdirSync(extDir, { recursive: true });
    const manifestFile = path.join(extDir, 'manifest.json');
    const bgFile = path.join(extDir, 'background.js');
    fs.writeFileSync(manifestFile, JSON.stringify(sampleManifest, null, 2));
    fs.writeFileSync(bgFile, 'console.log("repro");\n');

    fs.utimesSync(bgFile, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));
    const outA = packageExtension(extDir, distA);

    fs.utimesSync(bgFile, new Date('2027-06-15T12:34:56Z'), new Date('2027-06-15T12:34:56Z'));
    const outB = packageExtension(extDir, distB);

    expect(fs.readFileSync(outA[0]).equals(fs.readFileSync(outB[0]))).toBe(true);
    expect(fs.readFileSync(outA[1]).equals(fs.readFileSync(outB[1]))).toBe(true);
  });

  it('excludes test, spec, __tests__, and OS junk files from collected files and built zips', () => {
    expect(shouldExcludeExtensionFile('foo.test.ts')).toBe(true);
    expect(shouldExcludeExtensionFile('foo.test.js')).toBe(true);
    expect(shouldExcludeExtensionFile('foo.spec.ts')).toBe(true);
    expect(shouldExcludeExtensionFile('foo.spec.js')).toBe(true);
    expect(shouldExcludeExtensionFile('foo.test.mjs')).toBe(true);
    expect(shouldExcludeExtensionFile('background.js')).toBe(false);
    expect(shouldExcludeExtensionFile('testing-utils.js')).toBe(false);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-ext-filter-'));
    tempDirs.push(tmpRoot);
    const extDir = path.join(tmpRoot, 'extension');
    const distDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(path.join(extDir, '__tests__'), { recursive: true });
    fs.mkdirSync(path.join(extDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(sampleManifest, null, 2));
    fs.writeFileSync(path.join(extDir, 'background.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(extDir, 'extension-safety.test.ts'), 'test\n');
    fs.writeFileSync(path.join(extDir, 'helper.test.js'), 'test\n');
    fs.writeFileSync(path.join(extDir, 'helper.spec.ts'), 'spec\n');
    fs.writeFileSync(path.join(extDir, 'sub/nested.spec.js'), 'spec\n');
    fs.writeFileSync(path.join(extDir, '__tests__/only.js'), 'test\n');
    fs.writeFileSync(path.join(extDir, 'Thumbs.db'), 'junk');

    const collected = collectExtensionFiles(extDir).map((entry: { name: string }) => entry.name);
    expect(collected).toEqual(['background.js']);

    const outputs = packageExtension(extDir, distDir);
    for (const file of outputs) {
      const entries = listZipEntries(fs.readFileSync(file));
      expect(entries).toEqual(['manifest.json', 'background.js']);
    }
  });

  it('produces zero test or spec entries when packaging the repository extension directory', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pdm-ext-real-'));
    tempDirs.push(tmpRoot);
    const repoExtDir = path.resolve(__dirname, '../extension');
    const outputs = packageExtension(repoExtDir, tmpRoot);
    expect(outputs).toHaveLength(2);

    for (const file of outputs) {
      const entries = listZipEntries(fs.readFileSync(file));
      expect(entries).toContain('manifest.json');
      expect(entries).toContain('background.js');
      const leaked = entries.filter((name) => /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(name) || name.includes('__tests__/'));
      expect(leaked).toEqual([]);
    }
  });
});
