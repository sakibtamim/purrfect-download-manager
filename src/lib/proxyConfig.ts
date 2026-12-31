export type ProxyProtocol = 'http' | 'https';
export type ProxyDefaultMode = 'direct' | 'proxy' | 'pool';

export interface ProxyEntry {
  id: string;
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  hasPassword: boolean;
  enabled: boolean;
  priority: number;
}

export interface ProxyRule {
  id: string;
  pattern: string;
  /** 'direct' | 'pool' | <proxyId> */
  target: string;
  enabled: boolean;
}

export interface ProxyConfig {
  enabled: boolean;
  allowLocalProxy: boolean;
  defaultMode: ProxyDefaultMode;
  defaultProxyId?: string;
  proxies: ProxyEntry[];
  rules: ProxyRule[];
}

export interface ProxyConfigStatus {
  config: ProxyConfig;
  revision: number;
  credentialBackend: string;
}

export const DEFAULT_PROXY_CONFIG: ProxyConfig = {
  enabled: false,
  allowLocalProxy: false,
  defaultMode: 'direct',
  proxies: [],
  rules: [],
};

const PROXY_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidProxyHost(host: string): boolean {
  const trimmed = host.trim();
  if (!trimmed) return false;
  if (/[\s\x00-\x1f\x7f@\/\\?#]/.test(trimmed)) return false;
  if (trimmed.includes('://')) return false;
  return true;
}

export function isLocalOrPrivateProxyHost(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal')
  ) {
    return true;
  }
  if (clean === '::1' || clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (!ipv4Match) return false;
  const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function validateProxyEntry(entry: ProxyEntry, allowLocalProxy: boolean): string | null {
  if (!entry.id || !PROXY_ID_RE.test(entry.id)) {
    return `Invalid proxy ID "${entry.id}".`;
  }
  if (entry.id === 'direct' || entry.id === 'pool') {
    return `Proxy ID "${entry.id}" is reserved.`;
  }
  if (!entry.name.trim()) {
    return 'Proxy name is required.';
  }
  if (entry.protocol !== 'http' && entry.protocol !== 'https') {
    return 'Only HTTP and HTTPS proxies are supported in this build (SOCKS5 requires Gate G3 approval).';
  }
  if (!isValidProxyHost(entry.host)) {
    return `Proxy "${entry.name}": invalid host (use bare hostname or IP without scheme, path, or userinfo).`;
  }
  if (!allowLocalProxy && isLocalOrPrivateProxyHost(entry.host)) {
    return `Proxy "${entry.name}": local/LAN host "${entry.host}" is blocked unless "Allow local/LAN proxy" is enabled.`;
  }
  if (!Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65535) {
    return `Proxy "${entry.name}": port must be between 1 and 65535.`;
  }
  if (entry.username && (entry.username.includes(':') || /[\x00-\x1f\x7f]/.test(entry.username))) {
    return `Proxy "${entry.name}": username must not contain ':' or control characters.`;
  }
  return null;
}

export function validateProxyConfig(config: ProxyConfig): string | null {
  const seenIds = new Set<string>();
  for (const entry of config.proxies) {
    const err = validateProxyEntry(entry, config.allowLocalProxy);
    if (err) return err;
    if (seenIds.has(entry.id)) {
      return `Duplicate proxy ID "${entry.id}".`;
    }
    seenIds.add(entry.id);
  }

  const seenRuleIds = new Set<string>();
  for (const rule of config.rules) {
    if (!rule.id.trim()) return 'Rule ID is required.';
    if (seenRuleIds.has(rule.id)) return `Duplicate rule ID "${rule.id}".`;
    seenRuleIds.add(rule.id);
    const pat = rule.pattern.trim();
    if (!pat || pat.includes('://') || pat.includes('/') || /\s/.test(pat)) {
      return `Invalid domain rule pattern "${rule.pattern}".`;
    }
    if (rule.target !== 'direct' && rule.target !== 'pool' && !seenIds.has(rule.target)) {
      return `Rule "${rule.pattern}" references unknown proxy "${rule.target}".`;
    }
  }

  if (config.defaultMode === 'proxy') {
    const defaultId = config.defaultProxyId?.trim();
    if (defaultId) {
      if (!seenIds.has(defaultId)) {
        return `Default proxy "${defaultId}" does not exist.`;
      }
    } else if (config.enabled) {
      return 'Default proxy is required when defaultMode is "proxy" and proxy routing is enabled.';
    }
  }

  return null;
}

export function normalizeProxyConfig(raw: unknown): ProxyConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PROXY_CONFIG, proxies: [], rules: [] };
  }
  const obj = raw as Partial<ProxyConfig>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : false;
  const allowLocalProxy = typeof obj.allowLocalProxy === 'boolean' ? obj.allowLocalProxy : false;
  const defaultMode: ProxyDefaultMode =
    obj.defaultMode === 'proxy' || obj.defaultMode === 'pool' || obj.defaultMode === 'direct'
      ? obj.defaultMode
      : 'direct';
  const defaultProxyId =
    typeof obj.defaultProxyId === 'string' && obj.defaultProxyId.trim()
      ? obj.defaultProxyId.trim()
      : undefined;

  const proxies: ProxyEntry[] = Array.isArray(obj.proxies)
    ? obj.proxies
        .filter((p): p is ProxyEntry => Boolean(p && typeof p === 'object'))
        .map((p) => ({
          id: typeof p.id === 'string' ? p.id.trim() : '',
          name: typeof p.name === 'string' ? p.name.trim() : '',
          protocol: p.protocol === 'https' ? 'https' : 'http',
          host: typeof p.host === 'string' ? p.host.trim() : '',
          port: typeof p.port === 'number' && Number.isFinite(p.port) ? Math.round(p.port) : 8080,
          ...(typeof p.username === 'string' && p.username.trim() ? { username: p.username.trim() } : {}),
          hasPassword: Boolean(p.hasPassword),
          enabled: typeof p.enabled === 'boolean' ? p.enabled : true,
          priority: typeof p.priority === 'number' && Number.isFinite(p.priority) ? Math.max(0, Math.round(p.priority)) : 10,
        }))
    : [];

  const rules: ProxyRule[] = Array.isArray(obj.rules)
    ? obj.rules
        .filter((r): r is ProxyRule => Boolean(r && typeof r === 'object'))
        .map((r) => ({
          id: typeof r.id === 'string' ? r.id.trim() : '',
          pattern: typeof r.pattern === 'string' ? r.pattern.trim() : '',
          target: typeof r.target === 'string' ? r.target.trim() : 'direct',
          enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
        }))
    : [];

  const candidate: ProxyConfig = {
    enabled,
    allowLocalProxy,
    defaultMode,
    ...(defaultProxyId ? { defaultProxyId } : {}),
    proxies,
    rules,
  };
  return validateProxyConfig(candidate) === null
    ? candidate
    : { ...DEFAULT_PROXY_CONFIG, proxies: [], rules: [] };
}

