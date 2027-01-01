import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export type SpeedUnit = 'MBps' | 'Mbps';

export function formatSpeed(bytesPerSec: number | string, unit: SpeedUnit = 'MBps'): string {
  const speed = typeof bytesPerSec === 'string' ? parseFloat(bytesPerSec) : bytesPerSec;
  if (!speed || isNaN(speed) || speed <= 0) {
    return unit === 'Mbps' ? '0 bps' : '0 B/s';
  }

  if (unit === 'Mbps') {
    const bits = speed * 8;
    const sizes = ['bps', 'Kbps', 'Mbps', 'Gbps'];
    if (bits < 1000) {
      return `${parseFloat(bits.toFixed(2))} bps`;
    }
    const i = Math.min(Math.floor(Math.log10(bits) / 3), sizes.length - 1);
    const val = parseFloat((bits / Math.pow(1000, i)).toFixed(2));
    return `${val} ${sizes[i]}`;
  }

  const k = 1024;
  const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  if (speed < k) {
    return `${parseFloat(speed.toFixed(2))} B/s`;
  }
  const i = Math.min(Math.floor(Math.log(speed) / Math.log(k)), sizes.length - 1);
  const val = parseFloat((speed / Math.pow(k, i)).toFixed(2));
  return `${val} ${sizes[i]}`;
}

export type FileCategory = "all" | "software" | "media" | "documents" | "archives" | "other";

