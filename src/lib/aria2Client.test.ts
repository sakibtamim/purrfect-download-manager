import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Aria2Client } from './aria2Client';

describe('Aria2Client', () => {
  let client: Aria2Client;

  beforeEach(() => {
    client = new Aria2Client();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('prepends token parameter when secret token is set', async () => {
    client.setSecret('test-secret-123');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: 'OK' }),
    });
    global.fetch = fetchMock;

    await client.addUri(['https://example.com/file.zip'], { out: 'file.zip' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.addUri');
    expect(body.params[0]).toBe('token:test-secret-123');
    expect(body.params[1]).toEqual(['https://example.com/file.zip']);
    expect(body.params[2]).toEqual({ out: 'file.zip' });
  });

  it('sends parameters without token when no secret is configured', async () => {
    client.setSecret(null);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: [] }),
    });
    global.fetch = fetchMock;

    await client.tellActive(['gid', 'status']);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.tellActive');
    expect(body.params[0]).toEqual(['gid', 'status']);
  });

  it('retrieves config and secret from Tauri invoke get_aria2_config when available', async () => {
    const invokeMock = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd === 'get_aria2_config') {
        return { port: 6812, secret: 'ephemeral-token-xyz' };
      }
      return null;
    });
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: invokeMock,
    }));

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: { downloadSpeed: '0' } }),
    });
    global.fetch = fetchMock;

    await client.getGlobalStat();

    expect(invokeMock).toHaveBeenCalledWith('get_aria2_config');
    expect(client.getPort()).toBe(6812);
    expect(client.getRpcUrl()).toBe('http://127.0.0.1:6812/jsonrpc');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:6812/jsonrpc');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.getGlobalStat');
    expect(body.params[0]).toBe('token:ephemeral-token-xyz');
  });

  it('falls back to get_aria2_secret and default port 6800 when get_aria2_config is unavailable', async () => {
    const invokeMock = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd === 'get_aria2_config') {
        throw new Error('Command get_aria2_config not found');
      }
      if (cmd === 'get_aria2_secret') {
        return 'legacy-token-abc';
      }
      return null;
    });
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: invokeMock,
    }));

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: { downloadSpeed: '0' } }),
    });
    global.fetch = fetchMock;

    await client.getGlobalStat();

    expect(invokeMock).toHaveBeenCalledWith('get_aria2_config');
    expect(invokeMock).toHaveBeenCalledWith('get_aria2_secret');
    expect(client.getPort()).toBe(6800);
    expect(client.getRpcUrl()).toBe('http://127.0.0.1:6800/jsonrpc');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.params[0]).toBe('token:legacy-token-abc');
  });

  it('defaults to port 6800 and rpcUrl http://127.0.0.1:6800/jsonrpc in non-Tauri environment', async () => {
    expect(client.getPort()).toBe(6800);
    expect(client.getRpcUrl()).toBe('http://127.0.0.1:6800/jsonrpc');

    const config = await client.getConfig();
    expect(config.port).toBe(6800);
    expect(config.secret).toBeNull();
  });

  it('updates port and rpcUrl dynamically via setConfig', async () => {
    client.setConfig({ port: 6815, secret: 'dynamic-secret' });
    expect(client.getPort()).toBe(6815);
    expect(client.getRpcUrl()).toBe('http://127.0.0.1:6815/jsonrpc');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: 'OK' }),
    });
    global.fetch = fetchMock;

    await client.pause('gid-test');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:6815/jsonrpc');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.params[0]).toBe('token:dynamic-secret');
  });

  it('handles changeGlobalOption with secret', async () => {
    client.setSecret('global-secret');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: 'OK' }),
    });
    global.fetch = fetchMock;

    await client.changeGlobalOption({ dir: '/downloads/custom' });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.changeGlobalOption');
    expect(body.params[0]).toBe('token:global-secret');
    expect(body.params[1]).toEqual({ dir: '/downloads/custom' });
  });

  it('throws when aria2 JSON-RPC response contains error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'pdm-1',
        jsonrpc: '2.0',
        error: { code: 1, message: 'Unauthorized' },
      }),
    });
    global.fetch = fetchMock;

    await expect(client.tellActive()).rejects.toThrow('Unauthorized');
  });

  it('throws when fetch fails with non-ok HTTP status', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      statusText: 'Bad Gateway',
    });
    global.fetch = fetchMock;

    await expect(client.tellActive()).rejects.toThrow('Download engine error: Bad Gateway');
  });

  it('extracts JSON-RPC error.message when fetch fails with non-ok HTTP status and JSON body', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({
        id: 'pdm-1',
        jsonrpc: '2.0',
        error: { code: 1, message: 'GID#abc cannot be paused now' },
      }),
    });
    global.fetch = fetchMock;

    await expect(client.pause('abc')).rejects.toThrow('Download engine error: GID#abc cannot be paused now');
  });

  it('falls back to no token when get_aria2_config returns empty string or whitespace', async () => {
    const invokeMock = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd === 'get_aria2_config') {
        return { port: 6800, secret: '' };
      }
      return '';
    });
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: invokeMock,
    }));

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: { downloadSpeed: '0' } }),
    });
    global.fetch = fetchMock;

    await client.getGlobalStat();

    expect(invokeMock).toHaveBeenCalledWith('get_aria2_config');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.params).toEqual([]);
  });

  it('handles Tauri command rejection gracefully and allows subsequent retry', async () => {
    let attempt = 1;
    const invokeMock = vi.fn().mockImplementation(async (cmd: string) => {
      if (attempt === 1) {
        throw new Error('Tauri command not found');
      }
      if (cmd === 'get_aria2_config') {
        return { port: 6814, secret: 'retry-secret-token' };
      }
      return 'retry-secret-token';
    });

    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: invokeMock,
    }));

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: { downloadSpeed: '0' } }),
    });
    global.fetch = fetchMock;

    // First attempt: invoke fails for both, calls without token on default 6800
    await client.getGlobalStat();
    let body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.params).toEqual([]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:6800/jsonrpc');

    // Second attempt: commands succeed, calls with token on port 6814
    attempt = 2;
    await client.getGlobalStat();
    body = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(body.params[0]).toBe('token:retry-secret-token');
    expect(fetchMock.mock.calls[1][0]).toBe('http://127.0.0.1:6814/jsonrpc');
  });

  it('normalizes empty or whitespace token in setSecret to null', async () => {
    client.setSecret('   ');
    expect(await client.getSecret()).toBeNull();

    client.setSecret('');
    expect(await client.getSecret()).toBeNull();

    client.setSecret('valid-token');
    expect(await client.getSecret()).toBe('valid-token');
  });

  it('throws and does not fallback to 6800 when get_aria2_config fails with port collision error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invokeMock = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd === 'get_aria2_config') {
        throw new Error('Failed to find available port for aria2: all ports in range 6800-6820 are occupied');
      }
      return null;
    });
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: invokeMock,
    }));

    (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };

    await expect(client.getConfig()).rejects.toThrow('Failed to find available port for aria2');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('resets config via resetConfig to initial defaults', () => {
    client.setConfig({ port: 6818, secret: 'test-secret' });
    expect(client.getPort()).toBe(6818);
    expect(client.getRpcUrl()).toBe('http://127.0.0.1:6818/jsonrpc');

    client.resetConfig();
    expect(client.getPort()).toBe(6800);
    expect(client.getRpcUrl()).toBe('http://127.0.0.1:6800/jsonrpc');
  });

  it('routes call via @tauri-apps/plugin-http fetch when in Tauri environment with IPC', async () => {
    const tauriFetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: '1' }),
    });

    vi.doMock('@tauri-apps/plugin-http', () => ({
      fetch: tauriFetchMock,
    }));

    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: { invoke: vi.fn() },
    };

    client.setSecret('native-secret');
    await client.pause('gid-123');

    expect(tauriFetchMock).toHaveBeenCalledTimes(1);
    expect(tauriFetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:6800/jsonrpc');
  });

  it('surfaces clean engine error and avoids window.fetch fallback when tauriFetch fails', async () => {
    const tauriFetchMock = vi.fn().mockRejectedValueOnce(new Error('error sending request: Connection refused'));
    const windowFetchMock = vi.fn();

    vi.doMock('@tauri-apps/plugin-http', () => ({
      fetch: tauriFetchMock,
    }));

    (globalThis as unknown as { fetch: unknown }).fetch = windowFetchMock;
    (globalThis as unknown as { window: unknown }).window = {
      __TAURI_INTERNALS__: { invoke: vi.fn() },
    };

    client.setSecret('native-secret');
    await expect(client.pause('gid-down')).rejects.toThrow('Download engine is unavailable or restarting.');
    tauriFetchMock.mockRejectedValueOnce(new Error('url not allowed on the configured scope'));
    await expect(client.pause('gid-scope')).rejects.toThrow('url not allowed on the configured scope');
    expect(windowFetchMock).not.toHaveBeenCalled();
  });

  it('calls aria2.changeUri with gid, fileIndex, delUris, and addUris', async () => {
    client.setSecret('test-secret');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-change-uri', jsonrpc: '2.0', result: [1, 1] }),
    });
    global.fetch = fetchMock;

    const res = await client.changeUri(
      'gid-1',
      1,
      ['http://127.0.0.1:9999/stream/old'],
      ['http://127.0.0.1:54321/stream/new']
    );

    expect(res).toEqual([1, 1]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.changeUri');
    expect(body.params).toEqual([
      'token:test-secret',
      'gid-1',
      1,
      ['http://127.0.0.1:9999/stream/old'],
      ['http://127.0.0.1:54321/stream/new'],
    ]);
  });

  it('passes connectTimeout and signal to tauriFetch, enforces timeout via Promise.race without window.fetch fallback, and clears standard fetch timeout on completion', async () => {
    vi.useFakeTimers();
    try {
      // 1. Tauri fetch: receives connectTimeout: 8000 and an AbortSignal
      const tauriFetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: [{ gid: 't-1', status: 'active' }] }),
      });
      const windowFetchMock = vi.fn();

      vi.doMock('@tauri-apps/plugin-http', () => ({
        fetch: tauriFetchMock,
      }));

      (globalThis as unknown as { fetch: unknown }).fetch = windowFetchMock;
      (globalThis as unknown as { window: unknown }).window = {
        __TAURI_INTERNALS__: { invoke: vi.fn() },
      };

      client.setSecret('native-secret');
      const tauriActive = await client.tellActive();
      expect(tauriActive.map((d) => `${d.gid}:${d.status}`)).toEqual(['t-1:active']);

      expect(tauriFetchMock).toHaveBeenCalledTimes(1);
      const tauriInit = tauriFetchMock.mock.calls[0][1] as RequestInit & { connectTimeout?: number };
      expect(tauriInit.connectTimeout).toBe(8000);
      expect(tauriInit.signal).toBeInstanceOf(AbortSignal);
      expect(tauriInit.signal?.aborted).toBe(false);
      expect(windowFetchMock).not.toHaveBeenCalled();

      // 2. Simulated slow tauriFetch rejects with TimeoutError without falling back to window.fetch
      tauriFetchMock.mockImplementationOnce(() => new Promise(() => {}));
      const slowPromise = client.multicall([{ methodName: 'tellActive' }], 2500);
      const slowExpectation = expect(slowPromise).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Aria2 RPC request timed out after 2500ms',
      });
      await vi.advanceTimersByTimeAsync(2500);
      await slowExpectation;
      expect(tauriFetchMock.mock.calls[1][1].connectTimeout).toBe(2500);
      expect(tauriFetchMock.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
      expect(tauriFetchMock.mock.calls[1][1].signal?.aborted).toBe(true);
      expect(windowFetchMock).not.toHaveBeenCalled();

      // 3. Direct TimeoutError / AbortError thrown by tauriFetch does not fall back to window.fetch
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      tauriFetchMock.mockRejectedValueOnce(timeoutErr);
      await expect(client.tellActive()).rejects.toThrow('The operation was aborted due to timeout');
      expect(windowFetchMock).not.toHaveBeenCalled();

      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      tauriFetchMock.mockRejectedValueOnce(abortErr);
      await expect(client.pause('gid-abort')).rejects.toThrow('The operation was aborted');
      expect(windowFetchMock).not.toHaveBeenCalled();

      // 4. Standard window.fetch receives an AbortSignal and clearTimeout prevents post-completion abort
      delete (globalThis as unknown as { window?: unknown }).window;
      const nonTauriClient = new Aria2Client();
      nonTauriClient.setSecret(null);

      let capturedSignal: AbortSignal | undefined;
      const stdFetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return {
          ok: true,
          json: async () => ({ id: 'pdm-std', jsonrpc: '2.0', result: [{ gid: 'std-1', status: 'active' }] }),
        };
      });
      global.fetch = stdFetchMock;

      const stdActive = await nonTauriClient.tellActive();
      expect(stdActive.map((d) => `${d.gid}:${d.status}`)).toEqual(['std-1:active']);
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);

      // Advance well past 8000ms after completion; signal must remain un-aborted because timeout was cleared
      await vi.advanceTimersByTimeAsync(15000);
      expect(capturedSignal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents post-timeout window.fetch fallback and unhandledRejection when tauriFetch or standard fetch rejects late', async () => {
    vi.useFakeTimers();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      // (a) tauriFetch rejects with a network error AFTER timeoutMs elapses
      let rejectLateTauri!: (err: Error) => void;
      const tauriFetchMock = vi.fn().mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLateTauri = reject;
          })
      );
      const windowFetchMock = vi.fn();

      vi.doMock('@tauri-apps/plugin-http', () => ({
        fetch: tauriFetchMock,
      }));

      (globalThis as unknown as { fetch: unknown }).fetch = windowFetchMock;
      (globalThis as unknown as { window: unknown }).window = {
        __TAURI_INTERNALS__: { invoke: vi.fn() },
      };

      client.setSecret('native-secret');
      const tauriCall = client.multicall([{ methodName: 'tellActive' }], 1000);
      const tauriExpect = expect(tauriCall).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Aria2 RPC request timed out after 1000ms',
      });

      await vi.advanceTimersByTimeAsync(1000);
      await tauriExpect;

      // Now reject the underlying tauriFetch late with a generic network error
      rejectLateTauri(new Error('late network error'));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();

      expect(windowFetchMock).not.toHaveBeenCalled();
      expect(unhandledRejections).toEqual([]);

      // (b) standard fetch honors signal abort and rejects after timeoutMs without unhandledRejection
      delete (globalThis as unknown as { window?: unknown }).window;
      const nonTauriClient = new Aria2Client();
      nonTauriClient.setSecret(null);

      const abortObservingFetch = vi.fn().mockImplementationOnce(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              queueMicrotask(() => {
                const abortErr = new Error('aborted by signal');
                abortErr.name = 'AbortError';
                reject(abortErr);
              });
            });
          })
      );
      global.fetch = abortObservingFetch;

      const stdCall = nonTauriClient.multicall([{ methodName: 'tellActive' }], 1000);
      const stdExpect = expect(stdCall).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Aria2 RPC request timed out after 1000ms',
      });

      await vi.advanceTimersByTimeAsync(1000);
      await stdExpect;
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();

      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      vi.useRealTimers();
    }
  });

  it('batches calls via system.multicall with token prefix and unwraps single-element result arrays', async () => {
    client.setSecret('batch-secret');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'pdm-1',
        jsonrpc: '2.0',
        result: [[[{ gid: 'g1' }]], [[]], [[]], [{ downloadSpeed: '1024', numActive: '1', numWaiting: '0', numStopped: '0' }]],
      }),
    });
    global.fetch = fetchMock;

    const results = await client.multicall([
      { methodName: 'tellActive', params: [['gid']] },
      { methodName: 'tellWaiting', params: [0, 100, ['gid']] },
      { methodName: 'tellStopped', params: [0, 100, ['gid']] },
      { methodName: 'getGlobalStat' },
    ]);

    expect(results).toEqual([
      [{ gid: 'g1' }],
      [],
      [],
      { downloadSpeed: '1024', numActive: '1', numWaiting: '0', numStopped: '0' },
    ]);

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('system.multicall');
    expect(body.params).toEqual([
      [
        { methodName: 'aria2.tellActive', params: ['token:batch-secret', ['gid']] },
        { methodName: 'aria2.tellWaiting', params: ['token:batch-secret', 0, 100, ['gid']] },
        { methodName: 'aria2.tellStopped', params: ['token:batch-secret', 0, 100, ['gid']] },
        { methodName: 'aria2.getGlobalStat', params: ['token:batch-secret'] },
      ],
    ]);
  });

  it('throws when system.multicall returns a fault object or malformed item', async () => {
    client.setSecret(null);

    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: 'pdm-1',
        jsonrpc: '2.0',
        result: [[[]], { faultCode: 1, faultString: 'Unauthorized' }],
      }),
    });
    global.fetch = fetchMock;

    await expect(
      client.multicall([{ methodName: 'tellActive' }, { methodName: 'getGlobalStat' }])
    ).rejects.toThrow('Aria2 multicall fault (1): Unauthorized');

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id: 'pdm-2',
        jsonrpc: '2.0',
        result: ['unexpected-scalar'],
      }),
    });

    await expect(client.multicall([{ methodName: 'tellActive' }])).rejects.toThrow(
      'Aria2 multicall returned unexpected item shape'
    );
  });

  it('fetchStatusSnapshot uses system.multicall by default, falls back when unsupported, and respects instance spies', async () => {
    client.setSecret(null);

    const requestMethods: string[] = [];
    const responses: Array<Record<string, unknown>> = [
      {
        id: 'pdm-1',
        jsonrpc: '2.0',
        result: [
          [[{ gid: 'active-1', status: 'active' }]],
          [[{ gid: 'wait-1', status: 'waiting' }]],
          [[{ gid: 'stop-1', status: 'complete' }]],
          [{ downloadSpeed: '512', numActive: '1', numWaiting: '1', numStopped: '1' }],
        ],
      },
    ];
    global.fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      requestMethods.push(JSON.parse(String(init?.body)).method);
      const next = responses.shift();
      return { ok: true, json: async () => next } as Response;
    };

    const snapshot = await client.fetchStatusSnapshot(['gid', 'status'], 50, 25);
    expect(requestMethods).toEqual(['system.multicall']);
    expect(snapshot).toEqual({
      active: [{ gid: 'active-1', status: 'active' }],
      waiting: [{ gid: 'wait-1', status: 'waiting' }],
      stopped: [{ gid: 'stop-1', status: 'complete' }],
      stats: { downloadSpeed: '512', numActive: '1', numWaiting: '1', numStopped: '1' },
    });

    // Fallback when system.multicall is rejected as method not found
    requestMethods.length = 0;
    responses.push(
      { id: 'pdm-2', jsonrpc: '2.0', error: { code: -32601, message: 'Method system.multicall not found' } },
      { id: 'pdm-3', jsonrpc: '2.0', result: [{ gid: 'a2' }] },
      { id: 'pdm-4', jsonrpc: '2.0', result: [] },
      { id: 'pdm-5', jsonrpc: '2.0', result: [] },
      { id: 'pdm-6', jsonrpc: '2.0', result: { downloadSpeed: '0', numActive: '1', numWaiting: '0', numStopped: '0' } }
    );

    const fallbackSnapshot = await client.fetchStatusSnapshot(['gid']);
    expect(fallbackSnapshot.active.map((d) => d.gid)).toEqual(['a2']);
    expect(requestMethods).toEqual([
      'system.multicall',
      'aria2.tellActive',
      'aria2.tellWaiting',
      'aria2.tellStopped',
      'aria2.getGlobalStat',
    ]);

    // Explicit DI toggle: delegates to Promise.all of individual methods instead of multicall
    client.setUseMulticall(false);
    const diCalls: Array<{ method: string; args: unknown[] }> = [];
    vi.spyOn(client, 'multicall').mockImplementation(async () => {
      diCalls.push({ method: 'multicall', args: [] });
      return [];
    });
    vi.spyOn(client, 'tellActive').mockImplementation(async (keys) => {
      diCalls.push({ method: 'tellActive', args: [keys] });
      return [];
    });
    vi.spyOn(client, 'tellWaiting').mockImplementation(async (offset, num, keys) => {
      diCalls.push({ method: 'tellWaiting', args: [offset, num, keys] });
      return [];
    });
    vi.spyOn(client, 'tellStopped').mockImplementation(async (offset, num, keys) => {
      diCalls.push({ method: 'tellStopped', args: [offset, num, keys] });
      return [];
    });
    vi.spyOn(client, 'getGlobalStat').mockImplementation(async () => {
      diCalls.push({ method: 'getGlobalStat', args: [] });
      return { downloadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' };
    });

    await client.fetchStatusSnapshot(['gid'], 10, 20);
    expect(diCalls).toEqual([
      { method: 'tellActive', args: [['gid']] },
      { method: 'tellWaiting', args: [0, 10, ['gid']] },
      { method: 'tellStopped', args: [0, 20, ['gid']] },
      { method: 'getGlobalStat', args: [] },
    ]);
    client.setUseMulticall(true);
  });

  it('sends array header values in changeOption', async () => {
    client.setSecret('sec-opt');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-opt', jsonrpc: '2.0', result: 'OK' }),
    });
    global.fetch = fetchMock;

    const result = await client.changeOption('gid-1', {
      header: ['Referer: https://example.com/', 'Cookie: a=1'],
    });

    expect(result).toBe('OK');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.changeOption');
    expect(body.params).toEqual([
      'token:sec-opt',
      'gid-1',
      { header: ['Referer: https://example.com/', 'Cookie: a=1'] },
    ]);
  });

  it('calls aria2.changePosition with gid, pos, and how', async () => {
    client.setSecret('sec-pos');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'pdm-pos', jsonrpc: '2.0', result: 2 }),
    });
    global.fetch = fetchMock;

    const result = await client.changePosition('gid-q', -1, 'POS_CUR');

    expect(result).toBe(2);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('aria2.changePosition');
    expect(body.params).toEqual(['token:sec-pos', 'gid-q', -1, 'POS_CUR']);
  });
});
