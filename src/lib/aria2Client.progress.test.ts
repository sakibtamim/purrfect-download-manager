import { describe, it, expect, beforeEach } from 'vitest';
import { Aria2Client, deriveResumeCapability, type Aria2Download } from './aria2Client';

interface RecordedRpcCall {
  method: string;
  params: unknown[];
}

function installRpcTransport(resultFactory: (call: RecordedRpcCall) => unknown): RecordedRpcCall[] {
  const calls: RecordedRpcCall[] = [];
  global.fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as RecordedRpcCall;
    calls.push(parsed);
    return {
      ok: true,
      json: async () => ({ id: 'pdm-1', jsonrpc: '2.0', result: resultFactory(parsed) }),
    } as Response;
  };
  return calls;
}

describe('Aria2Client progress window RPC methods & resume capability', () => {
  let client: Aria2Client;

  beforeEach(() => {
    client = new Aria2Client();
    client.setSecret('prog-secret');
  });

  it('calls aria2.tellStatus with optional keys filter', async () => {
    const calls = installRpcTransport(() => ({
      gid: 'g-1',
      status: 'active',
      totalLength: '4096',
      completedLength: '2048',
      downloadSpeed: '512',
      dir: '/downloads',
      files: [],
    }));

    const status = await client.tellStatus('g-1', ['gid', 'status', 'bitfield']);
    expect(Number(status.completedLength) / Number(status.totalLength)).toBe(0.5);
    expect(calls).toEqual([
      {
        jsonrpc: '2.0',
        id: 'pdm-1',
        method: 'aria2.tellStatus',
        params: ['token:prog-secret', 'g-1', ['gid', 'status', 'bitfield']],
      },
    ]);
  });

  it('calls aria2.getServers with gid', async () => {
    const calls = installRpcTransport(() => [
      {
        index: '1',
        servers: [
          {
            uri: 'https://a.test/f',
            currentUri: 'https://cdn.a.test/f',
            downloadSpeed: '1024',
          },
        ],
      },
    ]);

    const servers = await client.getServers('g-1');
    expect(servers.flatMap((entry) => entry.servers).map((s) => s.currentUri)).toEqual([
      'https://cdn.a.test/f',
    ]);
    expect(calls[0].method).toBe('aria2.getServers');
    expect(calls[0].params).toEqual(['token:prog-secret', 'g-1']);
  });

  it('calls aria2.changeOption with gid and per-download options', async () => {
    const calls = installRpcTransport(() => 'OK');

    await client.changeOption('g-1', { 'max-download-limit': '512K' });
    expect(calls[0].method).toBe('aria2.changeOption');
    expect(calls[0].params).toEqual(['token:prog-secret', 'g-1', { 'max-download-limit': '512K' }]);
  });

  it('derives resume capability from totalLength, numPieces, and acceptRanges', () => {
    const base: Aria2Download = {
      gid: 'g-1',
      status: 'active',
      totalLength: '1048576',
      completedLength: '0',
      downloadSpeed: '0',
      dir: '/downloads',
      files: [],
    };

    expect(deriveResumeCapability({ ...base, numPieces: '4' })).toBe('yes');
    expect(deriveResumeCapability(base, true)).toBe('yes');
    expect(deriveResumeCapability(base, false)).toBe('no');
    expect(deriveResumeCapability({ ...base, totalLength: '0' }, true)).toBe('no');
    expect(deriveResumeCapability({ ...base, numPieces: '1' })).toBe('unknown');
    expect(deriveResumeCapability({ ...base, numPieces: '1' }, null)).toBe('unknown');
  });
});