export function getFileCategory(fileName: string): FileCategory {
  if (!fileName || typeof fileName !== 'string') return 'other';
  const base = fileName.split(/[/\\]/).pop() || '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return 'other';
  const ext = base.slice(dotIdx + 1).toLowerCase();

  if (['exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'app'].includes(ext)) return 'software';
  if (['mp4', 'mkv', 'avi', 'mov', 'mp3', 'wav', 'flac', 'jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) return 'media';
  if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv'].includes(ext)) return 'documents';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'iso'].includes(ext)) return 'archives';

  return 'other';
}

export type ChecksumAlgorithm = "md5" | "sha1" | "sha224" | "sha256" | "sha384" | "sha512";

export interface DetectedChecksum {
  algorithm: ChecksumAlgorithm;
  digest: string;
  source: "labeled" | "raw-length" | "manual" | "checksum-file";
}

const EXPECTED_LENGTHS: Record<ChecksumAlgorithm, number> = {
  md5: 32, sha1: 40, sha224: 56, sha256: 64, sha384: 96, sha512: 128
};

export function validateChecksum(c: DetectedChecksum): boolean {
  if (!c || !c.algorithm || !c.digest) return false;
  const expectedLen = EXPECTED_LENGTHS[c.algorithm];
  if (!expectedLen) return false;
  if (c.digest.length !== expectedLen) return false;
  if (!/^[a-fA-F0-9]+$/.test(c.digest)) return false;
  return true;
}

export function formatChecksum(c: DetectedChecksum | string | undefined): string | undefined {
  if (!c) return undefined;

  if (typeof c === 'string') {
    const trimmed = c.trim();
    if (!trimmed) return undefined;
    // Fallback for legacy raw strings: strictly validate hex + known algorithm/digest length
    if (trimmed.includes('=')) {
      const eqIdx = trimmed.indexOf('=');
      const rawAlgo = trimmed.slice(0, eqIdx).trim().toLowerCase().replace('-', '');
      const rawDigest = trimmed.slice(eqIdx + 1).replace(/[\s:-]/g, '').toLowerCase();
      if (!(rawAlgo in EXPECTED_LENGTHS)) return undefined;
      const algo = rawAlgo as ChecksumAlgorithm;
      if (!validateChecksum({ algorithm: algo, digest: rawDigest, source: 'manual' })) {
        return undefined;
      }
      return `${algo.replace('sha', 'sha-')}=${rawDigest}`;
    }
    const cleanHash = trimmed.replace(/[\s:-]/g, '').toLowerCase();
    if (!/^[a-f0-9]+$/.test(cleanHash)) return undefined;
    switch (cleanHash.length) {
      case 32: return `md5=${cleanHash}`;
      case 40: return `sha-1=${cleanHash}`;
      case 56: return `sha-224=${cleanHash}`;
      case 64: return `sha-256=${cleanHash}`;
      case 96: return `sha-384=${cleanHash}`;
      case 128: return `sha-512=${cleanHash}`;
      default: return undefined;
    }
  }

  // New structured format
  if (!validateChecksum(c)) return undefined;

  // aria2c expects "sha-256" not "sha256"
  const algoFormat = c.algorithm.replace("sha", "sha-");
  return `${algoFormat}=${c.digest.toLowerCase()}`;
}

export interface SystemDrive {
  id: string;
  label: string;
  mount_point: string;
  free_space: number;
  total_space: number;
  is_removable: boolean;
}

export function formatDriveSpace(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B free";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1000) {
    const tb = gb / 1024;
    return `${tb >= 10 ? Math.round(tb) : tb.toFixed(1)} TB free`;
  }
  if (gb >= 1) {
    return `${Math.round(gb)} GB free`;
  }
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB free`;
}

const CANONICAL_FILENAME_MAX_CHARS = 200;
const CANONICAL_FILENAME_MAX_BYTES = 255;
const UTF8_ENCODER = new TextEncoder();
const FORMAT_AND_CONTROL_RE = /[\p{Cf}\x00-\x1f\x7f-\x9f]/gu;
const WINDOWS_RESERVED_STEM_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const DISALLOWED_FILENAME_CHARS_RE = /[/\\:*?"<>|]/g;

function truncateToCharAndByteBudget(input: string, maxChars: number, maxBytes: number): string {
  let out = '';
  let charCount = 0;
  let byteCount = 0;
  for (const ch of input) {
    const nextBytes = UTF8_ENCODER.encode(ch).length;
    if (charCount + 1 > maxChars || byteCount + nextBytes > maxBytes) {
      break;
    }
    out += ch;
    charCount += 1;
    byteCount += nextBytes;
  }
  return out;
}

function capFilenamePreservingExt(name: string, maxChars: number): string {
  const maxBytes = CANONICAL_FILENAME_MAX_BYTES;
  if (Array.from(name).length <= maxChars && UTF8_ENCODER.encode(name).length <= maxBytes) {
    return name;
  }
  const lastDot = name.lastIndexOf('.');
  if (lastDot > 0) {
    const ext = name.slice(lastDot);
    const extChars = Array.from(ext).length;
    const extBytes = UTF8_ENCODER.encode(ext).length;
    if (extChars > 1 && extChars <= 20 && extChars < maxChars && extBytes < maxBytes) {
      const allowedStemChars = maxChars - extChars;
      const allowedStemBytes = maxBytes - extBytes;
      const stem = truncateToCharAndByteBudget(
        name.slice(0, lastDot),
        allowedStemChars,
        allowedStemBytes
      ).replace(/[.\s]+$/, '');
      if (stem) return `${stem}${ext}`;
    }
  }
  return truncateToCharAndByteBudget(name, maxChars, maxBytes).replace(/[.\s]+$/, '');
}

/**
 * Canonical filename sanitizer mirroring Rust `bridge::sanitize_canonical_filename`.
 * Strips Unicode Cc (C0/C1) and Cf (BiDi/RLO/zero-width/BOM), path/reserved symbols,
 * leading `.`/`-`, trailing `.`/whitespace, guards Windows reserved stems, and caps length to 200 chars.
 */
export function sanitizeFilename(raw: string | undefined | null): string {
  if (!raw) return 'Unknown';
  let name = raw
    .replace(FORMAT_AND_CONTROL_RE, '')
    .replace(DISALLOWED_FILENAME_CHARS_RE, '');
  let prev: string;
  do {
    prev = name;
    name = name.trim().replace(/^[-.]+/, '').replace(/[.\s]+$/, '');
  } while (name !== prev);
  if (!name || name === '.' || name === '..') return 'Unknown';
  const stem = name.split('.')[0].replace(/[.\s]+$/, '');
  if (WINDOWS_RESERVED_STEM_RE.test(stem)) {
    name = `_${name}`;
  }
  name = capFilenamePreservingExt(name, CANONICAL_FILENAME_MAX_CHARS).replace(/[.\s]+$/, '');
  if (!name || name === '.' || name === '..') return 'Unknown';
  return name;
}

const HIGH_RISK_DOWNLOAD_EXTENSIONS = new Set([
  'exe', 'msi', 'msix', 'appx', 'bat', 'cmd', 'com', 'scr', 'pif', 'ps1', 'vbs', 'vbe',
  'js', 'jse', 'wsf', 'wsh', 'sh', 'bash', 'zsh', 'ksh', 'csh', 'desktop', 'appimage',
  'run', 'hta', 'lnk', 'url', 'reg', 'msc', 'cpl', 'chm', 'iso', 'img', 'vhd', 'vhdx',
  'docm', 'xlsm', 'pptm', 'webloc', 'applescript', 'scpt', 'flatpakref', 'command',
]);

const ALLOWED_RISK_REASON_SET = new Set([
  'executable',
  'script',
  'shortcut',
  'disk-image',
  'macro-document',
  'double-extension',
  'punycode-domain',
  'archive',
  'installer',
  'desktop-entry',
]);

const DECOY_FIRST_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'jpg', 'jpeg', 'png', 'gif',
  'webp', 'mp4', 'mp3', 'zip', 'rar', '7z', 'csv',
]);

export interface DownloadRiskAssessment {
  risky: boolean;
  reasons: string[];
}

export function assessDownloadRisk(
  url: string,
  filename?: string,
  explicitReasons?: string[],
  explicitRisky?: boolean
): DownloadRiskAssessment {
  const reasons = new Set<string>();
  if (Array.isArray(explicitReasons)) {
    for (const r of explicitReasons) {
      if (typeof r === 'string') {
        const norm = r.trim().toLowerCase();
        if (ALLOWED_RISK_REASON_SET.has(norm)) reasons.add(norm);
      }
    }
  }

  let candidateName = (filename || '').trim();
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase().split('.').some((label) => label.startsWith('xn--'))) {
      reasons.add('punycode-domain');
    }
    if (!candidateName) {
      candidateName = parsed.pathname.split('/').filter(Boolean).pop() || '';
    }
  } catch {
    // Ignore invalid URL here; caller validates URLs separately
  }

  if (candidateName) {
    const cleanName = candidateName.replace(FORMAT_AND_CONTROL_RE, '').replace(/[.\s]+$/, '');
    const parts = cleanName.split('.').filter(Boolean);
    if (parts.length >= 2) {
      const lastExt = parts[parts.length - 1].toLowerCase();
      if (HIGH_RISK_DOWNLOAD_EXTENSIONS.has(lastExt)) {
        if (['bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'sh', 'bash', 'zsh', 'ksh', 'csh', 'hta', 'applescript', 'scpt', 'command'].includes(lastExt)) {
          reasons.add('script');
        } else if (['iso', 'img', 'vhd', 'vhdx'].includes(lastExt)) {
          reasons.add('disk-image');
        } else if (['lnk', 'url', 'webloc', 'flatpakref'].includes(lastExt)) {
          reasons.add('shortcut');
        } else if (['docm', 'xlsm', 'pptm'].includes(lastExt)) {
          reasons.add('macro-document');
        } else if (lastExt === 'desktop') {
          reasons.add('desktop-entry');
        } else {
          reasons.add('executable');
        }
        if (parts.length >= 3) {
          const prevExt = parts[parts.length - 2].toLowerCase();
          if (DECOY_FIRST_EXTENSIONS.has(prevExt)) {
            reasons.add('double-extension');
          }
        }
      }
    }
  }

  return {
    risky: Boolean(explicitRisky) || reasons.size > 0,
    reasons: Array.from(reasons),
  };
}

/**
 * Safely decodes a URL percent-encoded filename (e.g. "Last%20Man%20in%20Tower%20%282026%29.mkv" -> "Last Man in Tower (2026).mkv")
 * and extracts the base name without leading directory separators or directory traversal sequences.
 */
export function decodeFilename(filename: string | undefined | null): string {
  if (!filename) return "Unknown";
  let name = filename;
  for (let i = 0; i < 2; i++) {
    try {
      const decoded = decodeURIComponent(name);
      if (decoded === name) break;
      name = decoded;
    } catch {
      break;
    }
  }
  name = name.replace(FORMAT_AND_CONTROL_RE, '');
  name = name.replace(/[/\\]+$/, '');
  const segments = name.split(/[/\\]/).filter(Boolean);
  name = segments.pop() || "";
  name = name.replace(/^(\.\.[\/\\])+/, '');
  return sanitizeFilename(name);
}

/**
 * Parses Content-Disposition header supporting both standard filename="..."
 * and RFC 5987 / RFC 6266 filename*=UTF-8''... percent-encoded formats.
 */
export function parseContentDispositionFilename(header: string | null | undefined): string | null {
  if (!header) return null;

  // RFC 5987 / RFC 6266: filename*=UTF-8''encoded_name
  const rfc5987Match = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i);
  if (rfc5987Match && rfc5987Match[1]) {
    const raw = rfc5987Match[1].trim().replace(/^["']|["']$/g, '');
    return decodeFilename(raw);
  }

  // Standard: filename="name" or filename=name
  const standardMatch = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  if (standardMatch) {
    const raw = standardMatch[1] || standardMatch[2];
    if (raw) return decodeFilename(raw.trim());
  }

  return null;
}

/**
 * Resolves a safe download folder for a given drive mount point.
 * Avoids setting system roots ('/', '/home', 'C:\') directly which fail with EACCES permissions
 * or compromise deletion safety boundaries.
 */
export function resolveSafeDriveDownloadPath(mountPoint: string, defaultDir?: string): string {
  if (!mountPoint) return defaultDir || ''; // agyis: no-mutant
  const norm = mountPoint.replace(/[\\/]+$/, '');
  const lower = norm.toLowerCase();
  if (!norm || norm === '/' || norm === '/home' || lower === 'c:' || lower === 'c:\\') { // agyis: no-mutant
    return defaultDir || ''; // agyis: no-mutant
  }
  return `${norm}/Downloads`;
}

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BLOCKED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'transfer-encoding',
  'content-length',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

/**
 * Checks whether rawUrl parses as an http: or https: URL with a non-empty hostname and no control chars.
 */
export function isSafeHttpUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether rawUrl is an http: or https: loopback range-proxy URL targeting `/stream/...`.
 */
export function isLoopbackRangeProxyUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      (host === '127.0.0.1' || host === '::1' || host === '[::1]') &&
      parsed.pathname.startsWith('/stream/')
    );
  } catch {
    return false;
  }
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isNonPublicIpv4Octets(a: number, b: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(rawHost: string): number[] | null {
  const withoutZone = rawHost.split('%')[0];
  if (!withoutZone.includes(':')) return null;

  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4Octets(tok);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegment(doubleColonParts[0]);
  const tail = parseSegment(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isNonPublicIpv6(groups: number[]): boolean {
  const isAllZeroPrefix5 =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  // Unspecified :: or loopback ::1
  if (isAllZeroPrefix5 && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  if (isAllZeroPrefix5 && (groups[5] === 0xffff || groups[5] === 0)) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    return isNonPublicIpv4Octets(a, b);
  }
  // ULA fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Validates that rawUrl is an HTTP(S) URL targeting a public host (blocking loopback,
 * link-local, RFC1918 private ranges, ULA, and IPv4-mapped IPv6 addresses).
 */
export function isPublicHttpUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      return false;
    }

    const ipv4 = parseIpv4Octets(host);
    if (ipv4) {
      return !isNonPublicIpv4Octets(ipv4[0], ipv4[1]);
    }

    const ipv6 = parseIpv6Groups(host);
    if (ipv6) {
      return !isNonPublicIpv6(ipv6);
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Validates that rawUrl is an HTTP(S) URL whose hostname belongs to youtube.com or youtu.be.
 */
export function isYouTubePageUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

const MEDIA_HOST_SUFFIXES = [
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'vimeo.com',
  'twitch.tv',
  'instagram.com',
  'reddit.com',
  'redd.it',
  'dailymotion.com',
  'soundcloud.com',
  'bilibili.com',
  'facebook.com',
  'fb.watch',
];

/**
 * Returns true when rawUrl is an HTTP(S) URL targeting a known media-hosting site
 * suitable for yt-dlp extraction.
 */
export function isMediaPageUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    return MEDIA_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

/**
 * Returns true when rawUrl is an HTTP(S) URL that looks like a playlist, channel,
 * set, or album page suitable for opt-in flat playlist extraction.
 */
export function isPlaylistLikeUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.searchParams.get('list')?.trim()) {
      return true;
    }
    const path = parsed.pathname.toLowerCase();
    if (path === '/playlist' || path.startsWith('/playlist/')) {
      return true;
    }
    if (path.includes('/channel/') || path.includes('/sets/') || path.includes('/album/')) {
      return true;
    }
    if (path.startsWith('/@') || path.includes('/@')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const MANIFEST_EXT_RE = /\.(?:m3u8|mpd)$/i;

/**
 * Returns true when rawUrl is an HTTP(S) URL whose pathname ends with an HLS (.m3u8)
 * or DASH (.mpd) streaming manifest extension (case-insensitive, query/hash safe).
 */
export function isManifestUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return MANIFEST_EXT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

const DIRECT_MEDIA_EXT_RE =
  /\.(?:mp4|mkv|webm|mov|avi|flv|wmv|m4v|mp3|m4a|aac|ogg|opus|flac|wav|ts|m4s)$/i;

/**
 * Returns true when rawUrl is an HTTP(S) URL whose pathname ends with a direct
 * downloadable video or audio extension (excluding HLS/DASH manifests).
 */
export function isDirectMediaUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return DIRECT_MEDIA_EXT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Sanitizes "Name: Value" HTTP header lines against CRLF/NUL injection, blank keys/values,
 * and hop-by-hop / request-smuggling / host-spoofing headers.
 */
export function sanitizeHeaderLines(headers: string[]): string[] {
  if (!Array.isArray(headers)) return [];
  const result: string[] = [];
  for (const raw of headers) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/[\r\n\0]/g, '');
    const colonIdx = cleaned.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = cleaned.slice(0, colonIdx).trim();
    const value = cleaned.slice(colonIdx + 1).trim();
    if (!key || !value) continue;
    if (!HEADER_TOKEN_RE.test(key)) continue;
    if (BLOCKED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    result.push(`${key}: ${value}`);
  }
  return result;
}

/**
 * Sanitizes a key-value header record against non-string values, CRLF/NUL injection,
 * blank keys/values, and hop-by-hop / host-spoofing headers.
 */
export function sanitizeHeaderRecord(record: Record<string, unknown>): Record<string, string> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {};
  const result: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(record)) {
    if (typeof rawVal !== 'string') continue;
    const key = rawKey.replace(/[\r\n\0]/g, '').trim();
    const val = rawVal.replace(/[\r\n\0]/g, '').trim();
    if (!key || !val) continue;
    if (!HEADER_TOKEN_RE.test(key)) continue;
    if (BLOCKED_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    result[key] = val;
  }
  return result;
}

/**
 * Generates a unique identifier, using `crypto.randomUUID()` when available
 * and falling back to a timestamp + random suffix.
 */
export function createId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}



