import { vi } from 'vitest';
import { create, StoreApi } from 'zustand';
import {
  createDownloadSlice,
  DownloadDataSlice,
  getMetaStore,
  CachedMeta,
} from './downloadSlice';
import { DownloadState, PendingMux } from '../types';
import type { PostQueueSnapshot } from './uiSlice';
import { aria2Client, Aria2Download } from '@/lib/aria2Client';
import { invoke } from '@tauri-apps/api/core';

export const EMPTY_GLOBAL_STAT = {
  downloadSpeed: '0',
  numActive: '0',
  numWaiting: '0',
  numStopped: '0',
};

export type DownloadTestStoreState = DownloadDataSlice &
  PostQueueSnapshot & { pendingMuxes: PendingMux[] };

export function createDownloadTestStore(overrides?: Partial<DownloadTestStoreState>) {
  return create<DownloadTestStoreState>()((set, get, api) => ({
    ...createDownloadSlice(
      set as unknown as StoreApi<DownloadState>['setState'],
      get as unknown as () => DownloadState,
      api as unknown as StoreApi<DownloadState>
    ),
    pendingMuxes: [],
    postQueueAction: 'none',
    postQueueArmed: false,
    postQueueSawError: false,
    pendingPostQueueAction: null,
    ...overrides,
  }));
}

export function stubDefaultAria2() {
  aria2Client.setUseMulticall(false);
  vi.spyOn(aria2Client, 'remove').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'removeDownloadResult').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'purgeDownloadResult').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'pause').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'unpause').mockResolvedValue('OK');
  vi.spyOn(aria2Client, 'changeUri').mockResolvedValue([1, 1]);
  vi.spyOn(aria2Client, 'tellActive').mockResolvedValue([]);
  vi.spyOn(aria2Client, 'tellWaiting').mockResolvedValue([]);
  vi.spyOn(aria2Client, 'tellStopped').mockResolvedValue([]);
  vi.spyOn(aria2Client, 'getGlobalStat').mockResolvedValue({ ...EMPTY_GLOBAL_STAT });
  vi.spyOn(aria2Client, 'getGlobalOption').mockResolvedValue({});
  globalThis.fetch = vi
    .fn()
    .mockRejectedValue(new Error('Unexpected real network call in downloadSlice tests'));
}

export interface Aria2CommandLog {
  ops: Array<{ op: 'pause' | 'unpause' | 'remove' | 'removeDownloadResult' | 'changeUri'; gid: string }>;
  opsFor: (op: Aria2CommandLog['ops'][number]['op']) => string[];
  clear: () => void;
}

export function installAria2CommandLog(): Aria2CommandLog {
  const ops: Aria2CommandLog['ops'] = [];
  vi.spyOn(aria2Client, 'pause').mockImplementation(async (gid) => {
    ops.push({ op: 'pause', gid });
    return 'OK';
  });
  vi.spyOn(aria2Client, 'unpause').mockImplementation(async (gid) => {
    ops.push({ op: 'unpause', gid });
    return 'OK';
  });
  vi.spyOn(aria2Client, 'remove').mockImplementation(async (gid) => {
    ops.push({ op: 'remove', gid });
    return 'OK';
  });
  vi.spyOn(aria2Client, 'removeDownloadResult').mockImplementation(async (gid) => {
    ops.push({ op: 'removeDownloadResult', gid });
    return 'OK';
  });
  return {
    ops,
    opsFor: (op) => ops.filter((e) => e.op === op).map((e) => e.gid),
    clear: () => {
      ops.length = 0;
    },
  };
}

export interface FakeTaskInput {
  gid: string;
  status?: Aria2Download['status'];
  totalLength?: string;
  completedLength?: string;
  downloadSpeed?: string;
  connections?: string;
  dir?: string;
  filePath?: string;
  files?: Aria2Download['files'];
  errorMessage?: string;
  addedAt?: number;
}

export function makeTask(input: FakeTaskInput): Aria2Download {
  const totalLength = input.totalLength ?? '1000';
  const completedLength = input.completedLength ?? (input.status === 'complete' ? totalLength : '0');
  const dir = input.dir ?? '/downloads';
  const files = input.files ?? [
    {
      path: input.filePath ?? `${dir}/${input.gid}.bin`,
      length: totalLength,
      completedLength,
      uris: [],
    },
  ];
  return {
    gid: input.gid,
    status: input.status ?? 'active',
    totalLength,
    completedLength,
    downloadSpeed: input.downloadSpeed ?? '0',
    ...(input.connections !== undefined ? { connections: input.connections } : {}),
    dir,
    files,
    ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
    ...(input.addedAt !== undefined ? { addedAt: input.addedAt } : {}),
  };
}

export async function seedMeta(entries: Record<string, Partial<CachedMeta>>) {
  const metaStore = await getMetaStore();
  for (const [gid, value] of Object.entries(entries)) {
    await metaStore.set(gid, value);
  }
  await metaStore.save();
  return metaStore;
}

export function getDeletedPaths(): string[] {
  return vi
    .mocked(invoke)
    .mock.calls.filter((call) => call[0] === 'delete_downloaded_file')
    .map((call) => (call[1] as { path: string }).path);
}

export function setTauriWindow(): void {
  (globalThis as unknown as { window: unknown }).window = { __TAURI_INTERNALS__: {} };
}

export function restoreWindow(originalWindow: unknown): void {
  if (originalWindow === undefined) {
    delete (globalThis as unknown as { window?: unknown }).window;
  } else {
    (globalThis as unknown as { window?: unknown }).window = originalWindow;
  }
}

export interface WindowFakeController {
  ops: string[];
  failNext: Partial<Record<'unminimize' | 'show' | 'setAlwaysOnTop' | 'setFocus' | 'requestUserAttention', Error>>;
  window: {
    unminimize: () => Promise<void>;
    show: () => Promise<void>;
    setAlwaysOnTop: (value: boolean) => Promise<void>;
    setFocus: () => Promise<void>;
    requestUserAttention: (type: number | null) => Promise<void>;
  };
  reset: () => void;
}

export function createWindowFake(): WindowFakeController {
  const controller: WindowFakeController = {
    ops: [],
    failNext: {},
    window: {
      unminimize: async () => {
        if (controller.failNext.unminimize) {
          const err = controller.failNext.unminimize;
          delete controller.failNext.unminimize;
          throw err;
        }
        controller.ops.push('unminimize');
      },
      show: async () => {
        if (controller.failNext.show) {
          const err = controller.failNext.show;
          delete controller.failNext.show;
          throw err;
        }
        controller.ops.push('show');
      },
      setAlwaysOnTop: async (value: boolean) => {
        if (controller.failNext.setAlwaysOnTop) {
          const err = controller.failNext.setAlwaysOnTop;
          delete controller.failNext.setAlwaysOnTop;
          throw err;
        }
        controller.ops.push(`setAlwaysOnTop:${String(value)}`);
      },
      setFocus: async () => {
        if (controller.failNext.setFocus) {
          const err = controller.failNext.setFocus;
          delete controller.failNext.setFocus;
          throw err;
        }
        controller.ops.push('setFocus');
      },
      requestUserAttention: async (type: number | null) => {
        if (controller.failNext.requestUserAttention) {
          const err = controller.failNext.requestUserAttention;
          delete controller.failNext.requestUserAttention;
          throw err;
        }
        controller.ops.push(`requestUserAttention:${String(type)}`);
      },
    },
    reset: () => {
      controller.ops.length = 0;
      controller.failNext = {};
    },
  };
  return controller;
}
