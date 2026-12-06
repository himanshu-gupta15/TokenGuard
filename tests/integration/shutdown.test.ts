import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { gracefulShutdown } from '../../src/lifecycle.js';
import { buildTestApp, captureLogger } from '../helpers/app.js';

function slowRoutes(ms: number): Router {
  const r = Router();
  r.get('/slow', (_req, res) => {
    setTimeout(() => res.json({ done: true }), ms);
  });
  return r;
}

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

async function listen(slowMs: number) {
  const built = buildTestApp({ routes: [slowRoutes(slowMs)] });
  server = createServer(built.app);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { ...built, server, port: (server.address() as AddressInfo).port };
}

describe('graceful shutdown', () => {
  it('lets in-flight requests finish, refuses new connections, then runs hooks in order', async () => {
    const { server, lifecycle, port } = await listen(300);
    const inFlight = get(port, '/slow');
    await new Promise((r) => setTimeout(r, 50));

    const order: string[] = [];
    const done = gracefulShutdown({
      server,
      lifecycle,
      logger: captureLogger().logger,
      timeoutMs: 5_000,
      hooks: [
        { name: 'flush', run: async () => void order.push('flush') },
        { name: 'broken', run: async () => Promise.reject(new Error('nope')) },
        { name: 'close', run: async () => void order.push('close') },
      ],
    });

    expect(lifecycle.isDraining()).toBe(true);
    await expect(get(port, '/health')).rejects.toThrow(/ECONNREFUSED/);
    expect(await inFlight).toEqual({ status: 200, body: '{"done":true}' });
    expect(await done).toEqual({ forced: false });
    expect(order).toEqual(['flush', 'close']); // a failing hook does not stop the others
  });

  it('force-closes connections after the timeout', async () => {
    const { server, lifecycle, port } = await listen(10_000);
    const inFlight = get(port, '/slow').catch((err: Error) => err);
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    const result = await gracefulShutdown({ server, lifecycle, logger: captureLogger().logger, timeoutMs: 200, hooks: [] });
    expect(result.forced).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await inFlight).toBeInstanceOf(Error); // socket was closed
  });
});
