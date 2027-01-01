// src/lib/aria2Client.ts
import { hasTauriIpc, isTauri } from './platform';

export interface Aria2Download {
  gid: string;
  status: "active" | "waiting" | "paused" | "error" | "complete" | "removed" | "muxing";
  totalLength: string;
  completedLength: string;
  downloadSpeed: string;
  dir: string;
  files: { 
    path: string; 
    length: string; 
    completedLength: string;
    uris: { status: string; uri: string }[];
  }[];
  errorMessage?: string;
  addedAt?: number;
  bitfield?: string;
  numPieces?: string;
  connections?: string;
  pieceLength?: string;
  muxProgress?: number;
  fileMissing?: boolean;
  fileCorrupt?: boolean;
}

export interface Aria2ServerInfo {
  uri: string;
  currentUri: string;
  downloadSpeed: string;
}

export interface Aria2FileServers {
  index: string;
  servers: Aria2ServerInfo[];
}

export function deriveResumeCapability(
  dl: Aria2Download,
  acceptRanges?: boolean | null
): 'yes' | 'no' | 'unknown' {
  const totalLength = Number(dl.totalLength) || 0;
  const numPieces = Number(dl.numPieces) || 0;
  if (acceptRanges === false || totalLength === 0) {
    return 'no';
  }
  if (totalLength > 0 && (acceptRanges === true || numPieces > 1)) {
    return 'yes';
  }
  return 'unknown';
}

export interface Aria2Config {
  port: number;
  secret: string;
}

export class Aria2Client {
  // Default fallback port for test / non-Tauri environments before dynamic discovery
  public port = 6800;
  public rpcUrl = "http://127.0.0.1:6800/jsonrpc";
  private idCount = 0;
  private secretToken: string | null = null;
  private configPromise: Promise<{ port: number; secret: string | null }> | null = null;
  private isConfigInitialized = false;
  private tauriFetchFn: typeof fetch | null = null;
  private useMulticall = true;

  constructor() {
    if (isTauri()) {
      this.getConfig().catch(() => {});
    }
  }

  setUseMulticall(enabled: boolean): void {
    this.useMulticall = enabled;
  }

  getPort(): number {
    return this.port;
  }

  getRpcUrl(): string {
    return this.rpcUrl;
  }

  resetConfig() {
    this.port = 6800;
    this.rpcUrl = "http://127.0.0.1:6800/jsonrpc";
    this.secretToken = null;
    this.isConfigInitialized = false;
    this.configPromise = null;
    this.tauriFetchFn = null;
  }

  async getConfig(): Promise<{ port: number; secret: string | null }> {
    if (this.isConfigInitialized) {
      return { port: this.port, secret: this.secretToken };
    }
    if (!this.configPromise) {
      this.configPromise = (async () => {
        if (isTauri()) {
          let invoke: typeof import('@tauri-apps/api/core').invoke;
          try {
            const core = await import('@tauri-apps/api/core');
            invoke = core.invoke;
          } catch (e) {
            console.warn('Failed to access Tauri core api:', e);
            return { port: this.port, secret: this.secretToken };
          }

          try {
            const config = await invoke<{ port: number; secret: string }>('get_aria2_config');
            if (config && typeof config === 'object' && typeof config.port === 'number' && config.port > 0) {
              this.port = config.port;
              this.rpcUrl = `http://127.0.0.1:${this.port}/jsonrpc`;
              this.secretToken = config.secret && config.secret.trim() ? config.secret.trim() : null;
              this.isConfigInitialized = true;
              return { port: this.port, secret: this.secretToken };
            }
          } catch (configErr: unknown) {
            const errMsg = configErr instanceof Error ? configErr.message : String(configErr);
            // Only fall back to get_aria2_secret if get_aria2_config command is not found (legacy backend)
            if (errMsg.toLowerCase().includes('not found')) {
              console.warn('Failed to retrieve aria2 config via get_aria2_config, falling back:', configErr);
              try {
                const secret = await invoke<string>('get_aria2_secret');
                if (typeof secret === 'string') {
                  this.secretToken = secret.trim() ? secret.trim() : null;
                  this.isConfigInitialized = true;
                  return { port: this.port, secret: this.secretToken };
                }
              } catch (e) {
                console.warn('Failed to retrieve aria2 secret from Tauri:', e);
              }
            } else {
              console.error('Failed to retrieve aria2 dynamic config:', configErr);
              throw configErr;
            }
          }
        }
        return { port: this.port, secret: this.secretToken };
      })();
    }
    try {
      const result = await this.configPromise;
      if (!this.isConfigInitialized) {
        this.configPromise = null;
      }
      return result;
    } catch (err) {
      this.configPromise = null;
      throw err;
    }
  }

