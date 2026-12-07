/**
 * OpenAI-compatible fake provider for tests and benchmarks. Never used in production.
 *
 * Behavior is chosen per request with a `mock` object in the JSON body. The gateway passes
 * unknown params through to providers, so the same object works end-to-end through TokenGuard.
 *
 *   { "model": "x", "messages": [...], "stream": true,
 *     "mock": { "scenario": "midstream_fail", "fail_after_chunks": 3, "split_sse": true } }
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express, type Response } from 'express';
import { z } from 'zod';

export const mockOptionsSchema = z.object({
  /** ok: normal answer. error: HTTP error `status`. malformed: 200 with a broken body.
   *  hang: accept and never answer. midstream_fail: drop the connection after N content chunks.
   *  stall: (stream) send headers and N content chunks, then go silent with the connection open.
   *  malformed_midstream: (stream) send N content chunks, then an event that is not valid JSON. */
  scenario: z.enum(['ok', 'error', 'malformed', 'hang', 'midstream_fail', 'stall', 'malformed_midstream']).default('ok'),
  /** Apply the scenario only the first `times` calls (counted per `key`), then answer normally. */
  times: z.number().int().positive().optional(),
  key: z.string().default('default'),
  /** Apply the scenario only when the request's model is one of these (others answer normally). */
  target_models: z.array(z.string()).optional(),
  status: z.number().int().min(400).max(599).default(500),
  /** Seconds, sent as Retry-After on error responses when set. */
  retry_after: z.number().nonnegative().optional(),
  /** Delay before the response starts (time to first byte). */
  latency_ms: z.number().int().nonnegative().max(120_000).default(0),
  /** Delay between streamed content chunks (token speed). */
  token_delay_ms: z.number().int().nonnegative().max(10_000).default(0),
  content: z.string().default('Hello from the TokenGuard mock provider.'),
  fail_after_chunks: z.number().int().nonnegative().default(2),
  /** Re-cut the SSE byte stream at random positions (mid-event, mid-UTF-8, several events per write). */
  split_sse: z.boolean().default(false),
  split_seed: z.number().int().default(42),
  /** Leave usage out of the response, even when stream_options.include_usage is requested. */
  omit_usage: z.boolean().default(false),
  finish_reason: z.string().default('stop'),
  /** Answer with the text of the last user message (a model repeating what it was sent). */
  echo: z.boolean().default(false),
  /** Stream content (and tool arguments) in chunks of 1..chunk_chars characters instead of words. */
  chunk_chars: z.number().int().positive().max(1000).optional(),
  chunk_seed: z.number().int().default(7),
  /** Answer with this tool call (finish_reason tool_calls); streamed arguments are chunked. */
  tool_call: z.object({ name: z.string(), arguments: z.string() }).optional(),
});
export type MockOptions = z.infer<typeof mockOptionsSchema>;

export interface RecordedRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface MockProvider {
  app: Express;
  /** Requests received, newest last (bounded). Lets tests check what the gateway forwarded. */
  requests: RecordedRequest[];
  counts: Record<string, number>;
  /** closedEarly: responses whose connection closed before the mock finished them (the client
   *  aborted). streamsCompleted: streams written to the end. drainWaits: times a stream paused
   *  because its reader was not keeping up (the mock respects backpressure, like real servers). */
  stats: { closedEarly: number; streamsCompleted: number; drainWaits: number };
  reset(): void;
}

const MAX_RECORDED = 200;

/** Small deterministic PRNG so random SSE splits are reproducible from a seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Rough token count: words and punctuation. Good enough for a fake. */
function roughTokens(text: string): number {
  return (text.match(/\w+|[^\s\w]/g) ?? []).length;
}

function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  const last = [...messages].reverse().find((m: { role?: unknown }) => m?.role === 'user');
  return last ? messagesText([last]) : '';
}

