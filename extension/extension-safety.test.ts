import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const EXTENSION_DIR = import.meta.dirname;

function loadBackgroundEnv(options: {
  mode?: 'chromium' | 'firefox';
  localStore?: Record<string, unknown>;
  cookiesGetAll?: (query: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
  sendNativeMessage?: (host: string, payload: unknown, cb: (res: unknown) => void) => void;
} = {}) {
  const mode = options.mode ?? 'chromium';
  const localStore: Record<string, unknown> = {
    pdm_enabled: true,
    mutedHosts: [],
    ...(options.localStore ?? {}),
  };
  let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean) | null = null;
  let determiningListener: ((item: Record<string, unknown>, suggest: () => void) => boolean) | null = null;
  let onCreatedListener: ((item: Record<string, unknown>) => Promise<void>) | null = null;
  let contextMenuListener: ((info: Record<string, unknown>, tab?: Record<string, unknown>) => Promise<void>) | null = null;
  const cancelledIds: number[] = [];
  const erasedIds: number[] = [];
  const cookieQueries: Array<Record<string, unknown>> = [];
  const nativeCalls: Array<Record<string, unknown>> = [];
  const notifications: Array<Record<string, unknown>> = [];
  const tabsById = new Map<number, Record<string, unknown>>();

  const sendNativeMessage =
    options.sendNativeMessage ??
    ((_host: string, payload: unknown, cb: (res: unknown) => void) => {
      const msg = payload as Record<string, unknown>;
      nativeCalls.push(msg);
      if (msg.type === 'health') {
        cb({ ok: true, app: 'purrfect-download-manager', protocol: 2, running: true });
      } else {
        cb({ ok: true });
      }
    });

  const downloads: Record<string, unknown> = {
    cancel: (id: number, cb?: () => void) => {
      cancelledIds.push(id);
      if (cb) cb();
      return Promise.resolve();
    },
    erase: (query: { id: number }) => {
      erasedIds.push(query.id);
      return Promise.resolve();
    },
  };
  if (mode === 'chromium') {
    downloads.onDeterminingFilename = {
      addListener: (fn: typeof determiningListener) => {
        determiningListener = fn;
      },
    };
  } else {
    downloads.onCreated = {
      addListener: (fn: typeof onCreatedListener) => {
        onCreatedListener = fn;
      },
    };
  }

  const chromeMock = {
    runtime: {
      id: 'pdm-test-ext',
      onMessage: { addListener: (fn: typeof messageListener) => { messageListener = fn; } },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      sendNativeMessage,
    },
    storage: {
      local: {
        get: async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) out[k] = localStore[k];
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(localStore, items);
        },
      },
      onChanged: { addListener: () => {} },
    },
    cookies: {
      getAll: async (query: Record<string, unknown>) => {
        cookieQueries.push(query);
        if (options.cookiesGetAll) return options.cookiesGetAll(query);
        return [];
      },
    },
    tabs: {
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      query: async () => [],
      get: (id: number, cb?: (tab: Record<string, unknown> | undefined) => void) => {
        const tab = tabsById.get(id);
        if (cb) {
          cb(tab);
          return undefined;
        }
        return Promise.resolve(tab);
      },
    },
    contextMenus: {
      create: () => {},
      removeAll: (cb?: () => void) => cb?.(),
      onClicked: {
        addListener: (fn: typeof contextMenuListener) => {
          contextMenuListener = fn;
        },
      },
    },
    downloads,
    notifications: { create: (opts: Record<string, unknown>) => notifications.push(opts) },
    webRequest: { onHeadersReceived: { addListener: () => {} } },
    scripting: { executeScript: async () => {} },
  };

  const sandbox: Record<string, unknown> = {
    URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
    decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
    chrome: chromeMock, navigator: { userAgent: 'Mozilla/5.0 PDMTest' },
  };
  sandbox.globalThis = sandbox;

  for (const file of ['bg-hash-cache.js', 'bg-transport.js', 'bg-media-sniffer.js', 'background.js']) {
    const code = fs.readFileSync(path.join(EXTENSION_DIR, file), 'utf8');
    vm.runInNewContext(code, sandbox, { filename: file });
  }

  return {
    bg: sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>,
    getMessageListener: () => messageListener!,
    getDeterminingListener: () => determiningListener!,
    getOnCreatedListener: () => onCreatedListener!,
    getContextMenuListener: () => contextMenuListener!,
    tabsById,
    cancelledIds,
    erasedIds,
    cookieQueries,
    nativeCalls,
    notifications,
  };
}

