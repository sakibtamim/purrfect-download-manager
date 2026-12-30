import { describe, it, expect } from 'vitest';
import {
  resolveTargetDownloadDir,
  validateFolderRulePattern,
  normalizeCategoryFolders,
  normalizeFolderRules,
  type FolderRule,
} from './folderRouting';

describe('folderRouting', () => {
  const baseRules: FolderRule[] = [
    {
      id: 'dom-exact',
      matchType: 'domain',
      pattern: 'Releases.Example.COM',
      targetDir: '/downloads/example-releases',
      enabled: true,
    },
    {
      id: 'dom-wild',
      matchType: 'domain',
      pattern: '*.github.com',
      targetDir: '/downloads/github',
      enabled: true,
    },
    {
      id: 'dom-disabled',
      matchType: 'domain',
      pattern: 'disabled.example.org',
      targetDir: '/downloads/disabled',
      enabled: false,
    },
    {
      id: 'ext-pdf',
      matchType: 'extension',
      pattern: '.PDF',
      targetDir: '/downloads/pdfs',
      enabled: true,
    },
    {
      id: 'ext-iso',
      matchType: 'extension',
      pattern: 'iso',
      targetDir: '/downloads/isos',
      enabled: true,
    },
    {
      id: 'ext-disabled',
      matchType: 'extension',
      pattern: 'zip',
      targetDir: '/downloads/disabled-zip',
      enabled: false,
    },
  ];

  const categoryFolders = {
    software: '/downloads/software',
    media: '/downloads/media',
    documents: '/downloads/docs',
    archives: '/downloads/archives',
    other: '/downloads/other',
  };

  it('prefers explicitDir over all rules and category folders', () => {
    const resolved = resolveTargetDownloadDir({
      url: 'https://releases.example.com/manual.pdf',
      filename: 'manual.pdf',
      explicitDir: '/custom/override',
      autoRouteByCategory: true,
      categoryFolders,
      folderRules: baseRules,
      defaultDownloadDir: '/downloads/default',
    });
    expect(resolved).toBe('/custom/override');
  });

  it('prefers enabled domain rule (exact, case-insensitive) over extension and category', () => {
    const resolved = resolveTargetDownloadDir({
      url: 'https://releases.example.com/manual.pdf',
      filename: 'manual.pdf',
      autoRouteByCategory: true,
      categoryFolders,
      folderRules: baseRules,
      defaultDownloadDir: '/downloads/default',
    });
    expect(resolved).toBe('/downloads/example-releases');
  });

  it('matches wildcard *.domain rules for subdomains and apex domain', () => {
    expect(
      resolveTargetDownloadDir({
        url: 'https://objects.githubusercontent.com/file.zip',
        folderRules: baseRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/default');

    expect(
      resolveTargetDownloadDir({
        url: 'https://codeload.github.com/org/repo/zip/main',
        folderRules: baseRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/github');

    expect(
      resolveTargetDownloadDir({
        url: 'https://github.com/org/repo/archive.tar.gz',
        folderRules: baseRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/github');
  });

  it('skips disabled rules and falls through to next matching rule or category', () => {
    expect(
      resolveTargetDownloadDir({
        url: 'https://disabled.example.org/archive.zip',
        filename: 'archive.zip',
        autoRouteByCategory: true,
        categoryFolders,
        folderRules: baseRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/archives');
  });

  it('matches extension rules case-insensitively with or without leading dot', () => {
    expect(
      resolveTargetDownloadDir({
        url: 'https://other.site/doc',
        filename: 'Report.pdf',
        autoRouteByCategory: true,
        categoryFolders,
        folderRules: baseRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/pdfs');

    expect(
      resolveTargetDownloadDir({
        url: 'https://other.site/ubuntu.ISO?token=123',
        autoRouteByCategory: true,
        categoryFolders,
        folderRules: baseRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/isos');
  });

  it('matches compound extensions like tar.gz and ignores bare dotfiles', () => {
    const compoundRules: FolderRule[] = [
      {
        id: 'ext-targz',
        matchType: 'extension',
        pattern: 'tar.gz',
        targetDir: '/downloads/tarballs',
        enabled: true,
      },
      {
        id: 'ext-gz',
        matchType: 'extension',
        pattern: 'gz',
        targetDir: '/downloads/gz',
        enabled: true,
      },
    ];

    expect(
      resolveTargetDownloadDir({
        url: 'https://cdn.example.com/release-1.0.TAR.GZ?dl=1',
        folderRules: compoundRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/tarballs');

    expect(
      resolveTargetDownloadDir({
        url: 'https://cdn.example.com/.gz',
        folderRules: compoundRules,
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/default');
  });

  it('uses categoryFolders only when autoRouteByCategory is enabled', () => {
    expect(
      resolveTargetDownloadDir({
        url: 'https://cdn.site/video.mp4?expires=999',
        autoRouteByCategory: true,
        categoryFolders,
        folderRules: [],
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/media');

    expect(
      resolveTargetDownloadDir({
        url: 'https://cdn.site/video.mp4',
        autoRouteByCategory: false,
        categoryFolders,
        folderRules: [],
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/default');
  });

  it('falls back to defaultDownloadDir when category folder is unset or no match exists', () => {
    expect(
      resolveTargetDownloadDir({
        url: 'https://cdn.site/movie.mp4',
        autoRouteByCategory: true,
        categoryFolders: { documents: '/downloads/docs' },
        folderRules: [],
        defaultDownloadDir: '/downloads/default',
      })
    ).toBe('/downloads/default');
  });

  it('validates domain and extension rule patterns', () => {
    expect(validateFolderRulePattern('extension', 'mp4')).toBeNull();
    expect(validateFolderRulePattern('extension', '.PDF')).toBeNull();
    expect(validateFolderRulePattern('extension', '')).not.toBeNull();
    expect(validateFolderRulePattern('extension', '...')).not.toBeNull();
    expect(validateFolderRulePattern('extension', 'mp4/exe')).not.toBeNull();

    expect(validateFolderRulePattern('domain', 'example.com')).toBeNull();
    expect(validateFolderRulePattern('domain', '*.example.com')).toBeNull();
    expect(validateFolderRulePattern('domain', 'https://example.com')).not.toBeNull();
    expect(validateFolderRulePattern('domain', 'example.com/path')).not.toBeNull();
    expect(validateFolderRulePattern('domain', 'a.*.example.com')).not.toBeNull();
    expect(validateFolderRulePattern('domain', '')).not.toBeNull();
  });

  it('normalizes categoryFolders and folderRules defensively', () => {
    expect(
      normalizeCategoryFolders({
        media: ' /dl/media ',
        unknown: '/dl/nope',
        documents: '   ',
      })
    ).toEqual({ media: '/dl/media' });

    expect(
      normalizeFolderRules([
        null,
        { id: 'r1', matchType: 'domain', pattern: ' example.com ', targetDir: ' /dl/ex ', enabled: false },
        { id: 'r2', matchType: 'invalid', pattern: 'x', targetDir: '/dl' },
      ])
    ).toEqual([
      { id: 'r1', matchType: 'domain', pattern: 'example.com', targetDir: '/dl/ex', enabled: false },
    ]);
  });
});
