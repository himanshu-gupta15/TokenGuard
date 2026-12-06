import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/errors.js';
import { SseWriter } from '../../src/streaming/sseWriter.js';

/** Runs `handler` as a real HTTP server and returns the raw client response. */
async function serve(handler: (res: ServerResponse) => Promise<void> | void) {
  const server: Server = createServer((_req, res) => void handler(res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}/` };
}

let servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servers = [];
});

function get(url: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => httpRequest(url, resolve).on('error', reject).end());
}

async function readAll(res: IncomingMessage): Promise<string> {
  let text = '';
  for await (const c of res) text += String(c);
  return text;
}

describe('SseWriter', () => {
  it('commit sends the SSE headers (no compression, no buffering) and flushes them', async () => {
    const { server, url } = await serve(async (res) => {
      const w = new SseWriter(res, 60_000);
      w.commit({ 'x-tokenguard-provider': 'mock' });
      await w.data({ a: 1 });
      await w.done();
    });
    servers.push(server);
    const res = await get(url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers.connection).toBe('keep-alive');
    expect(res.headers['x-accel-buffering']).toBe('no');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['x-tokenguard-provider']).toBe('mock');
    expect(await readAll(res)).toBe('data: {"a":1}\n\ndata: [DONE]\n\n');
  });

  it('fail() sends an OpenAI-style error event, then [DONE], and ends the response', async () => {
    const { server, url } = await serve(async (res) => {
      const w = new SseWriter(res, 60_000);
      w.commit();
      await w.data({ n: 1 });
      await w.fail(new ApiError(502, 'boom', 'server_error', 'provider_error'));
    });
    servers.push(server);
    const text = await readAll(await get(url));
    expect(text).toBe(
      'data: {"n":1}\n\n' +
        'data: {"error":{"message":"boom","type":"server_error","param":null,"code":"provider_error"}}\n\n' +
        'data: [DONE]\n\n',
    );
  });

  it('sends ": ping" heartbeats while nothing is written, and commits the response for them', async () => {
    const { server, url } = await serve(async (res) => {
      const w = new SseWriter(res, 40);
      w.startHeartbeat();
      await new Promise((r) => setTimeout(r, 150));
      await w.data({ late: true });
      await w.done();
    });
    servers.push(server);
    const res = await get(url);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    const text = await readAll(res);
    expect(text.match(/: ping\n\n/g)?.length).toBeGreaterThanOrEqual(2);
    expect(text.endsWith('data: {"late":true}\n\ndata: [DONE]\n\n')).toBe(true);
  });

  it('no heartbeat while data keeps flowing faster than the interval', async () => {
    const { server, url } = await serve(async (res) => {
      const w = new SseWriter(res, 80);
      w.startHeartbeat();
      for (let i = 0; i < 8; i++) {
        await w.data({ i });
        await new Promise((r) => setTimeout(r, 20));
      }
      await w.done();
    });
    servers.push(server);
    expect(await readAll(await get(url))).not.toContain(': ping');
  });

  it('backpressure: when write() returns false, the next write waits for drain', async () => {
    const written: string[] = [];
    let drainListeners = 0;
    const listeners = new Map<string, () => void>();
    // A response whose buffer is always "full" until we emit drain.
    const fake = {
      headersSent: true,
      destroyed: false,
      writableEnded: false,
      writableNeedDrain: true,
      write: (text: string) => {
        written.push(text);
        return false;
      },
      on: (event: string, fn: () => void) => {
        if (event === 'drain') drainListeners++;
        listeners.set(event, fn);
      },
      off: (event: string) => listeners.delete(event),
      end: () => undefined,
    } as unknown as ServerResponse;

    const w = new SseWriter(fake, 60_000);
    let resolved = false;
    const pending = w.data({ first: true }).then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(written).toHaveLength(1);
    expect(drainListeners).toBe(1);
    expect(resolved).toBe(false); // still waiting: the caller will not read more from upstream
    listeners.get('drain')?.();
    await pending;
    expect(resolved).toBe(true);
  });

  it('a client that closes while we wait for drain does not leave the write hanging', async () => {
    const listeners = new Map<string, () => void>();
    const fake = {
      headersSent: true,
      destroyed: false,
      writableEnded: false,
      write: () => false,
      on: (event: string, fn: () => void) => listeners.set(event, fn),
      off: (event: string) => listeners.delete(event),
      end: () => undefined,
    } as unknown as ServerResponse;
    const w = new SseWriter(fake, 60_000);
    const pending = w.data('x');
    listeners.get('close')?.();
    await expect(pending).resolves.toBeUndefined();
  });

  it('writes after the client is gone are ignored', async () => {
    const write = vi.fn(() => true);
    const fake = { headersSent: true, destroyed: true, writableEnded: false, write, end: vi.fn() } as unknown as ServerResponse;
    const w = new SseWriter(fake, 60_000);
    await w.data('x');
    await w.done();
    expect(write).not.toHaveBeenCalled();
  });
});