function loadBgHashCache(chromeMock?: Record<string, unknown>) {
  const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-hash-cache.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
    setTimeout: () => 0, clearTimeout: () => {}, console,
    ...(chromeMock ? { chrome: chromeMock } : {}),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'bg-hash-cache.js' });
  return sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;
}

describe('Phase S1: Safe Browsing danger & interception guards', () => {
  const DANGER_VALUES = ['url', 'host', 'content', 'unwanted', 'uncommon', 'file'];

  it('never intercepts, cancels, or erases flagged downloads in Chromium onDeterminingFilename', async () => {
    for (const danger of DANGER_VALUES) {
      const env = loadBackgroundEnv({ mode: 'chromium' });
      let suggestCalled = false;
      const listener = env.getDeterminingListener();
      listener(
        {
          id: 101,
          state: 'in_progress',
          danger,
          url: 'https://evil.example/payload.exe',
          finalUrl: 'https://evil.example/payload.exe',
          filename: 'payload.exe',
        },
        () => {
          suggestCalled = true;
        }
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(suggestCalled).toBe(true);
      expect(env.cancelledIds).toEqual([]);
      expect(env.erasedIds).toEqual([]);
      expect(env.nativeCalls.filter((c) => c.type === 'download')).toHaveLength(0);
    }
  });

  it('never intercepts, cancels, or erases flagged downloads in Firefox onCreated', async () => {
    for (const danger of DANGER_VALUES) {
      const env = loadBackgroundEnv({ mode: 'firefox' });
      await env.getOnCreatedListener()({
        id: 202,
        state: 'in_progress',
        danger,
        url: 'https://evil.example/malware.zip',
        finalUrl: 'https://evil.example/malware.zip',
        filename: 'malware.zip',
      });
      expect(env.cancelledIds).toEqual([]);
      expect(env.erasedIds).toEqual([]);
      expect(env.nativeCalls.filter((c) => c.type === 'download')).toHaveLength(0);
    }
  });

  it('skips incognito downloads and mutedHosts', async () => {
    const env = loadBackgroundEnv({
      mode: 'chromium',
      localStore: { mutedHosts: ['muted.example'] },
    });
    let suggestCount = 0;
    const listener = env.getDeterminingListener();

    listener(
      { id: 1, state: 'in_progress', danger: 'safe', incognito: true, url: 'https://ok.example/a.zip' },
      () => { suggestCount += 1; }
    );
    listener(
      { id: 2, state: 'in_progress', danger: 'safe', url: 'https://muted.example/b.zip' },
      () => { suggestCount += 1; }
    );
    listener(
      {
        id: 3,
        state: 'in_progress',
        danger: 'safe',
        url: 'https://ok.example/redirect',
        finalUrl: 'https://muted.example/final.zip',
      },
      () => { suggestCount += 1; }
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(suggestCount).toBe(3);
    expect(env.cancelledIds).toEqual([]);
    expect(env.nativeCalls.filter((c) => c.type === 'download')).toHaveLength(0);
  });
});

describe('Phase S1: Cookie scoping, SameSite, downgrade & referrer stripping', () => {
  it('cross-site DOWNLOAD_BATCH strips SameSite=Strict/Lax cookies and queries by item.url', async () => {
    const env = loadBackgroundEnv({
      cookiesGetAll: async () => [
        { name: 'strict_tok', value: 's1', sameSite: 'strict' },
        { name: 'lax_tok', value: 'l1', sameSite: 'lax' },
        { name: 'none_tok', value: 'n1', sameSite: 'no_restriction' },
      ],
    });
    const send = (msg: unknown, sender: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        env.getMessageListener()(msg, sender, (res) => resolve(res as Record<string, unknown>));
      });

    const res = await send(
      {
        type: 'DOWNLOAD_BATCH',
        urls: [{ url: 'https://cdn.other.example/files/archive.zip' }],
        pageUrl: 'https://app.site.example/downloads',
      },
      {
        id: 'pdm-test-ext',
        url: 'https://app.site.example/downloads',
        tab: { id: 1, url: 'https://app.site.example/downloads', cookieStoreId: 'store-1' },
      }
    );
    expect(res.ok).toBe(true);
    expect(env.cookieQueries[0]).toEqual({
      url: 'https://cdn.other.example/files/archive.zip',
      storeId: 'store-1',
    });
    const batchCall = env.nativeCalls.find((c) => c.type === 'download_batch') as Record<string, unknown>;
    const urls = batchCall.urls as Array<Record<string, unknown>>;
    expect(urls[0].cookies).toBe('none_tok=n1');
    expect(batchCall.cookies).toBe('');
    // strict-origin-when-cross-origin strips path/query on cross-origin HTTPS->HTTPS
    expect(batchCall.referrer).toBe('https://app.site.example/');
  });

  it('never attaches cookies or referrer on https: -> http: downgrade', async () => {
    const env = loadBackgroundEnv({
      cookiesGetAll: async () => [{ name: 'session', value: 'secret', sameSite: 'no_restriction' }],
    });
    const send = (msg: unknown, sender: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        env.getMessageListener()(msg, sender, (res) => resolve(res as Record<string, unknown>));
      });

    await send(
      {
        type: 'DOWNLOAD_BATCH',
        urls: [{ url: 'http://insecure.example/file.bin' }],
        pageUrl: 'https://secure.example/page',
      },
      {
        id: 'pdm-test-ext',
        url: 'https://secure.example/page',
        tab: { id: 2, url: 'https://secure.example/page' },
      }
    );
    expect(env.cookieQueries).toHaveLength(0);
    const batchCall = env.nativeCalls.find((c) => c.type === 'download_batch') as Record<string, unknown>;
    expect((batchCall.urls as Array<Record<string, unknown>>)[0].cookies).toBeUndefined();
    expect(batchCall.referrer).toBe('');
  });

  it('skips cookies on mismatched url/finalUrl origins and never reads default store for incognito', async () => {
    const cache = loadBgHashCache({
      runtime: {},
      cookies: {
        getAll: async () => [{ name: 'sid', value: '123', sameSite: 'no_restriction' }],
      },
    });
    const collect = cache.collectCookiesForUrl as (u: string, opts?: Record<string, unknown>) => Promise<string>;
    expect(await collect('https://a.example/file', { finalUrl: 'https://b.example/file' })).toBe('');
    expect(await collect('https://a.example/file', { originalUrl: 'https://a.example/file' })).toBe('sid=123');
    expect(await collect('https://b.example/file', { originalUrl: 'https://a.example/file' })).toBe('');
    expect(await collect('http://a.example/file', { originalUrl: 'https://a.example/file' })).toBe('');
    expect(await collect('https://a.example/file', { incognito: true })).toBe('');
  });

  it('drops cookies on cross-origin and https->http url->finalUrl redirects in onDeterminingFilename', async () => {
    const env = loadBackgroundEnv({
      mode: 'chromium',
      cookiesGetAll: async () => [{ name: 'auth', value: 'secret', sameSite: 'no_restriction' }],
    });
    const listener = env.getDeterminingListener();
    listener({ id: 11, state: 'in_progress', danger: 'safe', url: 'https://start.example/go', finalUrl: 'https://other.example/file.zip', filename: 'file.zip' }, () => {});
    listener({ id: 12, state: 'in_progress', danger: 'safe', url: 'https://secure.example/go', finalUrl: 'http://secure.example/file.zip', filename: 'file.zip' }, () => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(env.cookieQueries).toHaveLength(0);
    const downloads = env.nativeCalls.filter((c) => c.type === 'download');
    expect(downloads).toHaveLength(2);
    expect(downloads.every((d) => !d.cookies)).toBe(true);
  });

  it('filters unspecified and undefined SameSite cookies on cross-site requests', async () => {
    const cache = loadBgHashCache({
      runtime: {},
      cookies: {
        getAll: async () => [
          { name: 'unspec', value: 'u1', sameSite: 'unspecified' },
          { name: 'missing', value: 'm1' },
          { name: 'lax', value: 'l1', sameSite: 'lax' },
          { name: 'strict', value: 's1', sameSite: 'strict' },
          { name: 'none', value: 'n1', sameSite: 'no_restriction' },
        ],
      },
    });
    const collect = cache.collectCookiesForUrl as (u: string, opts?: Record<string, unknown>) => Promise<string>;
    expect(await collect('https://cdn.other.example/file', { initiatorUrl: 'https://site.example/' })).toBe('none=n1');
  });

  it('preserves/re-classifies risky flags, scopes popup incognito tabId, strips mixed-origin referrer & avoids false contextMenu toast', async () => {
    const env = loadBackgroundEnv({
      mode: 'chromium',
      localStore: { mutedHosts: ['muted.example'] },
      cookiesGetAll: async () => [{ name: 'sid', value: 'secret', sameSite: 'no_restriction' }],
    });
    const send = (msg: unknown, sender: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        env.getMessageListener()(msg, sender, (res) => resolve(res as Record<string, unknown>));
      });

    // Incognito popup batch (tabId 77) skips cookies; mixed-origin batch strips referrer to origin-only even when urls[0] is same-origin
    env.tabsById.set(77, { id: 77, incognito: true, url: 'https://app.example/page' });
    await send(
      {
        type: 'DOWNLOAD_BATCH',
        tabId: 77,
        pageUrl: 'https://app.example/downloads/list',
        referrer: 'https://app.example/downloads/list?secret=1',
        urls: [
          { url: 'https://app.example/invoice.pdf.exe', filename: 'safe.pdf' },
          { url: 'https://cdn.other.example/archive.zip', filename: 'archive.zip' },
        ],
      },
      { id: 'pdm-test-ext' }
    );
    expect(env.cookieQueries).toHaveLength(0);
    const batchCall = env.nativeCalls.find((c) => c.type === 'download_batch') as Record<string, unknown>;
    expect(batchCall.referrer).toBe('https://app.example/');
    const batchUrls = batchCall.urls as Array<Record<string, unknown>>;
    expect(batchUrls[0].risky).toBe(true);
    expect(batchUrls[0].riskReasons).toEqual(expect.arrayContaining(['executable', 'double-extension']));

    // Context menu on incognito tab skips cookies and muted host emits zero failure notification
    await env.getContextMenuListener()({ menuItemId: 'pdm-download', linkUrl: 'https://muted.example/file.zip' }, { id: 77, incognito: true, url: 'https://app.example/' });
    expect(env.notifications).toHaveLength(0);
    await env.getContextMenuListener()({ menuItemId: 'pdm-download', linkUrl: 'https://ok.example/file.zip' }, { id: 77, incognito: true, url: 'https://app.example/' });
    expect(env.cookieQueries).toHaveLength(0);
  });
});

