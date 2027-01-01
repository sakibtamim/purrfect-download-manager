import { describe, it, expect, vi } from 'vitest';
import { assessDownloadRisk, sanitizeFilename } from './utils';
import { createStageActions, MAX_STAGED_QUEUE_ITEMS } from '@/store/slices/download/stagingAndFilenames';
import { handleBrowserGrabMediaPayload } from '@/components/app-initializer';
import type { StagedDownload } from '@/store/types';

describe('canonical sanitizeFilename (Phase S3)', () => {
  it('matches Rust adversarial vectors', () => {
    expect(sanitizeFilename('report\u202Efdp.exe')).toBe('reportfdp.exe');
    expect(sanitizeFilename('in\u200Bvis\uFEFFible.pdf')).toBe('invisible.pdf');
    expect(sanitizeFilename('CON .txt')).toBe('_CON .txt');
    expect(sanitizeFilename('nul')).toBe('_nul');
    expect(sanitizeFilename('COM1.exe')).toBe('_COM1.exe');
    expect(sanitizeFilename('..foo')).toBe('foo');
    expect(sanitizeFilename('-rf.sh')).toBe('rf.sh');
    expect(sanitizeFilename('a:b*c?.exe')).toBe('abc.exe');
    expect(sanitizeFilename('trailing. . . ')).toBe('trailing');
    expect(sanitizeFilename('...')).toBe('Unknown');
    expect(sanitizeFilename('\u202E\u200B')).toBe('Unknown');
  });

  it('caps length to 200 chars and 255 UTF-8 bytes while preserving extension', () => {
    const longName = `${'a'.repeat(250)}.tar`;
    const capped = sanitizeFilename(longName);
    expect(Array.from(capped).length).toBe(200);
    expect(capped.endsWith('.tar')).toBe(true);

    const enc = new TextEncoder();
    const cjkCapped = sanitizeFilename(`${'漢'.repeat(120)}.mp4`);
    expect(Array.from(cjkCapped).length).toBeLessThanOrEqual(200);
    expect(enc.encode(cjkCapped).length).toBeLessThanOrEqual(255);
    expect(cjkCapped.endsWith('.mp4')).toBe(true);

    const emojiCapped = sanitizeFilename(`${'😀'.repeat(80)}.bin`);
    expect(Array.from(emojiCapped).length).toBeLessThanOrEqual(200);
    expect(enc.encode(emojiCapped).length).toBeLessThanOrEqual(255);
    expect(emojiCapped.endsWith('.bin')).toBe(true);
  });
});

describe('assessDownloadRisk (Phase S3)', () => {
  it('flags double extensions, high-risk types, and punycode domains', () => {
    const dbl = assessDownloadRisk('https://example.com/invoice.pdf.exe', 'invoice.pdf.exe');
    expect(dbl.risky).toBe(true);
    expect(dbl.reasons).toContain('executable');
    expect(dbl.reasons).toContain('double-extension');

    const puny = assessDownloadRisk('https://xn--pple-43d.com/file.pdf', 'file.pdf');
    expect(puny.risky).toBe(true);
    expect(puny.reasons).toContain('punycode-domain');

    const merged = assessDownloadRisk(
      'https://example.com/doc.pdf',
      'doc.pdf',
      ['EXECUTABLE', 'unknown-evil', 'disk-image'],
      false
    );
    expect(merged.risky).toBe(true);
    expect(merged.reasons).toEqual(['executable', 'disk-image']);

    const safe = assessDownloadRisk('https://example.com/report.pdf', 'report.pdf');
    expect(safe.risky).toBe(false);
    expect(safe.reasons).toEqual([]);

    const nonPuny = assessDownloadRisk('https://foo-xn--bar.com/report.pdf', 'report.pdf');
    expect(nonPuny.risky).toBe(false);
    expect(nonPuny.reasons).toEqual([]);
  });
});

describe('stagedQueue cap and duplicate coalescing (Phase S3)', () => {
  it('caps queued items at 25 and coalesces duplicate URLs', async () => {
    let stagedDownload: StagedDownload | null = null;
    const set = (partial: unknown) => {
      if (typeof partial === 'function') {
        const next = (partial as (s: { stagedDownload: StagedDownload | null }) => { stagedDownload?: StagedDownload | null })({ stagedDownload });
        if ('stagedDownload' in next) stagedDownload = next.stagedDownload ?? null;
      } else if (partial && typeof partial === 'object' && 'stagedDownload' in partial) {
        stagedDownload = (partial as { stagedDownload: StagedDownload | null }).stagedDownload;
      }
    };
    const get = () => ({ stagedDownload }) as unknown as Parameters<typeof createStageActions>[1] extends () => infer R ? R : never;

    const { stageDownload, clearStagedDownload } = createStageActions(
      set as unknown as Parameters<typeof createStageActions>[0],
      get
    );

    await stageDownload({ url: 'https://example.com/0.zip', headers: [] });
    // Duplicate of currently shown item must be ignored
    await stageDownload({ url: 'https://example.com/0.zip', headers: [] });
    // Enqueue more than MAX_STAGED_QUEUE_ITEMS unique items plus duplicates
    for (let i = 1; i <= MAX_STAGED_QUEUE_ITEMS + 10; i++) {
      await stageDownload({ url: `https://example.com/${i}.zip`, headers: [] });
      await stageDownload({ url: `https://example.com/${i}.zip`, headers: [] });
    }

    const drained: string[] = [];
    let guard = 0;
    while (stagedDownload !== null && guard < 100) {
      const current = stagedDownload as StagedDownload;
      drained.push(current.url);
      await clearStagedDownload();
      guard++;
    }
    expect(drained.length).toBe(1 + MAX_STAGED_QUEUE_ITEMS);
    expect(new Set(drained).size).toBe(drained.length);
  });
});

describe('grab_media untrusted cookie confirmation gate (Phase S3)', () => {
  it('prompts before running yt-dlp with cookies on non-allowlisted hosts', async () => {
    const stageDownload = vi.fn();
    const onConfirmUntrustedGrab = vi.fn();

    await handleBrowserGrabMediaPayload(
      {
        pageUrl: 'https://untrusted-site.example/watch',
        cookies: 'session=abc123',
      },
      stageDownload,
      { onConfirmUntrustedGrab }
    );

    expect(onConfirmUntrustedGrab).toHaveBeenCalledTimes(1);
    expect(onConfirmUntrustedGrab).toHaveBeenCalledWith(
      expect.objectContaining({ pageUrl: 'https://untrusted-site.example/watch' }),
      'https://untrusted-site.example/watch'
    );
    expect(stageDownload).not.toHaveBeenCalled();
  });
});
