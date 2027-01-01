import { describe, it, expect } from 'vitest';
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
    pdm_muted_hosts: [],
    ...(options.localStore ?? {}),
  };
  let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean) | null = null;
  let determiningListener: ((item: Record<string, unknown>, suggest: () => void) => boolean) | null = null;
  let onCreatedListener: ((item: Record<string, unknown>) => Promise<void>) | null = null;
  const cancelledIds: number[] = [];
  const erasedIds: number[] = [];
  const cookieQueries: Array<Record<string, unknown>> = [];
  const nativeCalls: Array<Record<string, unknown>> = [];

  const sendNativeMessage =
    options.sendNativeMessage ??
    ((_host: string, payload: unknown, cb: (res: unknown) => void) => {
      const msg = payload as Record<string, unknown>;
      nativeCalls.push(msg);
      if (msg.type === 'health') {
        cb({ ok: true, protocol: 2, running: true });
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
    },
    contextMenus: {
      create: () => {},
      removeAll: (cb?: () => void) => cb?.(),
      onClicked: { addListener: () => {} },
    },
    downloads,
    notifications: { create: () => {} },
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
    cancelledIds,
    erasedIds,
    cookieQueries,
    nativeCalls,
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
      localStore: { pdm_muted_hosts: ['muted.example'] },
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
    expect(await collect('https://a.example/file', { incognito: true })).toBe('');
  });
});

describe('Phase S1: Anti-poisoning hash cache & privileged message guards', () => {
  it('rejects cross-origin HASH_FOUND and sender-less HASH_FOUND', () => {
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
    expect(sanitize('nul.txt')).toBe('_nul.txt');
    expect(sanitize('com1.exe')).toBe('_com1.exe');
    expect(sanitize('..')).toBe('');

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
        href: 'https://dl.example/script.ps1',
        style: {},
        getAttribute: (a: string) => (a === 'href' ? 'https://dl.example/script.ps1' : null),
        hasAttribute: () => false,
      },
    ];
    const sandbox: Record<string, unknown> = {
      URL, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, console, chrome: { runtime: {} },
      window: { location: { href: 'https://dl.example/', hostname: 'dl.example' }, innerWidth: 1280, innerHeight: 720 },
      document: {
        contentType: 'text/html',
        querySelectorAll: (sel: string) => (sel === 'a[href]' ? anchors : []),
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(grabberCode, sandbox, { filename: 'content-grabber.js' });

    const items = (sandbox.__pdmContent as Record<string, (...args: unknown[]) => unknown>).scanPageLinks() as Array<Record<string, unknown>>;
    expect(items.map((i) => i.url)).toEqual([
      'https://dl.example/invoice.pdf.exe',
      'https://dl.example/script.ps1',
    ]);
    expect(items[0].risky).toBe(true);
    expect(items[0].riskReasons).toEqual(['executable', 'double-extension']);
    expect(items[1].risky).toBe(true);
    expect(items[1].riskReasons).toEqual(['script']);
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

  it('content-overlay guards click handlers with isTrusted and hides on host style tamper mutation', () => {
    const overlaySrc = fs.readFileSync(path.join(EXTENSION_DIR, 'content-overlay.js'), 'utf8');
    const contentSrc = fs.readFileSync(path.join(EXTENSION_DIR, 'content.js'), 'utf8');
    expect(overlaySrc).toContain('attachTamperObserver');
    expect(overlaySrc).toContain('!e.isTrusted');
    expect(contentSrc).toContain('!event.isTrusted');
  });
});