describe('Phase S1: Anti-poisoning hash cache & privileged message guards', () => {
  it('rejects cross-origin, sender-less, null-origin, subframe, and non-HTTP sender.url HASH_FOUND', () => {
    const env = loadBackgroundEnv();
    const digest = 'b'.repeat(64);
    const listener = env.getMessageListener();

    listener(
      { type: 'HASH_FOUND', url: 'https://victim.example/app.iso', checksum: { algorithm: 'sha256', digest } },
      { id: 'pdm-test-ext', url: 'https://evil.example/page', tab: { id: 1, url: 'https://evil.example/page' } },
      () => {}
    );
    listener(
      { type: 'HASH_FOUND', url: 'https://victim.example/app.iso', checksum: { algorithm: 'sha256', digest } },
      { id: 'pdm-test-ext' },
      () => {}
    );
    listener(
      { type: 'HASH_FOUND', url: 'https://victim.example/app.iso', checksum: { algorithm: 'sha256', digest } },
      { id: 'pdm-test-ext', origin: 'null', url: 'https://victim.example/page', tab: { id: 1, url: 'https://victim.example/page' } },
      () => {}
    );
    listener(
      { type: 'HASH_FOUND', url: 'https://victim.example/app.iso', checksum: { algorithm: 'sha256', digest } },
      { id: 'pdm-test-ext', frameId: 2, url: 'https://victim.example/frame', tab: { id: 1, url: 'https://victim.example/page' } },
      () => {}
    );
    listener(
      { type: 'HASH_FOUND', url: 'https://victim.example/app.iso', checksum: { algorithm: 'sha256', digest } },
      { id: 'pdm-test-ext', url: 'about:blank', tab: { id: 1, url: 'https://victim.example/page' } },
      () => {}
    );
    expect(env.bg.lookupHash('https://victim.example/app.iso')).toBeNull();
  });

  it('scopes file: cache keys by parent path and caps entries per origin', () => {
    const cache = loadBgHashCache();
    const store = cache.storeHash as (u: string, c: unknown, f?: string) => void;
    const lookup = cache.lookupHash as (d: string, f?: string, n?: string, r?: string) => Record<string, unknown> | null;
    const digestA = 'a'.repeat(64);
    const digestB = 'c'.repeat(64);

    store('https://site.example/dir-a/release.zip', { algorithm: 'sha256', digest: digestA });
    expect(lookup('https://site.example/dir-b/other', '', 'release.zip')).toBeNull();
    expect(lookup('https://site.example/dir-a/other', '', 'release.zip')?.digest).toBe(digestA);

    // Cross-origin referrer fallback must not return another origin's hash
    expect(lookup('https://other.example/file.zip', '', '', 'https://site.example/dir-a/release.zip')).toBeNull();

    // Per-origin cap prevents one origin from evicting another origin's entries
    store('https://good.example/important.iso', { algorithm: 'sha256', digest: digestB });
    for (let i = 0; i < 60; i++) {
      store(`https://flood.example/f${i}.bin`, { algorithm: 'sha256', digest: digestA });
    }
    expect(lookup('https://good.example/important.iso')?.digest).toBe(digestB);
  });

  it('rejects OPEN_PDM and GET_CONNECTION_STATUS from content scripts (sender.tab)', () => {
    const env = loadBackgroundEnv();
    const listener = env.getMessageListener();
    const responses: Array<Record<string, unknown>> = [];

    for (const type of ['OPEN_PDM', 'GET_CONNECTION_STATUS']) {
      listener(
        { type },
        { id: 'pdm-test-ext', tab: { id: 3, url: 'https://page.example' } },
        (res) => responses.push(res as Record<string, unknown>)
      );
    }
    expect(responses).toEqual([
      { ok: false, error: 'Forbidden from content script' },
      { ok: false, error: 'Forbidden from content script' },
    ]);
  });
});