  async getSecret(): Promise<string | null> {
    if (this.secretToken !== null) {
      return this.secretToken;
    }
    const config = await this.getConfig();
    return config.secret;
  }

  setSecret(token: string | null) {
    this.secretToken = token && token.trim() ? token.trim() : null;
    this.isConfigInitialized = true;
    this.configPromise = null;
  }

  setConfig(config: { port?: number; secret?: string | null }) {
    if (typeof config.port === 'number' && config.port > 0) {
      this.port = config.port;
      this.rpcUrl = `http://127.0.0.1:${this.port}/jsonrpc`;
    }
    if (config.secret !== undefined) {
      this.secretToken = config.secret && config.secret.trim() ? config.secret.trim() : null;
    }
    this.isConfigInitialized = true;
    this.configPromise = null;
  }

  private async postRpc(payload: unknown, timeoutMs = 8000): Promise<unknown> {
    let fetchFn: typeof fetch = fetch;
    if (isTauri()) {
      if (this.tauriFetchFn) {
        fetchFn = this.tauriFetchFn;
      } else {
        try {
          const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
          if (typeof tauriFetch === 'function' && (hasTauriIpc() || process.env.NODE_ENV !== 'test')) {
            this.tauriFetchFn = tauriFetch;
            fetchFn = tauriFetch;
          }
        } catch (err) {
          console.warn('Failed to load @tauri-apps/plugin-http, falling back to global fetch:', err);
        }
      }
    }

    const isTauriFetch = fetchFn !== fetch;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;

    const baseOptions: RequestInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    };

    const tauriRequestOptions: RequestInit & { connectTimeout?: number } = {
      ...baseOptions,
      connectTimeout: timeoutMs,
      ...(controller ? { signal: controller.signal } : {}),
    };

    const fetchRequestOptions: RequestInit = {
      ...baseOptions,
      ...(controller ? { signal: controller.signal } : {}),
    };

