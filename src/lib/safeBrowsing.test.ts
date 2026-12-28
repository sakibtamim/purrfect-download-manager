import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  checkUrlSafety,
  validateSafeBrowsingApiKey,
  getSafeBrowsingApiKey,
  setSafeBrowsingApiKey,
  _resetSafeBrowsingForTesting,
} from './safeBrowsing';

describe('safeBrowsing unified client', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _resetSafeBrowsingForTesting();
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('sends X-Goog-Api-Key header and consistent clientId without putting key in query string', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({}),
      url: 'https://safebrowsing.googleapis.com/v4/threatMatches:find',
    });
    globalThis.fetch = fetchMock;

    const result = await checkUrlSafety('https://example.com/file.zip', '  AIzaTestKey123  ');
    expect(result).toEqual({ safe: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://safebrowsing.googleapis.com/v4/threatMatches:find');
    expect(url).not.toContain('key=');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': 'AIzaTestKey123',
    });
    const body = JSON.parse(String(init.body));
    expect(body.client.clientId).toBe('purrfect-download-manager');
  });

  it('returns unsafe result when Safe Browsing reports a match', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ matches: [{ threatType: 'MALWARE' }] }),
      url: 'https://safebrowsing.googleapis.com/v4/threatMatches:find',
    });

    const result = await checkUrlSafety('https://malware.example.com/bad.exe', 'AIzaTestKey123');
    expect(result).toEqual({ safe: false, threatType: 'MALWARE' });
  });

  it('handles malformed JSON and API error responses cleanly', async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => 'not-json',
      url: 'https://safebrowsing.googleapis.com/v4/threatMatches:find',
    });
    await expect(validateSafeBrowsingApiKey('bad-json-key')).rejects.toThrow(/invalid JSON/i);

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: { message: 'API key not valid.' } }),
      url: 'https://safebrowsing.googleapis.com/v4/threatMatches:find',
    });
    await expect(validateSafeBrowsingApiKey('invalid-key')).rejects.toThrow('API key not valid.');
  });

  it('stores API key in memory outside Tauri', async () => {
    expect(await getSafeBrowsingApiKey()).toBe('');
    await setSafeBrowsingApiKey('  my-secret-key  ');
    expect(await getSafeBrowsingApiKey()).toBe('my-secret-key');
  });
});