describe('Phase S1: Filename sanitization (BiDi, control, reserved names, length)', () => {
  it('strips Unicode BiDi/RLO, zero-width, C0/C1 control chars, trailing dots/spaces, and prefixes reserved names', () => {
    const cache = loadBgHashCache();
    const sanitize = cache.sanitizeFilename as (raw: string) => string;

    expect(sanitize('report\u202Efdp.exe')).toBe('reportfdp.exe');
    expect(sanitize('file\u200B\u0085\u0007name.zip...   ')).toBe('filename.zip');
    expect(sanitize('CON')).toBe('_CON');
    expect(sanitize('CON .txt')).toBe('_CON .txt');
    expect(sanitize('NUL   .exe')).toBe('_NUL   .exe');
    expect(sanitize('nul.txt')).toBe('_nul.txt');
    expect(sanitize('com1.exe')).toBe('_com1.exe');
    expect(sanitize('..')).toBe('');

    const snifferCode = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const snifferSb: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
    };
    snifferSb.globalThis = snifferSb;
    vm.runInNewContext(snifferCode, snifferSb, { filename: 'bg-media-sniffer.js' });
    const derive = (snifferSb.__pdmBg as Record<string, (...args: unknown[]) => unknown>).deriveTitleFilename as (
      t: string, f: string, u: string, m: boolean
    ) => string;
    expect(derive('CON\u202E', 'videoplayback.mp4', 'https://cdn.example/videoplayback.mp4', false)).toBe('_CON.mp4');

    const longName = `${'x'.repeat(250)}.tar.gz`;
    const sanitizedLong = sanitize(longName);
    expect(sanitizedLong.length).toBeLessThanOrEqual(200);
    expect(sanitizedLong.endsWith('.gz')).toBe(true);
  });
});