    const executeRpc = async (): Promise<unknown> => {
      let response: Response;
      if (isTauriFetch) {
        try {
          response = await fetchFn(this.rpcUrl, tauriRequestOptions);
        } catch (err: unknown) {
          const errName = (err as { name?: string } | null)?.name;
          if (
            timedOut ||
            controller?.signal.aborted ||
            (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
            errName === 'TimeoutError' ||
            errName === 'AbortError'
          ) {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (/connection refused|error sending request|econnrefused|failed to connect|network error/i.test(msg)) {
            throw new Error('Download engine is unavailable or restarting.');
          }
          throw err;
        }
      } else {
        response = await fetch(this.rpcUrl, fetchRequestOptions);
      }

      if (!response.ok) {
        let rpcMessage: string | undefined;
        try {
          const errorBody = (await response.json()) as { error?: { message?: unknown } } | null;
          if (errorBody && typeof errorBody === 'object' && typeof errorBody.error?.message === 'string') {
            const trimmed = errorBody.error.message.trim();
            if (trimmed) {
              rpcMessage = trimmed;
            }
          }
        } catch {
          // Non-JSON HTTP error response; fall back to statusText
        }
        throw new Error(
          rpcMessage ? `Download engine error: ${rpcMessage}` : `Download engine error: ${response.statusText}`
        );
      }

      const data = (await response.json()) as { error?: { message?: string }; result?: unknown } | null;
      if (!data || typeof data !== 'object') {
        throw new Error('Aria2 RPC returned invalid JSON response');
      }
      if (data.error) {
        throw new Error(data.error.message || 'Aria2 RPC returned an unknown error');
      }

      return data.result;
    };

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new Error(`Aria2 RPC request timed out after ${timeoutMs}ms`);
        timeoutErr.name = 'TimeoutError';
        if (controller) {
          controller.abort(timeoutErr);
        }
        reject(timeoutErr);
      }, timeoutMs);
    });

    const rpcPromise = executeRpc();
    rpcPromise.catch(() => {});

    try {
      return await Promise.race([rpcPromise, timeoutPromise]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  private async call<T>(method: string, params: unknown[] = [], timeoutMs = 8000): Promise<T> {
    const config = await this.getConfig();
    const secret = config.secret;
    const finalParams = secret ? [`token:${secret}`, ...params] : params;
    const id = `pdm-${++this.idCount}`;

    const result = await this.postRpc(
      {
        jsonrpc: "2.0",
        id,
        method: `aria2.${method}`,
        params: finalParams,
      },
      timeoutMs
    );

    return result as T;
  }

  async multicall(
    calls: Array<{ methodName: string; params?: unknown[] }>,
    timeoutMs = 8000
  ): Promise<unknown[]> {
    const config = await this.getConfig();
    const secret = config.secret;
    const id = `pdm-${++this.idCount}`;

    const rawResults = await this.postRpc(
      {
        jsonrpc: "2.0",
        id,
        method: "system.multicall",
        params: [
          calls.map((c) => ({
            methodName: `aria2.${c.methodName}`,
            params: secret ? [`token:${secret}`, ...(c.params ?? [])] : (c.params ?? []),
          })),
        ],
      },
      timeoutMs
    );

    if (!Array.isArray(rawResults) || rawResults.length !== calls.length) {
      throw new Error("Aria2 multicall returned malformed response");
    }

    return rawResults.map((item) => {
      if (Array.isArray(item) && item.length === 1) {
        return item[0];
      }
      if (item && typeof item === "object" && ("faultCode" in item || "faultString" in item)) {
        const fault = item as { faultCode?: unknown; faultString?: unknown };
        throw new Error(
          `Aria2 multicall fault (${String(fault.faultCode ?? "unknown")}): ${String(fault.faultString ?? "Unknown error")}`
        );
      }
      throw new Error("Aria2 multicall returned unexpected item shape");
    });
  }

  async fetchStatusSnapshot(
    keys: string[],
    waitingNum = 100,
    stoppedNum = 100
  ): Promise<{
    active: Aria2Download[];
    waiting: Aria2Download[];
    stopped: Aria2Download[];
    stats: { downloadSpeed: string; numActive: string; numStopped: string; numWaiting: string };
  }> {
    if (!this.useMulticall) {
      const [active, waiting, stopped, stats] = await Promise.all([
        this.tellActive(keys),
        this.tellWaiting(0, waitingNum, keys),
        this.tellStopped(0, stoppedNum, keys),
        this.getGlobalStat(),
      ]);
      return { active, waiting, stopped, stats };
    }

    try {
      const [active, waiting, stopped, stats] = await this.multicall([
        { methodName: "tellActive", params: [keys] },
        { methodName: "tellWaiting", params: [0, waitingNum, keys] },
        { methodName: "tellStopped", params: [0, stoppedNum, keys] },
        { methodName: "getGlobalStat" },
      ]);
      return {
        active: active as Aria2Download[],
        waiting: waiting as Aria2Download[],
        stopped: stopped as Aria2Download[],
        stats: stats as { downloadSpeed: string; numActive: string; numStopped: string; numWaiting: string },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      if (msg.includes("not found") || msg.includes("multicall fault") || msg.includes("method")) {
        const [active, waiting, stopped, stats] = await Promise.all([
          this.tellActive(keys),
          this.tellWaiting(0, waitingNum, keys),
          this.tellStopped(0, stoppedNum, keys),
          this.getGlobalStat(),
        ]);
        return { active, waiting, stopped, stats };
      }
      throw err;
    }
  }

  async addUri(uris: string[], options?: Record<string, string | string[]>): Promise<string> {
    return this.call<string>("addUri", [uris, options || {}]);
  }

  async addDownloadGuarded(params: {
    url: string;
    headers?: string[];
    dir?: string;
    out?: string;
    checksum?: string;
    extraOptions?: Record<string, string>;
  }): Promise<string> {
    if (isTauri()) {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke<string>('add_download_guarded', {
        url: params.url,
        headers: params.headers ?? [],
        dir: params.dir ?? null,
        out: params.out ?? null,
        checksum: params.checksum ?? null,
        extraOptions: params.extraOptions ?? null,
      });
    }
    const opts: Record<string, string | string[]> = {
      'check-certificate': 'true',
      ...(params.extraOptions ?? {}),
    };
    if (params.headers && params.headers.length > 0) opts['header'] = params.headers;
    if (params.dir) opts['dir'] = params.dir;
    if (params.out) opts['out'] = params.out;
    if (params.checksum) opts['checksum'] = params.checksum;
    return this.addUri([params.url], opts);
  }

  async changeUri(gid: string, fileIndex: number, delUris: string[], addUris: string[]): Promise<number[]> {
    return this.call<number[]>("changeUri", [gid, fileIndex, delUris, addUris]);
  }

  async pause(gid: string): Promise<string> {
    return this.call<string>("pause", [gid]);
  }

  async unpause(gid: string): Promise<string> {
    return this.call<string>("unpause", [gid]);
  }

  async pauseAll(): Promise<string> {
    return this.call<string>("pauseAll");
  }

  async unpauseAll(): Promise<string> {
    return this.call<string>("unpauseAll");
  }

  async remove(gid: string): Promise<string> {
    return this.call<string>("remove", [gid]);
  }

  async removeDownloadResult(gid: string): Promise<string> {
    return this.call<string>("removeDownloadResult", [gid]);
  }

  async purgeDownloadResult(): Promise<string> {
    return this.call<string>("purgeDownloadResult");
  }

  async tellStatus(gid: string, keys?: string[]): Promise<Aria2Download> {
    return this.call<Aria2Download>("tellStatus", keys ? [gid, keys] : [gid]);
  }

  async getServers(gid: string): Promise<Aria2FileServers[]> {
    return this.call<Aria2FileServers[]>("getServers", [gid]);
  }

  async changeOption(gid: string, options: Record<string, string | string[]>): Promise<string> {
    return this.call<string>("changeOption", [gid, options]);
  }

  async changePosition(
    gid: string,
    pos: number,
    how: 'POS_SET' | 'POS_CUR' | 'POS_END'
  ): Promise<number> {
    return this.call<number>("changePosition", [gid, pos, how]);
  }

  async tellActive(keys?: string[]): Promise<Aria2Download[]> {
    return this.call<Aria2Download[]>("tellActive", keys ? [keys] : []);
  }

  async tellWaiting(offset: number, num: number, keys?: string[]): Promise<Aria2Download[]> {
    return this.call<Aria2Download[]>("tellWaiting", keys ? [offset, num, keys] : [offset, num]);
  }

  async tellStopped(offset: number, num: number, keys?: string[]): Promise<Aria2Download[]> {
    return this.call<Aria2Download[]>("tellStopped", keys ? [offset, num, keys] : [offset, num]);
  }

  async getGlobalStat(): Promise<{ downloadSpeed: string; numActive: string; numStopped: string; numWaiting: string }> {
    return this.call("getGlobalStat");
  }

  async changeGlobalOption(options: Record<string, string>): Promise<string> {
    return this.call("changeGlobalOption", [options]);
  }

  async getOption(gid: string): Promise<Record<string, string>> {
    return this.call("getOption", [gid]);
  }

  async getGlobalOption(): Promise<Record<string, string>> {
    return this.call("getGlobalOption");
  }
}

export const aria2Client = new Aria2Client();
