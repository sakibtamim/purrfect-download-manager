import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const EXTENSION_DIR = import.meta.dirname;

function loadBgHashCache(chromeMock?: Record<string, unknown>) {
  const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-hash-cache.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    URL,
    Date,
    Math,
    Number,
    Map,
    Set,
    Array,
    Object,
    String,
    Boolean,
    RegExp,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
    ...(chromeMock ? { chrome: chromeMock } : {}),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'bg-hash-cache.js' });
  return sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;
}

describe('MV3 session persistence for hash cache and iframe mute host', () => {
  it('persists and hydrates bounded sniffedHashes via chrome.storage.session and skips gracefully when absent', async () => {
    const store: Record<string, unknown> = {};
    const makeSessionChrome = () => ({
      runtime: {},
      storage: {
        session: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(store, items);
          },
        },
      },
    });

    const digest = 'a'.repeat(64);
    const worker1 = loadBgHashCache(makeSessionChrome());
    await (worker1.hydrateSniffedHashes as () => Promise<void>)();
    (worker1.storeHash as (url: string, checksum: unknown) => void)(
      'https://cdn.example/archive.tar.gz',
      { algorithm: 'sha256', digest, source: 'dom' }
    );
    await (worker1.persistSniffedHashes as () => Promise<void>)();

    const worker2 = loadBgHashCache(makeSessionChrome());
    await (worker2.hydrateSniffedHashes as () => Promise<void>)();
    const found = (worker2.lookupHash as (u: string) => Record<string, unknown> | null)(
      'https://cdn.example/archive.tar.gz'
    );
    expect(found).not.toBeNull();
    expect(found?.algorithm).toBe('sha256');
    expect(found?.digest).toBe(digest);

    const noSessionWorker = loadBgHashCache({ runtime: {} });
    await expect((noSessionWorker.hydrateSniffedHashes as () => Promise<void>)()).resolves.toBeUndefined();
    await expect((noSessionWorker.persistSniffedHashes as () => Promise<void>)()).resolves.toBeUndefined();
  });

  it('MUTE_HOST from a cross-origin iframe mutes the iframe host instead of the parent site', async () => {
    const localStore: Record<string, unknown> = { pdm_enabled: true, pdm_muted_hosts: [] };
    let messageListener:
      | ((message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean)
      | null = null;

    const chromeMock = {
      runtime: {
        id: 'pdm-test-ext',
        onMessage: {
          addListener: (
            fn: (message: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean
          ) => {
            messageListener = fn;
          },
        },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        sendNativeMessage: () => {},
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
      downloads: {
        onDeterminingFilename: { addListener: () => {} },
      },
      notifications: { create: () => {} },
      webRequest: { onHeadersReceived: { addListener: () => {} } },
      scripting: { executeScript: async () => {} },
    };

    const sandbox: Record<string, unknown> = {
      URL,
      Date,
      Math,
      Number,
      Map,
      Set,
      Array,
      Object,
      String,
      Boolean,
      RegExp,
      Promise,
      decodeURIComponent,
      setTimeout: () => 0,
      clearTimeout: () => {},
      console,
      chrome: chromeMock,
      navigator: { userAgent: 'Mozilla/5.0 PDMTest' },
    };
    sandbox.globalThis = sandbox;

    for (const file of ['bg-hash-cache.js', 'bg-transport.js', 'bg-media-sniffer.js', 'background.js']) {
      const code = fs.readFileSync(path.join(EXTENSION_DIR, file), 'utf8');
      vm.runInNewContext(code, sandbox, { filename: file });
    }

    expect(messageListener).not.toBeNull();

    const sendMute = (sender: unknown, message: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        messageListener!(message, sender, (res) => resolve(res as Record<string, unknown>));
      });

    const iframeRes = await sendMute(
      {
        id: 'pdm-test-ext',
        url: 'https://player.embed.example/v',
        tab: { id: 1, url: 'https://parent.site/page' },
      },
      { type: 'MUTE_HOST', host: 'player.embed.example', muted: true }
    );
    expect(iframeRes.ok).toBe(true);
    expect(iframeRes.host).toBe('player.embed.example');
    expect(iframeRes.mutedHosts).toEqual(['player.embed.example']);
    expect(iframeRes.mutedHosts).not.toContain('parent.site');

    const blankIframeRes = await sendMute(
      {
        id: 'pdm-test-ext',
        url: 'about:blank',
        tab: { id: 2, url: 'https://Parent.Site./page' },
      },
      { type: 'MUTE_HOST', muted: true }
    );
    expect(blankIframeRes.ok).toBe(true);
    expect(blankIframeRes.host).toBe('parent.site');
  });

  it('cold-start GET_TAB_MEDIA_STREAMS awaits hydrateTabBuckets before replying', async () => {
    let messageListener: ((msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => unknown) | null = null;
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | null = null;
    const sessionGetPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSessionGet = resolve;
    });

    const chromeMock = {
      runtime: {
        id: 'pdm-test-ext',
        onMessage: { addListener: (fn: typeof messageListener) => { messageListener = fn; } },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        session: {
          get: () => sessionGetPromise,
          set: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
      tabs: { onUpdated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, query: async () => [] },
      contextMenus: { create: () => {}, removeAll: (cb?: () => void) => cb?.(), onClicked: { addListener: () => {} } },
      downloads: { onDeterminingFilename: { addListener: () => {} } },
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

    const responsePromise = new Promise<Record<string, unknown>>((resolve) => {
      const ret = messageListener!(
        { type: 'GET_TAB_MEDIA_STREAMS', tabId: 7 },
        { id: 'pdm-test-ext' },
        (res) => resolve(res as Record<string, unknown>)
      );
      expect(ret).toBe(true);
    });

    resolveSessionGet!({
      pdm_sniffer_tab_buckets: [[7, {
        url: 'https://example.com/watch',
        streams: [['https://cdn.example/video.mp4', {
          url: 'https://cdn.example/video.mp4',
          basePath: 'https://cdn.example/video.mp4',
          pathname: '/video.mp4',
          filename: 'video.mp4',
          kind: 'video',
          label: 'MP4',
          contentType: 'video/mp4',
          size: 123456,
          isManifest: false,
          updatedAt: Date.now(),
        }]],
      }]],
    });

    const res = await responsePromise;
    expect(res.ok).toBe(true);
    expect(res.streams).toHaveLength(1);
    expect((res.streams as Array<Record<string, unknown>>)[0].filename).toBe('video.mp4');
  });

  it('clearTabStreams before hydration completes persists deletion so closed tabs do not resurrect', async () => {
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | null = null;
    const sessionGetPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSessionGet = resolve;
    });
    const sessionSets: Array<Record<string, unknown>> = [];
    const scheduledCallbacks: Array<() => void> = [];

    const chromeMock = {
      runtime: {},
      storage: {
        session: {
          get: () => sessionGetPromise,
          set: async (items: Record<string, unknown>) => { sessionSets.push(items); },
        },
      },
      tabs: { onUpdated: { addListener: () => {} }, onRemoved: { addListener: () => {} } },
      webRequest: { onHeadersReceived: { addListener: () => {} } },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent,
      setTimeout: (fn: () => void) => { scheduledCallbacks.push(fn); return scheduledCallbacks.length; },
      clearTimeout: () => {},
      console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;

    sniffer.clearTabStreams(5);
    expect(scheduledCallbacks.length).toBeGreaterThan(0);

    resolveSessionGet!({
      pdm_sniffer_tab_buckets: [[5, {
        url: 'https://example.com/closed',
        streams: [['https://cdn.example/closed.mp4', {
          url: 'https://cdn.example/closed.mp4',
          basePath: 'https://cdn.example/closed.mp4',
          pathname: '/closed.mp4',
          filename: 'closed.mp4',
          kind: 'video',
          label: 'MP4',
          contentType: 'video/mp4',
          size: 200000,
          isManifest: false,
          updatedAt: Date.now(),
        }]],
      }]],
    });

    await sniffer.hydrateTabBuckets();
    expect(sniffer.getTabStreams(5)).toEqual([]);

    for (const cb of scheduledCallbacks) cb();
    await Promise.resolve();
    await Promise.resolve();
    expect(sessionSets.length).toBeGreaterThan(0);
    expect(sessionSets[sessionSets.length - 1].pdm_sniffer_tab_buckets).toEqual([]);
  });

  it('bg-hash-cache rejects NaN expiresAt and defaults empty source to "dom"', async () => {
    const validSha256 = 'a'.repeat(64);
    const future = Date.now() + 60_000;
    const chromeMock = {
      runtime: {},
      storage: {
        session: {
          get: async () => ({
            pdm_sniffed_hashes: [
              ['url:https://example.com/nan.iso', {
                checksum: { algorithm: 'sha256', digest: validSha256, source: 'dom', timestamp: Date.now() },
                expiresAt: Number.NaN,
              }],
              ['url:https://example.com/empty-src.iso', {
                checksum: { algorithm: 'sha256', digest: validSha256, source: '   ', timestamp: -5 },
                expiresAt: future,
              }],
            ],
          }),
          set: async () => {},
        },
      },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-hash-cache.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-hash-cache.js' });
    const cache = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;

    await cache.hydrateSniffedHashes();
    expect(cache.lookupHash('https://example.com/nan.iso')).toBeNull();
    const valid = cache.lookupHash('https://example.com/empty-src.iso') as Record<string, unknown> | null;
    expect(valid).not.toBeNull();
    expect(valid?.source).toBe('dom');
    expect(typeof valid?.timestamp).toBe('number');
    expect((valid?.timestamp as number) >= 0).toBe(true);
  });

  it('replaces persisted bucket when live bucket URL differs during hydration', async () => {
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | undefined;
    const chromeMock = {
      runtime: {},
      storage: {
        session: {
          get: () => new Promise<Record<string, unknown>>((resolve) => {
            resolveSessionGet = resolve;
          }),
          set: async () => {},
        },
      },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;
    const pendingHydration = sniffer.hydrateTabBuckets();

    sniffer.processHeadersReceived({
      tabId: 7,
      frameId: 0,
      documentUrl: 'https://example.com/page-b',
      statusCode: 200,
      url: 'https://cdn.example/page-b.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '200000' },
      ],
    });

    resolveSessionGet!({
      pdm_sniffer_tab_buckets: [[7, {
        url: 'https://example.com/page-a',
        streams: [['https://cdn.example/page-a.mp4', {
          url: 'https://cdn.example/page-a.mp4',
          basePath: 'https://cdn.example/page-a.mp4',
          pathname: '/page-a.mp4',
          filename: 'page-a.mp4',
          kind: 'video',
          label: 'MP4',
          contentType: 'video/mp4',
          size: 200000,
          isManifest: false,
          updatedAt: Date.now() - 1000,
        }]],
      }]],
    });

    await pendingHydration;
    const streams = sniffer.getTabStreams(7) as Array<Record<string, unknown>>;
    expect(streams.map((s) => s.url)).toEqual(['https://cdn.example/page-b.mp4']);
  });

  it('preserves live streams on hash-only URL update while hydration is pending', async () => {
    let onUpdatedListener: ((tabId: number, changeInfo: Record<string, unknown>) => void) | undefined;
    let resolveSessionGet: ((val: Record<string, unknown>) => void) | undefined;
    const chromeMock = {
      runtime: {},
      tabs: {
        onUpdated: {
          addListener: (fn: (tabId: number, changeInfo: Record<string, unknown>) => void) => {
            onUpdatedListener = fn;
          },
        },
      },
      storage: {
        session: {
          get: () => new Promise<Record<string, unknown>>((resolve) => {
            resolveSessionGet = resolve;
          }),
          set: async () => {},
        },
      },
    };

    const code = fs.readFileSync(path.join(EXTENSION_DIR, 'bg-media-sniffer.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      URL, Date, Math, Number, Map, Set, Array, Object, String, Boolean, RegExp, Promise,
      decodeURIComponent, setTimeout: () => 0, clearTimeout: () => {}, console,
      chrome: chromeMock,
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(code, sandbox, { filename: 'bg-media-sniffer.js' });
    const sniffer = sandbox.__pdmBg as Record<string, (...args: unknown[]) => unknown>;
    sniffer.startMediaSniffer();

    sniffer.processHeadersReceived({
      tabId: 9,
      frameId: 0,
      documentUrl: 'https://example.com/watch',
      statusCode: 200,
      url: 'https://cdn.example/live.mp4',
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '200000' },
      ],
    });

    onUpdatedListener?.(9, { url: 'https://example.com/watch#t=10' });
    expect((sniffer.getTabStreams(9) as Array<Record<string, unknown>>).map((s) => s.url)).toEqual([
      'https://cdn.example/live.mp4',
    ]);

    resolveSessionGet!({ pdm_sniffer_tab_buckets: [] });
    await sniffer.hydrateTabBuckets();
    expect((sniffer.getTabStreams(9) as Array<Record<string, unknown>>).map((s) => s.url)).toEqual([
      'https://cdn.example/live.mp4',
    ]);
  });
});
