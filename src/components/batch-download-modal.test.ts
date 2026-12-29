import { describe, it, expect, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@/lib/drivePicker', () => ({ loadSystemDrives: vi.fn(async () => []) }));
vi.mock('@/store', () => ({
  useAppStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) }
  ),
}));

import { buildBatchItemHeaders } from './batch-download-modal';

describe('buildBatchItemHeaders', () => {
  it('attaches page cookies only to same-origin batch items', () => {
    const payload = {
      urls: [],
      pageUrl: 'https://app.example.com/files',
      cookies: 'sid=secret',
      referrer: 'https://app.example.com/files',
      userAgent: 'TestUA/1.0',
    };

    expect(buildBatchItemHeaders(payload, { url: 'https://app.example.com/a.zip' })).toEqual([
      'Cookie: sid=secret',
      'Referer: https://app.example.com/files',
      'User-Agent: TestUA/1.0',
    ]);
    expect(buildBatchItemHeaders(payload, { url: 'https://cdn.other.example/b.zip' })).toEqual([
      'Referer: https://app.example.com/files',
      'User-Agent: TestUA/1.0',
    ]);
  });

  it('omits page cookies when pageUrl is absent or invalid', () => {
    expect(
      buildBatchItemHeaders(
        { urls: [], pageUrl: 'javascript:alert(1)', cookies: 'sid=secret' },
        { url: 'https://app.example.com/a.zip' }
      )
    ).toEqual([]);
    expect(
      buildBatchItemHeaders(
        { urls: [], cookies: 'sid=secret' },
        { url: 'https://app.example.com/a.zip' }
      )
    ).toEqual([]);
  });

  it('prefers item-level cookies when present and strips control chars', () => {
    const headers = buildBatchItemHeaders(
      { urls: [], pageUrl: 'https://app.example.com/files', cookies: 'sid=page' },
      { url: 'https://cdn.other.example/b.zip', cookies: 'item=tok\r\n' }
    );
    expect(headers).toEqual(['Cookie: item=tok']);

    const blankItemCookies = buildBatchItemHeaders(
      { urls: [], pageUrl: 'https://app.example.com/files', cookies: 'sid=page' },
      { url: 'https://app.example.com/a.zip', cookies: '  \r\n ' }
    );
    expect(blankItemCookies).toEqual(['Cookie: sid=page']);
  });
});