/** Words, or random character chunks of 1..max when `max` is set. */
function pieces(text: string, max: number | undefined, seed: number): string[] {
  if (max === undefined) return text.match(/\s*\S+/g) ?? [];
  const random = mulberry32(seed);
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    const size = 1 + Math.floor(random() * max);
    out.push(text.slice(i, i + size));
    i += size;
  }
  return out;
}

function messagesText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  return messages
    .map((m: { content?: unknown }) => {
      if (typeof m?.content === 'string') return m.content;
      if (Array.isArray(m?.content)) {
        return m.content.map((p: { text?: unknown }) => (typeof p?.text === 'string' ? p.text : '')).join(' ');
      }
      return '';
    })
    .join('\n');
}

function errorBody(status: number) {
  const type = status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error';
  return { error: { message: `Mock provider error ${status}`, type, param: null, code: `mock_${status}` } };
}

/** Writes SSE events, optionally re-cutting the byte stream at random positions. */
class SseWriter {
  private carry = Buffer.alloc(0);
  private readonly rand: () => number;

  constructor(
    private readonly res: Response,
    private readonly split: boolean,
    seed: number,
  ) {
    this.rand = mulberry32(seed);
  }

  /** Returns false when the socket buffer is full (the caller should wait for 'drain'). */
  event(data: string): boolean {
    const bytes = Buffer.from(`data: ${data}\n\n`, 'utf8');
    if (!this.split) return this.res.write(bytes);
    this.carry = Buffer.concat([this.carry, bytes]);
    // Write a random prefix (possibly empty, possibly everything); keep the rest for the next write.
    const cut = Math.floor(this.rand() * (this.carry.length + 1));
    if (cut === 0) return true;
    const ok = this.res.write(this.carry.subarray(0, cut));
    this.carry = this.carry.subarray(cut);
    return ok;
  }

  flush(): void {
    if (this.carry.length > 0) this.res.write(this.carry);
    this.carry = Buffer.alloc(0);
  }
}

