import { invoke } from '@tauri-apps/api/core';
import { isPublicHttpUrl } from './utils';

export interface PublicUrlRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface PublicUrlResponse {
  status: number;
  ok: boolean;
  contentType: string;
  headers: Record<string, string>;
  body: string;
  finalUrl: string;
}

export interface NativeMessagingStatus {
  registered: boolean;
  hostName: string;
  manifestPaths: string[];
  extraOrigins: string[];
}

/**
 * Returns true when running inside the Tauri desktop WebView runtime.
 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Returns true when running with an active Tauri IPC bridge (`__TAURI_INTERNALS__.invoke`).
 */
export function hasTauriIpc(): boolean {
  if (!isTauri()) return false;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === 'function';
}

/**
 * Returns true when running inside Tauri's `"main"` window (or when window
 * metadata is absent in legacy test mocks). Returns false outside Tauri or
 * inside secondary windows such as `"progress-*"` that lack main-window
 * capabilities like `autostart:default`.
 */
export function isMainTauriWindow(): boolean {
  if (!isTauri()) return false;
  const label = (
    window as unknown as {
      __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } };
    }
  ).__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
  return label === undefined || label === 'main';
}

/**
 * Returns true on Windows user agents / platforms.
 */
export function isWindows(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '';
  return /win/i.test(platform) || /windows/i.test(navigator.userAgent);
}

/**
 * Returns true on macOS user agents / platforms.
 */
export function isMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '';
  return /mac/i.test(platform) || /macintosh|mac os x/i.test(navigator.userAgent);
}

/**
 * Redacts query strings and fragments from a URL before logging so tokens/signatures are not leaked.
 */
export function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const hasQuery = Boolean(parsed.search);
    return `${parsed.origin}${parsed.pathname}${hasQuery ? '?[redacted]' : ''}`;
  } catch {
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    const cut = qIdx !== -1 && hIdx !== -1 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
    return cut !== -1 ? `${rawUrl.slice(0, cut)}?[redacted]` : rawUrl;
  }
}

/**
 * Fetches a public HTTP(S) URL via the Rust `fetch_public_url` IPC command in Tauri
 * (avoiding wildcard plugin-http permissions) with standard `fetch` fallback outside Tauri.
 */
export async function fetchPublicUrl(request: PublicUrlRequest): Promise<PublicUrlResponse> {
  const cleanUrl = request.url.trim();
  if (!isPublicHttpUrl(cleanUrl)) {
    throw new Error('Blocked non-public or invalid HTTP(S) URL.');
  }

  if (request.signal?.aborted) {
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  if (isTauri()) {
    const invokePromise = invoke<PublicUrlResponse>('fetch_public_url', {
      url: cleanUrl,
      ...(request.method ? { method: request.method } : {}),
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
    });

    if (!request.signal) {
      return invokePromise;
    }

    return await new Promise<PublicUrlResponse>((resolve, reject) => {
      const onAbort = () => {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      request.signal!.addEventListener('abort', onAbort, { once: true });
      invokePromise.then(
        (res) => {
          request.signal!.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          request.signal!.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  const res = await fetch(cleanUrl, {
    method: request.method || 'GET',
    headers: request.headers,
    body: request.body,
    signal: request.signal,
  });

  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  let body = '';
  if ((request.method || 'GET').toUpperCase() !== 'HEAD') {
    body = await res.text();
    if (request.maxBytes !== undefined && request.maxBytes > 0 && body.length > request.maxBytes) {
      body = body.slice(0, request.maxBytes);
    }
  }

  return {
    status: res.status,
    ok: res.ok,
    contentType: res.headers.get('content-type') || '',
    headers,
    body,
    finalUrl: res.url || cleanUrl,
  };
}

export function canOpenProgressWindow(gid: string): boolean {
  const trimmed = gid.trim();
  if (!trimmed || trimmed.startsWith('ytdlp:')) return false;
  return /^[0-9a-fA-F]{1,64}$/.test(trimmed);
}

export async function openProgressWindow(gid: string): Promise<void> {
  if (!isTauri()) return;
  const trimmed = gid.trim();
  if (!trimmed) return;
  if (!canOpenProgressWindow(trimmed)) {
    throw new Error('Standalone progress window is only available for direct downloads.');
  }
  await invoke<void>('open_progress_window', { gid: trimmed });
}

export async function getNativeMessagingStatus(): Promise<NativeMessagingStatus | null> {
  if (!isTauri()) return null;
  return invoke<NativeMessagingStatus>('get_native_messaging_status');
}

export async function registerNativeMessagingOrigins(origins: string[]): Promise<string[]> {
  if (!isTauri()) {
    throw new Error('Native messaging registration requires the Tauri desktop runtime.');
  }
  return invoke<string[]>('register_native_messaging_origins', { origins });
}
