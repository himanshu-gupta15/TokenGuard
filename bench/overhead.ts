/**
 * Gateway overhead at 50, 200 and 500 concurrent requests (mock provider, cache off).
 *
 * The mock provider and the gateway (production build, real Postgres/Redis/ClickHouse) each run
 * in their own process. Two measurements:
 * - gateway_overhead_ms from the usage events: the gateway's own time (auth, limits, PII,
 *   routing, accounting), i.e. request latency minus time waiting on the provider;
 * - client side: latency through the gateway minus latency calling the mock directly at the same
 *   concurrency (includes the extra network hop and HTTP parsing).
 *
 *   npm run bench:overhead   (see bench/lib/stack.ts for the BENCH_* variables)
 *   BENCH_LEVELS=50,200 BENCH_MOCK_LATENCY_MS=50 BENCH_REQUESTS_PER_WORKER=20
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { benchEnv, build, machine, percentiles, prepareDatastores, ROOT, runLoad, setupTenant, startGateway, startMock, usageRows } from './lib/stack.js';

const LEVELS = (process.env.BENCH_LEVELS ?? '50,200,500').split(',').map(Number);
const MOCK_LATENCY_MS = Number(process.env.BENCH_MOCK_LATENCY_MS ?? 50);
const PER_WORKER = Number(process.env.BENCH_REQUESTS_PER_WORKER ?? 20);
const MIN_REQUESTS = 4000;

const body = (i: number) => ({
  model: 'mock-small',
  messages: [
    { role: 'system', content: 'You are a concise assistant.' },
    { role: 'user', content: `Request ${i}: summarize the benefits of connection pooling for a busy web service in two sentences.` },
  ],
  max_tokens: 64,
  mock: { latency_ms: MOCK_LATENCY_MS, content: 'Pooling reuses connections, so requests skip the handshake. It also caps load on the database.' },
});

const env = benchEnv();
console.log('building and preparing datastores…');
build();
await prepareDatastores(env);
const tenant = await setupTenant(env);
const mock = await startMock();
const gateway = await startGateway(env, mock.url, { CACHE_ENABLED: 'false' });

const results = [];
try {
  // Warm up both paths (JIT, connection pools, key cache).
  const warm = await tenant.newKey();
  await runLoad({ url: `${gateway.url}/v1/chat/completions`, concurrency: 50, total: 1000, body, headers: { authorization: `Bearer ${warm.plaintext}` } });
  await runLoad({ url: `${mock.url}/v1/chat/completions`, concurrency: 50, total: 1000, body });

  for (const concurrency of LEVELS) {
    const total = Math.max(MIN_REQUESTS, concurrency * PER_WORKER);
    const key = await tenant.newKey();
    const direct = await runLoad({ url: `${mock.url}/v1/chat/completions`, concurrency, total, body });
    const viaGateway = await runLoad({ url: `${gateway.url}/v1/chat/completions`, concurrency, total, body, headers: { authorization: `Bearer ${key.plaintext}` } });
    const rows = await usageRows<{ gateway_overhead_ms: number; latency_ms: number; status: string }>(env, key.id, viaGateway.ok, 'gateway_overhead_ms, latency_ms, status');
    const ok = rows.filter((r) => r.status === 'ok');
    const directP = percentiles(direct.latencies);
    const gatewayP = percentiles(viaGateway.latencies);
    const result = {
      concurrency,
      requests: total,
      gateway_ok: viaGateway.ok,
      gateway_failed: viaGateway.failed,
      gateway_status: viaGateway.status,
      throughput_rps: Math.round((viaGateway.ok / viaGateway.wallMs) * 1000),
      overhead_ms: percentiles(ok.map((r) => Number(r.gateway_overhead_ms))),
      server_latency_ms: percentiles(ok.map((r) => Number(r.latency_ms))),
      client_latency_ms: { direct: directP, gateway: gatewayP },
      client_added_ms: { p50: +(gatewayP.p50 - directP.p50).toFixed(2), p95: +(gatewayP.p95 - directP.p95).toFixed(2), p99: +(gatewayP.p99 - directP.p99).toFixed(2) },
    };
    results.push(result);
    console.log(
      `c=${concurrency}: ${viaGateway.ok}/${total} ok, ${result.throughput_rps} req/s; overhead p50/p95/p99 ${result.overhead_ms.p50}/${result.overhead_ms.p95}/${result.overhead_ms.p99} ms; ` +
        `client added p50/p95/p99 ${result.client_added_ms.p50}/${result.client_added_ms.p95}/${result.client_added_ms.p99} ms (direct p50 ${directP.p50} ms, gateway p50 ${gatewayP.p50} ms)`,
    );
  }
} finally {
  await gateway.stop();
  await mock.stop();
  await tenant.close();
}

mkdirSync(`${ROOT}bench/results`, { recursive: true });
writeFileSync(
  `${ROOT}bench/results/overhead.json`,
  `${JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      machine: machine(),
      setup: {
        gateway: 'dist/server.js, NODE_ENV=production, one process; Postgres, Redis, ClickHouse, Qdrant in docker on the same machine',
        provider: `mock provider in its own process, ${MOCK_LATENCY_MS} ms latency, non-streaming`,
        cache: 'off',
        pii: 'on (default detectors)',
        note: 'load generator, gateway, mock and datastores share one machine',
      },
      results,
    },
    null,
    2,
  )}\n`,
);
console.log('wrote bench/results/overhead.json');