describe('Phase S1: Checksum anti-SSRF, hidden trap links, risky URLs, overlay & frame isolation', () => {
  it('content-checksums uses redirect: "error", credentials: "omit", and Content-Type allowlist', async () => {
    const fetchCalls: Array<{ url: string; init: Record<string, unknown> }> = [];
    const sentMessages: Array<Record<string, unknown>> = [];
    const digest = 'd'.repeat(64);
    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'content-checksums.js'), 'utf8');
    const links = [
      {
        href: 'https://releases.example/SHA256SUMS',
        hidden: false,
        dataset: {},
        getAttribute: () => null,
        style: {},
      },
      {
        href: 'https://releases.example/HIDDEN.sha256',
        hidden: false,
        dataset: {},
        getAttribute: () => null,
        style: { display: 'none' },
      },
    ];
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      TextDecoder, TextEncoder, Uint8Array, AbortController,
      setTimeout: () => 0, clearTimeout: () => {}, console,
      fetch: async (url: string, init: Record<string, unknown>) => {
        fetchCalls.push({ url, init });
        return {
          ok: true,
          url,
          headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
          text: async () => `${digest}  app.tar.gz`,
        };
      },
      chrome: { runtime: { sendMessage: (msg: Record<string, unknown>) => sentMessages.push(msg) } },
      document: { body: {}, querySelectorAll: () => links },
      window: null as unknown,
    };
    sandbox.window = { location: { href: 'https://releases.example/index.html', origin: 'https://releases.example' } };
    (sandbox.window as Record<string, unknown>).top = sandbox.window;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'content-checksums.js' });

    const api = sandbox.__pdmContent as Record<string, (...args: unknown[]) => unknown>;
    api.scanForChecksumFiles();
    await new Promise((r) => setTimeout(r, 15));

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe('https://releases.example/SHA256SUMS');
    expect(fetchCalls[0].init.redirect).toBe('error');
    expect(fetchCalls[0].init.credentials).toBe('omit');
    // Rejected because Content-Type was text/html
    expect(sentMessages).toHaveLength(0);
  });

  it('excludes CSS-hidden trap links from scanPageLinks and tags risky/double-extension URLs', () => {
    const grabberCode = fs.readFileSync(path.join(EXTENSION_DIR, 'content-grabber.js'), 'utf8');
    const anchors = [
      {
        href: 'https://dl.example/hidden.exe',
        style: { display: 'none' },
        getAttribute: (a: string) => (a === 'href' ? 'https://dl.example/hidden.exe' : null),
        hasAttribute: () => false,
      },
      {
        href: 'https://dl.example/invoice.pdf.exe',
        style: {},
        getAttribute: (a: string) => (a === 'href' ? 'https://dl.example/invoice.pdf.exe' : null),
        hasAttribute: () => false,
      },
      {
        href: 'https://dl.example/dropper.exe',
        style: {},
        getAttribute: (a: string) => (a === 'href' ? 'https://dl.example/dropper.exe' : a === 'download' ? 'safe.pdf' : null),
        hasAttribute: (a: string) => a === 'download',
      },
      {
        href: 'https://dl.example/doc\u202E.ps1 ',
        style: {},
        getAttribute: (a: string) => (a === 'href' ? 'https://dl.example/doc\u202E.ps1 ' : null),
        hasAttribute: () => false,
      },
    ];
    const hiddenSource = {
      src: 'https://dl.example/hidden.mp4',
      getAttribute: (a: string) => (a === 'src' ? 'https://dl.example/hidden.mp4' : 'video/mp4'),
      closest: () => ({ style: { display: 'none' }, hidden: false, getAttribute: () => null }),
    };
    const sandbox: Record<string, unknown> = {
      URL, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, console, chrome: { runtime: {} },
      window: { location: { href: 'https://dl.example/', hostname: 'dl.example' }, innerWidth: 1280, innerHeight: 720 },
      document: {
        contentType: 'text/html',
        querySelectorAll: (sel: string) =>
          sel === 'a[href]' ? anchors : sel === 'source[src]' ? [hiddenSource] : [],
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(grabberCode, sandbox, { filename: 'content-grabber.js' });

    const items = (sandbox.__pdmContent as Record<string, (...args: unknown[]) => unknown>).scanPageLinks() as Array<Record<string, unknown>>;
    expect(items.map((i) => i.filename)).toEqual(['invoice.pdf.exe', 'safe.pdf', 'doc\u202E.ps1']);
    expect(items[0].risky).toBe(true);
    expect(items[0].riskReasons).toEqual(['executable', 'double-extension']);
    expect(items[1].risky).toBe(true);
    expect(items[1].riskReasons).toEqual(['executable']);
    expect(items[2].risky).toBe(true);
    expect(items[2].riskReasons).toEqual(['script']);
  });

  it('isolates media streams across unrelated frames/origins', () => {
    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;

    sniffer.processHeadersReceived({
      tabId: 50,
      frameId: 0,
      statusCode: 200,
      documentUrl: 'https://main.example/watch',
      url: 'https://cdn.main.example/top.mp4',
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '300000' }],
    });
    sniffer.processHeadersReceived({
      tabId: 50,
      frameId: 9,
      statusCode: 200,
      documentUrl: 'https://ad.embed.example/frame',
      url: 'https://cdn.ad.example/tracker.mp4',
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '300000' }],
    });

    // Cross-origin frameId=0 mismatch must also be rejected (prevents stale/reused frame leak)
    const topMismatch = sniffer.getTabStreams(50, { frameId: 0, frameOrigin: 'https://other.example' }) as Array<Record<string, unknown>>;
    expect(topMismatch).toEqual([]);

    const top = sniffer.getTabStreams(50, { frameId: 0, frameOrigin: 'https://main.example' }) as Array<Record<string, unknown>>;
    expect(top.map((s) => s.url)).toEqual(['https://cdn.main.example/top.mp4']);

    const adFrame = sniffer.getTabStreams(50, { frameId: 9, frameOrigin: 'https://ad.embed.example' }) as Array<Record<string, unknown>>;
    expect(adFrame.map((s) => s.url)).toEqual(['https://cdn.ad.example/tracker.mp4']);

    const popupAll = sniffer.getTabStreams(50) as Array<Record<string, unknown>>;
    expect(popupAll).toHaveLength(2);
  });

  it('manifest.json enforces narrowed MV3 matches, CSP, top-frame checksums, and drops activeTab/match_about_blank', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'));
    expect(manifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(manifest.permissions).not.toContain('activeTab');
    expect(manifest.content_security_policy?.extension_pages).toContain("script-src 'self'");
    expect(manifest.content_security_policy?.extension_pages).toContain("object-src 'none'");
    for (const cs of manifest.content_scripts) {
      expect(cs.matches).toEqual(['http://*/*', 'https://*/*']);
      expect(cs.match_about_blank).toBeUndefined();
      if (cs.js.includes('content-checksums.js')) {
        expect(cs.all_frames).toBe(false);
        expect(cs.js).toEqual(['content-checksums.js']);
      }
    }
  });

  it('content-overlay ignores untrusted clicks, allows trusted clicks, and hides/resets host on style tampering', async () => {
    let capturedShadow: Record<string, unknown> | null = null;
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(e: unknown) => unknown>>();
      const classes = new Set<string>();
      let cssTextVal = '';
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        children: [] as Array<Record<string, unknown>>,
        parentNode: null as unknown,
        isConnected: false,
        textContent: '',
        disabled: false,
        hidden: false,
        title: '',
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          toggle: (c: string) => (classes.has(c) ? classes.delete(c) : classes.add(c)),
          contains: (c: string) => classes.has(c),
        },
        style: {
          get cssText() { return cssTextVal; },
          set cssText(v: string) { cssTextVal = v; attrs.set('style', v); },
        },
        setAttribute: (k: string, v: string) => { attrs.set(k, v); },
        getAttribute: (k: string) => (attrs.has(k) ? attrs.get(k)! : null),
        removeAttribute: (k: string) => { attrs.delete(k); },
        appendChild: (child: Record<string, unknown>) => {
          child.parentNode = el; child.isConnected = true;
          (el.children as Array<Record<string, unknown>>).push(child);
          return child;
        },
        addEventListener: (name: string, fn: (e: unknown) => unknown) => {
          const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list);
        },
        dispatchEvent: (event: Record<string, unknown>) => {
          for (const fn of listeners.get(String(event.type)) || []) fn(event);
        },
        attachShadow: () => { capturedShadow = makeEl('shadow-root'); return capturedShadow; },
      };
      return el;
    };

    let observerCb: ((muts: Array<Record<string, unknown>>) => void) | null = null;
    class MockMutationObserver {
      constructor(cb: typeof observerCb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    }

    const sent: Array<Record<string, unknown>> = [];
    const body = makeEl('body');
    const overlayCode = fs.readFileSync(path.join(EXTENSION_DIR, 'content-overlay.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      MutationObserver: MockMutationObserver,
      setTimeout: () => 0, clearTimeout: () => {}, console,
      window: { location: { href: 'https://site.example/', pathname: '/' }, innerWidth: 1280, innerHeight: 720 },
      document: { body, documentElement: body, createElement: makeEl },
      __pdmContent: {
        clamp: (v: number, min: number, max: number) => Math.max(min, Math.min(max, v)),
        sendMessageAsync: async (msg: Record<string, unknown>) => { sent.push(msg); return { ok: true }; },
        buildMediaGrabPayload: () => null,
        buildStreamGrabPayload: () => null,
        formatByteSize: () => '1 MB',
        isPointInsideRect: () => false,
        isVideoInViewport: () => true,
        isYtDlpSiteHost: () => false,
        isYtDlpModeActive: () => false,
        isDirectMediaDocument: () => false,
        getCurrentHost: () => 'site.example',
        getCleanPageTitle: () => 'Test',
        isOpaqueOrGenericFilename: () => false,
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(overlayCode, sandbox, { filename: 'content-overlay.js' });

    const createMgr = (sandbox.__pdmContent as Record<string, (...args: unknown[]) => unknown>).createOverlayManager as (d: unknown) => Record<string, (...args: unknown[]) => unknown>;
    const mgr = createMgr({
      muteCurrentSite: async () => {},
      getTabStreams: () => [],
      getActiveMediaEl: () => null,
      onHoverBarChange: () => {},
      onDismissMedia: () => {},
    });

    mgr.showSelectionChipForRange([{ url: 'https://site.example/a.zip', filename: 'a.zip' }], { top: 20, left: 20, bottom: 40, right: 80 });
    const host = (mgr.getHosts() as unknown as { chipHost: Record<string, unknown> }).chipHost;
    expect(host).toBeTruthy();
    expect(capturedShadow).not.toBeNull();
    expect(observerCb).not.toBeNull();

    // Find chipDownloadBtn: shadow -> [style, chipWrap] -> [pill, tip] -> [downloadBtn, ...]
    const chipWrap = ((capturedShadow! as Record<string, unknown>).children as Array<Record<string, unknown>>)[1];
    const pill = (chipWrap.children as Array<Record<string, unknown>>)[0];
    const downloadBtn = (pill.children as Array<Record<string, unknown>>)[0];
    const dispatch = downloadBtn.dispatchEvent as (e: Record<string, unknown>) => void;

    dispatch({ type: 'click', isTrusted: false });
    await Promise.resolve();
    expect(sent).toHaveLength(0);

    dispatch({ type: 'click', isTrusted: true });
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('DOWNLOAD_BATCH');

    // Tamper style -> observer resets host style to canonical baseline and hides overlay
    const origStyle = (host.getAttribute as (k: string) => string)('style');
    (host.setAttribute as (k: string, v: string) => void)('style', 'opacity:0;');
    observerCb!([{ type: 'attributes', attributeName: 'style' }]);
    expect((host.getAttribute as (k: string) => string)('style')).toBe(origStyle);
    expect((chipWrap.classList as { contains: (c: string) => boolean }).contains('visible')).toBe(false);
  });

  it('caps scanPageForRawHashes via TreeWalker without touching document.body.textContent', () => {
    const sent: Array<Record<string, unknown>> = [];
    const textContentGetter = vi.fn(() => {
      throw new Error('document.body.textContent should not be read when TreeWalker is available');
    });
    const sha256 = 'a'.repeat(64);
    let visited = 0;

    const makeRunner = (nodes: string[]) => {
      visited = 0;
      const body = {};
      Object.defineProperty(body, 'textContent', { get: textContentGetter });
      const win: Record<string, unknown> = {
        location: { href: 'https://example.com/release', origin: 'https://example.com' },
      };
      win.top = win;
      const doc = {
        body,
        createTreeWalker: () => {
          let i = 0;
          return {
            nextNode: () => {
              if (i >= nodes.length) return null;
              visited += 1;
              return { nodeValue: nodes[i++] };
            },
          };
        },
      };
      const ctx: Record<string, unknown> = {
        window: win,
        document: doc,
        NodeFilter: { SHOW_TEXT: 4 },
        URL,
        Set,
        chrome: { runtime: { sendMessage: (msg: Record<string, unknown>) => sent.push(msg) } },
      };
      ctx.globalThis = ctx;
      const src = fs.readFileSync(path.join(EXTENSION_DIR, 'content-checksums.js'), 'utf8');
      vm.runInNewContext(src, ctx);
      const mod = ctx.__pdmContent as { scanPageForRawHashes: () => void };
      return mod;
    };

    // Stops early once accumulated length exceeds 100,000 chars
    const bigNodes = ['x'.repeat(60000), 'y'.repeat(50000), sha256];
    makeRunner(bigNodes).scanPageForRawHashes();
    expect(textContentGetter).not.toHaveBeenCalled();
    expect(visited).toBe(2);
    expect(sent).toHaveLength(0);

    // Still detects valid hash on normal pages
    makeRunner([`SHA-256: ${sha256}`]).scanPageForRawHashes();
    expect(textContentGetter).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].checksum).toMatchObject({ algorithm: 'sha256', digest: sha256 });
  });
});