export function createMockProvider(): MockProvider {
  const app = express();
  const requests: RecordedRequest[] = [];
  const counts: Record<string, number> = {};
  const stats = { closedEarly: 0, streamsCompleted: 0, drainWaits: 0 };
  const timesUsed = new Map<string, number>();
  app.use(express.json({ limit: '20mb' }));

  app.use((req, res, next) => {
    counts[req.path] = (counts[req.path] ?? 0) + 1;
    requests.push({ path: req.path, headers: { ...req.headers }, body: req.body });
    if (requests.length > MAX_RECORDED) requests.shift();
    res.on('close', () => {
      if (!res.writableFinished) stats.closedEarly++;
    });
    next();
  });

  /** The scenario to run for this call, after `target_models` and `times` are applied. */
  const scenarioFor = (opts: MockOptions, model: string): MockOptions['scenario'] => {
    if (opts.scenario === 'ok') return 'ok';
    if (opts.target_models && !opts.target_models.includes(model)) return 'ok';
    if (opts.times !== undefined) {
      const used = timesUsed.get(opts.key) ?? 0;
      if (used >= opts.times) return 'ok';
      timesUsed.set(opts.key, used + 1);
    }
    return opts.scenario;
  };

  app.get('/v1/models', (_req, res) => {
    res.json({
      object: 'list',
      data: ['mock-small', 'mock-large', 'mock-embed'].map((id) => ({
        id,
        object: 'model',
        created: 1_700_000_000,
        owned_by: 'mock',
      })),
    });
  });

  app.post('/v1/embeddings', (req, res) => {
    const input: unknown = req.body?.input;
    const inputs = typeof input === 'string' ? [input] : Array.isArray(input) ? input : null;
    if (!inputs || inputs.some((i) => typeof i !== 'string')) {
      res.status(400).json(errorBody(400));
      return;
    }
    const dims = Number.isInteger(req.body?.dimensions) ? (req.body.dimensions as number) : 64;
    // Model names choose failures: "...-error" answers 500, "...-hang" never answers.
    const embedModel = typeof req.body?.model === 'string' ? req.body.model : '';
    if (embedModel.endsWith('-error')) {
      res.status(500).json(errorBody(500));
      return;
    }
    if (embedModel.endsWith('-hang')) return;
    // encoding_format: base64 (the OpenAI SDK default) = little-endian float32, base64-encoded.
    const encode = (values: number[]) => {
      if (req.body?.encoding_format !== 'base64') return values;
      const buf = Buffer.alloc(values.length * 4);
      values.forEach((v, i) => buf.writeFloatLE(v, i * 4));
      return buf.toString('base64');
    };
    res.json({
      object: 'list',
      model: req.body?.model ?? 'mock-embed',
      data: (inputs as string[]).map((text, index) => ({ object: 'embedding', index, embedding: encode(embed(text, dims)) })),
      usage: {
        prompt_tokens: (inputs as string[]).reduce((n, t) => n + roughTokens(t), 0),
        total_tokens: (inputs as string[]).reduce((n, t) => n + roughTokens(t), 0),
      },
    });
  });

  app.post('/v1/chat/completions', async (req, res) => {
    const parsed = mockOptionsSchema.safeParse(req.body?.mock ?? {});
    if (!parsed.success || !Array.isArray(req.body?.messages)) {
      res.status(400).json(errorBody(400));
      return;
    }
    const model = typeof req.body.model === 'string' ? req.body.model : 'mock-small';
    const opts = { ...parsed.data, scenario: scenarioFor(parsed.data, model) };
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    await sleep(opts.latency_ms, abort.signal);
    if (abort.signal.aborted) return;

    if (opts.scenario === 'hang') return; // Never answers; the connection closes when the client gives up.

    if (opts.scenario === 'error') {
      if (opts.retry_after !== undefined) res.setHeader('Retry-After', String(opts.retry_after));
      res.status(opts.status).json(errorBody(opts.status));
      return;
    }

    const stream = req.body.stream === true;
    const id = `chatcmpl-mock-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const n = Number.isInteger(req.body.n) && req.body.n > 0 ? (req.body.n as number) : 1;
    const content = opts.echo ? lastUserText(req.body.messages) : opts.content;
    const contentPieces = pieces(content, opts.chunk_chars, opts.chunk_seed);
    const toolCall = opts.tool_call ? { id: 'call_mock_1', type: 'function', function: opts.tool_call } : null;
    const finish = toolCall ? 'tool_calls' : opts.finish_reason;
    const promptTokens = roughTokens(messagesText(req.body.messages));
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: contentPieces.length,
      total_tokens: promptTokens + contentPieces.length,
    };

    if (!stream) {
      if (opts.scenario === 'malformed') {
        res.status(200).type('application/json').send('{"id":"chatcmpl-broken","choices":[{"mess');
        return;
      }
      res.json({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: Array.from({ length: n }, (_, index) => ({
          index,
          message: toolCall ? { role: 'assistant', content: null, refusal: null, tool_calls: [toolCall] } : { role: 'assistant', content, refusal: null },
          logprobs: null,
          finish_reason: finish,
        })),
        ...(opts.omit_usage ? {} : { usage }),
      });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const writer = new SseWriter(res, opts.split_sse, opts.split_seed);
    const chunk = (delta: object, finishReason: string | null) =>
      JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
      });

    if (opts.scenario === 'malformed') {
      writer.event('{"id":"broken", not json');
      writer.event('[DONE]');
      writer.flush();
      res.end();
      return;
    }

    if (opts.scenario === 'stall' && opts.fail_after_chunks === 0) return; // headers only, then silence
    writer.event(chunk({ role: 'assistant', content: '' }, null));
    if (toolCall) {
      writer.event(chunk({ tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: { name: toolCall.function.name, arguments: '' } }] }, null));
      for (const piece of pieces(toolCall.function.arguments, opts.chunk_chars ?? 4, opts.chunk_seed)) {
        writer.event(chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] }, null));
      }
    }
    for (const [i, piece] of (toolCall ? [] : contentPieces).entries()) {
      if (opts.scenario === 'stall' && i >= opts.fail_after_chunks) {
        writer.flush();
        return; // keep the connection open and send nothing more
      }
      if (opts.scenario === 'malformed_midstream' && i >= opts.fail_after_chunks) {
        writer.event('{"id":"broken","choices":[{"delta":{"content":"x"');
        writer.event('[DONE]');
        writer.flush();
        res.end();
        return;
      }
      if (opts.scenario === 'midstream_fail' && i >= opts.fail_after_chunks) {
        writer.flush();
        // Let already-written chunks reach the client, then drop the connection abruptly.
        await new Promise<void>((resolve) => res.write('', () => resolve()));
        res.destroy();
        return;
      }
      await sleep(opts.token_delay_ms, abort.signal);
      if (abort.signal.aborted) return;
      if (!writer.event(chunk({ content: piece }, null))) {
        stats.drainWaits++;
        await new Promise<void>((resolve) => {
          res.once('drain', resolve);
          res.once('close', resolve);
        });
        if (abort.signal.aborted) return;
      }
    }
    writer.event(chunk({}, finish));
    if (req.body.stream_options?.include_usage === true && !opts.omit_usage) {
      writer.event(JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage }));
    }
    writer.event('[DONE]');
    writer.flush();
    res.end();
    stats.streamsCompleted++;
  });

  /**
   * Gemini generateContent and streamGenerateContent (?alt=sse). The request body is Gemini's
   * own format, which has no room for a `mock` object, so behavior comes from the model name:
   *   ...-error-<status>    -> that HTTP error (e.g. gemini-mock-error-429)
   *   ...-malformed         -> 200 with a broken body
   *   ...-blocked           -> prompt blocked by safety filters
   *   ...-midstream-fail    -> (stream) two events, then the connection drops
   * With toolConfig mode ANY, it answers with a call to the first declared function.
   */
  app.post('/v1beta/models/:target', async (req, res) => {
    const [model, action] = (req.params.target ?? '').split(':');
    const geminiError = (status: number, message: string) =>
      res.status(status).json({ error: { code: status, message, status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'ERROR' } });
    if (action === 'embedContent' && model) {
      if (!req.headers['x-goog-api-key']) return geminiError(403, 'API key missing');
      const parts: unknown = req.body?.content?.parts;
      const text = Array.isArray(parts) ? parts.map((p: { text?: unknown }) => (typeof p.text === 'string' ? p.text : '')).join(' ') : '';
      return res.json({ embedding: { values: embed(text, 64) } });
    }
    if (action === 'batchEmbedContents' && model) {
      if (!req.headers['x-goog-api-key']) return geminiError(403, 'API key missing');
      const requests: unknown = req.body?.requests;
      if (!Array.isArray(requests) || requests.length === 0) return geminiError(400, 'requests is required');
      const failure = /-error-(\d{3})$/.exec(model);
      if (failure?.[1]) return geminiError(Number(failure[1]), `Mock Gemini error ${failure[1]}`);
      return res.json({
        embeddings: requests.map((r: { content?: { parts?: { text?: unknown }[] }; outputDimensionality?: unknown }) => {
          const text = (r.content?.parts ?? []).map((p) => (typeof p.text === 'string' ? p.text : '')).join(' ');
          return { values: embed(text, typeof r.outputDimensionality === 'number' ? r.outputDimensionality : 64) };
        }),
      });
    }
    const streaming = action === 'streamGenerateContent';
    if ((action !== 'generateContent' && !streaming) || !model) return geminiError(404, 'Unknown method');
    if (!req.headers['x-goog-api-key']) return geminiError(403, 'API key missing');
    if (!Array.isArray(req.body?.contents) || req.body.contents.length === 0) return geminiError(400, 'contents is required');

    const failure = /-error-(\d{3})$/.exec(model);
    if (failure?.[1]) return geminiError(Number(failure[1]), `Mock Gemini error ${failure[1]}`);
    const usageMetadata = { promptTokenCount: 5, candidatesTokenCount: 7, totalTokenCount: 12 };
    const config = (req.body.generationConfig ?? {}) as { candidateCount?: number; responseMimeType?: string };
    const declarations = (req.body.tools?.[0]?.functionDeclarations ?? []) as { name: string }[];
    const forceTool = req.body.toolConfig?.functionCallingConfig?.mode === 'ANY' && declarations[0];
    const text = config.responseMimeType === 'application/json' ? '{"answer":"mock"}' : 'Hello from the mock Gemini provider.';

    if (streaming) {
      res.status(200).setHeader('Content-Type', 'text/event-stream');
      res.flushHeaders();
      const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
      if (model.endsWith('-malformed')) {
        res.end('data: {"candidates": [\r\n\r\n');
        return;
      }
      if (model.endsWith('-blocked')) {
        send({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 3, totalTokenCount: 3 } });
        res.end();
        return;
      }
      if (forceTool) {
        send({
          candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { name: declarations[0]!.name, args: { city: 'Paris' } } }] }, finishReason: 'STOP' }],
          usageMetadata,
          modelVersion: model,
        });
        res.end();
        return;
      }
      const pieces = text.match(/\s*\S+/g) ?? [];
      for (const [i, piece] of pieces.entries()) {
        if (model.endsWith('-midstream-fail') && i === 2) {
          await new Promise<void>((resolve) => res.write('', () => resolve()));
          res.destroy();
          return;
        }
        send({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: piece }] } }], modelVersion: model });
      }
      send({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }], usageMetadata, modelVersion: model });
      res.end();
      return;
    }

    if (model.endsWith('-malformed')) {
      res.status(200).type('application/json').send('{"candidates": [');
      return;
    }
    if (model.endsWith('-blocked')) {
      res.json({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 3, totalTokenCount: 3 } });
      return;
    }
    const candidates = Array.from({ length: config.candidateCount ?? 1 }, (_, index) => ({
      index,
      content: {
        role: 'model',
        parts: forceTool ? [{ functionCall: { name: declarations[0]!.name, args: { city: 'Paris' } } }] : [{ text }],
      },
      finishReason: 'STOP',
    }));
    res.json({ candidates, usageMetadata, modelVersion: model });
  });

  app.use((_req, res) => {
    res.status(404).json(errorBody(404));
  });

  return {
    app,
    requests,
    counts,
    stats,
    reset() {
      requests.length = 0;
      for (const key of Object.keys(counts)) delete counts[key];
      stats.closedEarly = 0;
      stats.streamsCompleted = 0;
      stats.drainWaits = 0;
      timesUsed.clear();
    },
  };
}

/** Deterministic bag-of-words embedding: texts sharing words get similar vectors. */
export function embed(text: string, dims: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  for (const word of text.toLowerCase().match(/\w+/g) ?? []) {
    let h = 0x811c9dc5;
    for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 0x01000193);
    const slot = (h >>> 0) % dims;
    vec[slot] = (vec[slot] ?? 0) + ((h >>> 31) & 1 ? 1 : -1);
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => v / norm);
}

export interface RunningMock extends MockProvider {
  url: string;
  server: Server;
  close(): Promise<void>;
}

export async function startMockProvider(port = 0, host = '127.0.0.1'): Promise<RunningMock> {
  const mock = createMockProvider();
  const server = createServer(mock.app);
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const { port: actual } = server.address() as AddressInfo;
  return {
    ...mock,
    server,
    url: `http://${host}:${actual}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
