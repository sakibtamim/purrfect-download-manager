import { invoke } from '@tauri-apps/api/core';
import { fetchPublicUrl, isTauri } from './platform';

const SAFE_BROWSING_ENDPOINT = 'https://safebrowsing.googleapis.com/v4/threatMatches:find';
const SAFE_BROWSING_CLIENT_ID = 'purrfect-download-manager';
const SAFE_BROWSING_CLIENT_VERSION = '1.0.0';

let fallbackSafeBrowsingKey = '';

export interface SafeBrowsingCheckResult {
  safe: boolean;
  threatType?: string;
}

interface SafeBrowsingApiResponse {
  error?: { message?: string };
  matches?: Array<{ threatType?: string }>;
}

/**
 * Loads the Google Safe Browsing API key from the OS-backed Tauri command.
 * Outside Tauri (tests/browser preview), reads from process memory only.
 */
export async function getSafeBrowsingApiKey(): Promise<string> {
  if (isTauri()) {
    const key = await invoke<string>('get_safe_browsing_api_key');
    return typeof key === 'string' ? key.trim() : '';
  }
  return fallbackSafeBrowsingKey;
}

/**
 * Stores the Google Safe Browsing API key via the Tauri backend command so it is
 * never persisted in plaintext inside `settings.json`.
 */
export async function setSafeBrowsingApiKey(key: string): Promise<void> {
  const trimmed = key.trim();
  if (isTauri()) {
    await invoke<void>('set_safe_browsing_api_key', { key: trimmed });
    return;
  }
  fallbackSafeBrowsingKey = trimmed;
}

export function _resetSafeBrowsingForTesting(): void {
  fallbackSafeBrowsingKey = '';
}

/**
 * Queries Google Safe Browsing v4 via `fetchPublicUrl` using the `X-Goog-Api-Key` header.
 */
export async function checkUrlSafety(
  url: string,
  apiKey: string,
  options?: {
    threatTypes?: string[];
    signal?: AbortSignal;
  }
): Promise<SafeBrowsingCheckResult> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { safe: true };
  }

  const threatTypes = options?.threatTypes ?? [
    'MALWARE',
    'SOCIAL_ENGINEERING',
    'UNWANTED_SOFTWARE',
    'POTENTIALLY_HARMFUL_APPLICATION',
  ];

  const res = await fetchPublicUrl({
    url: SAFE_BROWSING_ENDPOINT,
    method: 'POST',
    signal: options?.signal,
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': trimmedKey,
    },
    body: JSON.stringify({
      client: {
        clientId: SAFE_BROWSING_CLIENT_ID,
        clientVersion: SAFE_BROWSING_CLIENT_VERSION,
      },
      threatInfo: {
        threatTypes,
        platformTypes: ['ANY_PLATFORM'],
        threatEntryTypes: ['URL'],
        threatEntries: [{ url }],
      },
    }),
  });

  let data: SafeBrowsingApiResponse | null = null;
  if (res.body && res.body.trim()) {
    try {
      data = JSON.parse(res.body) as SafeBrowsingApiResponse;
    } catch {
      if (!res.ok) {
        throw new Error(`API Error ${res.status}`);
      }
      throw new Error('Safe Browsing returned an invalid JSON response.');
    }
  }

  if (!res.ok || data?.error) {
    throw new Error(data?.error?.message || `API Error ${res.status}`);
  }

  if (data?.matches && data.matches.length > 0) {
    return {
      safe: false,
      threatType: data.matches[0]?.threatType || 'UNKNOWN_THREAT',
    };
  }

  return { safe: true };
}

/**
 * Validates a Google Safe Browsing API key against a benign URL probe.
 */
export async function validateSafeBrowsingApiKey(apiKey: string, signal?: AbortSignal): Promise<void> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return;
  }
  await checkUrlSafety('http://example.com', trimmedKey, {
    threatTypes: ['MALWARE'],
    signal,
  });
}
