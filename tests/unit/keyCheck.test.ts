import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkProviderKey } from '../../src/providers/keyCheck.js';

let server: Server;
let base: string;
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    const key = req.headers.authorization ?? req.headers['x-goog-api-key'];
    const status = String(key).includes('good') ? 200 : String(key).includes('boom') ? 500 : 401;
    res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('checkProviderKey', () => {
  it('lists models with the key: ok, invalid key, or provider error', async () => {
    expect(await checkProviderKey('openai', `${base}/v1/`, 'sk-good')).toMatchObject({ status: 'ok', httpStatus: 200 });
    expect(seen.at(-1)).toMatchObject({ url: '/v1/models', headers: { authorization: 'Bearer sk-good' } });
    expect(await checkProviderKey('groq', `${base}/openai/v1`, 'gsk-bad')).toMatchObject({ status: 'invalid_key', httpStatus: 401 });
    expect(await checkProviderKey('openrouter', `${base}/api/v1`, 'boom')).toMatchObject({ status: 'error', httpStatus: 500 });
  });

  it('uses the Gemini header and path', async () => {
    expect(await checkProviderKey('gemini', base, 'AIza-good')).toMatchObject({ status: 'ok' });
    expect(seen.at(-1)).toMatchObject({ url: '/v1beta/models?pageSize=1', headers: { 'x-goog-api-key': 'AIza-good' } });
    expect(seen.at(-1)?.headers.authorization).toBeUndefined();
  });

  it('reports an unreachable provider and times out', async () => {
    expect(await checkProviderKey('openai', 'http://127.0.0.1:1/v1', 'sk-good')).toMatchObject({ status: 'unreachable', httpStatus: null });
    const hang = createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const result = await checkProviderKey('openai', `http://127.0.0.1:${(hang.address() as AddressInfo).port}`, 'sk-good', 200);
    expect(result.status).toBe('unreachable');
    expect(result.latencyMs).toBeLessThan(2000);
    hang.closeAllConnections();
    await new Promise<void>((r) => hang.close(() => r()));
  });
});