export function stripProxySecretsForPersistence(config: ProxyConfig): ProxyConfig {
  return {
    ...config,
    proxies: config.proxies.map((p) => ({
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      host: p.host,
      port: p.port,
      ...(p.username ? { username: p.username } : {}),
      hasPassword: false,
      enabled: p.enabled,
      priority: p.priority,
    })),
    rules: config.rules.map((r) => ({ ...r })),
  };
}

export function matchDomainPattern(pattern: string, host: string): boolean {
  const pat = pattern.trim().replace(/\.$/, '').toLowerCase();
  const h = host.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!pat || !h) return false;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2);
    if (!suffix) return false;
    return h.length > suffix.length + 1 && h.endsWith(`.${suffix}`);
  }
  return h === pat;
}

export function previewProxyMatch(config: ProxyConfig, targetUrlOrHost: string): string {
  if (!config.enabled) return 'Direct (proxy routing disabled)';
  let host = targetUrlOrHost.trim();
  try {
    if (host.includes('://')) {
      host = new URL(host).hostname;
    }
  } catch {
    return 'Invalid URL';
  }
  if (!host) return 'Enter a domain or URL';
  for (const rule of config.rules) {
    if (!rule.enabled) continue;
    if (matchDomainPattern(rule.pattern, host)) {
      if (rule.target === 'direct') return `Direct (matched ${rule.pattern})`;
      if (rule.target === 'pool') return `Proxy Pool (matched ${rule.pattern})`;
      const p = config.proxies.find((x) => x.id === rule.target && x.enabled);
      return p
        ? `${p.name} (${p.protocol}://${p.host}:${p.port}) via ${rule.pattern}`
        : `Direct (rule ${rule.pattern} proxy disabled)`;
    }
  }
  if (config.defaultMode === 'direct') return 'Direct (default)';
  if (config.defaultMode === 'pool') return 'Proxy Pool (default)';
  const def = config.proxies.find((x) => x.id === config.defaultProxyId && x.enabled);
  return def ? `${def.name} (${def.protocol}://${def.host}:${def.port}) (default)` : 'Direct (no enabled default proxy)';
}
