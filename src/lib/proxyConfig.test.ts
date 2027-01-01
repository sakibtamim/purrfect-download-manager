import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROXY_CONFIG,
  isLocalOrPrivateProxyHost,
  matchDomainPattern,
  normalizeProxyConfig,
  previewProxyMatch,
  stripProxySecretsForPersistence,
  validateProxyConfig,
  validateProxyEntry,
  type ProxyConfig,
  type ProxyEntry,
} from './proxyConfig';

const publicProxy: ProxyEntry = {
  id: 'p1',
  name: 'Public HTTP',
  protocol: 'http',
  host: '1.1.1.1',
  port: 8080,
  username: 'alice',
  hasPassword: true,
  enabled: true,
  priority: 1,
};

describe('proxyConfig', () => {
  it('matches exact and wildcard domains case-insensitively', () => {
    expect(matchDomainPattern('example.com', 'example.com')).toBe(true);
    expect(matchDomainPattern('EXAMPLE.COM', 'example.com.')).toBe(true);
    expect(matchDomainPattern('example.com', 'sub.example.com')).toBe(false);
    expect(matchDomainPattern('*.example.com', 'sub.example.com')).toBe(true);
    expect(matchDomainPattern('*.example.com', 'a.b.example.com')).toBe(true);
    expect(matchDomainPattern('*.example.com', 'example.com')).toBe(false);
    expect(matchDomainPattern('*.example.com', 'notexample.com')).toBe(false);
  });

  it('blocks local/private proxy hosts unless allowLocalProxy is enabled', () => {
    expect(isLocalOrPrivateProxyHost('127.0.0.1')).toBe(true);
    expect(isLocalOrPrivateProxyHost('localhost')).toBe(true);
    expect(isLocalOrPrivateProxyHost('10.0.0.5')).toBe(true);
    expect(isLocalOrPrivateProxyHost('192.168.1.1')).toBe(true);
    expect(isLocalOrPrivateProxyHost('1.1.1.1')).toBe(false);

    const local: ProxyEntry = { ...publicProxy, id: 'local', host: '127.0.0.1', port: 7890 };
    expect(validateProxyEntry(local, false)).toContain('Allow local/LAN proxy');
    expect(validateProxyEntry(local, true)).toBeNull();
  });

  it('rejects socks5 and smuggling hosts', () => {
    const socks = { ...publicProxy, protocol: 'socks5' as unknown as 'http' };
    expect(validateProxyEntry(socks, false)).toContain('Only HTTP and HTTPS proxies are supported');

    const badHost = { ...publicProxy, host: 'user:pass@1.1.1.1' };
    expect(validateProxyEntry(badHost, true)).toContain('invalid host');
  });

  it('strips hasPassword when persisting non-secret config', () => {
    const cfg: ProxyConfig = {
      enabled: true,
      allowLocalProxy: false,
      defaultMode: 'proxy',
      defaultProxyId: 'p1',
      proxies: [publicProxy],
      rules: [{ id: 'r1', pattern: 'direct.example.com', target: 'direct', enabled: true }],
    };
    const stripped = stripProxySecretsForPersistence(cfg);
    expect(stripped.proxies[0].hasPassword).toBe(false);
    expect(stripped.proxies[0].username).toBe('alice');
  });

  it('previews ordered rule matching with direct override', () => {
    const cfg: ProxyConfig = {
      enabled: true,
      allowLocalProxy: false,
      defaultMode: 'proxy',
      defaultProxyId: 'p1',
      proxies: [publicProxy],
      rules: [
        { id: 'r1', pattern: 'direct.example.com', target: 'direct', enabled: true },
        { id: 'r2', pattern: '*.example.com', target: 'p1', enabled: true },
      ],
    };
    expect(previewProxyMatch(cfg, 'https://direct.example.com/a')).toContain('Direct');
    expect(previewProxyMatch(cfg, 'https://cdn.example.com/a')).toContain('Public HTTP');
    expect(previewProxyMatch(cfg, 'https://other.org/a')).toContain('(default)');
    expect(previewProxyMatch(DEFAULT_PROXY_CONFIG, 'https://other.org/a')).toContain('disabled');
  });

  it('normalizes invalid raw config back to default', () => {
    expect(normalizeProxyConfig(null)).toEqual(DEFAULT_PROXY_CONFIG);
    const bad = {
      enabled: true,
      allowLocalProxy: false,
      defaultMode: 'direct',
      proxies: [],
      rules: [{ id: 'r1', pattern: '*.example.com', target: 'missing', enabled: true }],
    };
    expect(validateProxyConfig(bad as ProxyConfig)).toContain('unknown proxy');
    expect(normalizeProxyConfig(bad)).toEqual(DEFAULT_PROXY_CONFIG);
  });

  it('rejects defaultMode "proxy" with empty defaultProxyId when enabled', () => {
    const missingDefault: ProxyConfig = {
      enabled: true,
      allowLocalProxy: false,
      defaultMode: 'proxy',
      defaultProxyId: '   ',
      proxies: [publicProxy],
      rules: [],
    };
    expect(validateProxyConfig(missingDefault)).toContain('Select a default proxy');

    const disabledMissingDefault: ProxyConfig = {
      ...missingDefault,
      enabled: false,
      defaultProxyId: undefined,
    };
    expect(validateProxyConfig(disabledMissingDefault)).toBeNull();
  });
});
