import { invoke } from '@tauri-apps/api/core';
import type { Store } from '@tauri-apps/plugin-store';
import { aria2Client, type Aria2Download } from '@/lib/aria2Client';
import { isTauri } from '@/lib/platform';
import { isLoopbackRangeProxyUrl, sanitizeHeaderLines } from '@/lib/utils';
import type { CachedMeta } from './muxRunner';

export const MAX_REBOUND_PROXY_GIDS = 500;
export const LOOPBACK_RANGE_PROXY_RE = /^http:\/\/127\.0\.0\.1:\d+\/stream\/[^/?#]+$/;

const reboundProxyGids = new Set<string>();

/**
 * Records a GID as having had its loopback proxy URI checked/rebound, enforcing a bounded FIFO cap.
 */
export function recordReboundProxyGid(gid: string): void {
  if (!gid) return;
  if (reboundProxyGids.has(gid)) {
    reboundProxyGids.delete(gid);
  } else if (reboundProxyGids.size >= MAX_REBOUND_PROXY_GIDS) {
    const oldest = reboundProxyGids.values().next().value;
    if (oldest !== undefined) {
      reboundProxyGids.delete(oldest);
    }
  }
  reboundProxyGids.add(gid);
}

/**
 * Removes a GID from the bounded rebound proxy cache.
 */
export function pruneReboundProxyGid(gid: string): void {
  if (gid) {
    reboundProxyGids.delete(gid);
  }
}

export function clearReboundProxyGids(): void {
  reboundProxyGids.clear();
}

export function hasReboundProxyGid(gid: string): boolean {
  return reboundProxyGids.has(gid);
}

export function getReboundProxyGidCount(): number {
  return reboundProxyGids.size;
}

/**
 * Returns true if rawUrl is an HTTP(S) URL whose hostname belongs to googlevideo.com.
 */
export function isGooglevideoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    return host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
  } catch {
    return false;
  }
}

/**
 * Registers googlevideo.com URLs with the Rust range proxy and returns the local loopback stream URI.
 */
export async function resolveAria2DownloadUrl(rawUrl: string, headers: string[]): Promise<string> {
  if (isTauri() && isGooglevideoUrl(rawUrl)) {
    try {
      const proxied = await invoke<string>('register_range_proxy_target', {
        url: rawUrl,
        headers: sanitizeHeaderLines(headers),
      });
      if (typeof proxied === 'string' && LOOPBACK_RANGE_PROXY_RE.test(proxied)) {
        return proxied;
      }
      console.warn('Range proxy returned unexpected URI, falling back to direct URL:', proxied);
    } catch (err) {
      console.warn('Failed to register range proxy target, falling back to direct URL:', err);
    }
  }
  return rawUrl;
}

/**
 * Resolves aria2 proxy options from the Tauri backend for non-loopback target URLs.
 * Fails closed by propagating backend errors instead of falling back to direct connections.
 */
export async function resolveAria2ProxyOptionsForUrl(
  targetUrl: string
): Promise<Record<string, string>> {
  if (!isTauri() || isLoopbackRangeProxyUrl(targetUrl)) {
    return {};
  }
  const opts = await invoke<Record<string, string> | null>('resolve_aria2_proxy_options', {
    targetUrl,
  });
  return opts && typeof opts === 'object' ? opts : {};
}

/**
 * Rebinds stale loopback range-proxy URIs on paused/waiting tasks via aria2Client.changeUri.
 */
export async function rebindStaleProxyUri(
  gid: string,
  getMetaStore: () => Promise<Store>,
  dl?: Aria2Download,
  cachedOverride?: CachedMeta | null
): Promise<boolean> {
  if (!isTauri()) return true;
  if (reboundProxyGids.has(gid)) return true;

  try {
    const metaStore = await getMetaStore();
    const cached = cachedOverride !== undefined ? cachedOverride : await metaStore.get<CachedMeta>(gid);
    const uris = dl?.files?.[0]?.uris || cached?.files?.[0]?.uris;
    const staleUri = uris?.find((u) => isLoopbackRangeProxyUrl(u.uri))?.uri;

    if (!staleUri) {
      if (uris && uris.length > 0) {
        recordReboundProxyGid(gid);
      }
      return true;
    }

    if (!cached?.downloadUrl || !isGooglevideoUrl(cached.downloadUrl)) {
      recordReboundProxyGid(gid);
      return true;
    }

    const freshUri = await resolveAria2DownloadUrl(cached.downloadUrl, cached.headers || []);
    if (!LOOPBACK_RANGE_PROXY_RE.test(freshUri)) {
      return false;
    }
    await aria2Client.changeOption(gid, { 'all-proxy': '' });
    if (freshUri !== staleUri) {
      await aria2Client.changeUri(gid, 1, [staleUri], [freshUri]);
    }
    recordReboundProxyGid(gid);
    return true;
  } catch (err) {
    console.warn(`Failed to rebind stale range proxy URI for gid ${gid}:`, err);
    return false;
  }
}
