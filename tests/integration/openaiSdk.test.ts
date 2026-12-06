/**
 * Compatibility with the official OpenAI SDK: the only changes are baseURL and apiKey.
 * The gateway runs on a real port in front of the mock provider.
 */
import OpenAI from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildGateway, listen, MOCK_PROVIDER_KEY, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;
let server: { url: string; close: () => Promise<void> };
let client: OpenAI;

beforeAll(async () => {
  mock = await startMockProvider();
  gw = await buildGateway({ mockUrl: mock.url });
  server = await listen(gw.app);
  client = new OpenAI({ baseURL: `${server.url}/v1`, apiKey: gw.apiKey, maxRetries: 0 });
});
afterAll(async () => {
  await server.close();
  await mock.close();
});

/** The SDK's typed params do not include our mock knobs or vendor params; cast once here. */
type Params = OpenAI.Chat.ChatCompletionCreateParamsNonStreaming;
const create = (params: Record<string, unknown>) => client.chat.completions.create(params as unknown as Params);
const lastUpstreamBody = () => mock.requests.at(-1)!.body as Record<string, unknown>;

describe('OpenAI SDK against TokenGuard', () => {
  it('chat.completions.create with string content', async () => {
    const completion = await client.chat.completions.create({
      model: 'mock-small',
      messages: [{ role: 'user', content: 'Say hi' }],
    });
    expect(completion.object).toBe('chat.completion');
    expect(completion.choices[0]?.message.content).toBe('Hello from the TokenGuard mock provider.');
    expect(completion.usage?.total_tokens).toBeGreaterThan(0);
  });

  it('withResponse exposes the TokenGuard headers', async () => {
    const { response } = await client.chat.completions
      .create({ model: 'mock-small', messages: [{ role: 'user', content: 'Hi' }] })
      .withResponse();
    expect(response.headers.get('x-tokenguard-provider')).toBe('mock');
    expect(response.headers.get('x-tokenguard-model')).toBe('mock-small-upstream');
    expect(response.headers.get('x-request-id')).toBeTruthy();
  });

  it('content as an array of parts (text + image_url)', async () => {
    const completion = await client.chat.completions.create({
      model: 'mock-small',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } },
          ],
        },
      ],
    });
    expect(completion.choices).toHaveLength(1);
    expect((lastUpstreamBody().messages as { content: unknown[] }[])[0]?.content).toHaveLength(2);
  });

  it('n, tools, tool_choice, response_format, stop, seed, logprobs and unknown params reach the provider', async () => {
    const completion = await create({
      model: 'mock-small',
      messages: [{ role: 'user', content: 'Weather?' }],
      n: 2,
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
      stop: ['END'],
      seed: 7,
      logprobs: true,
      top_logprobs: 2,
      my_vendor_param: 'kept',
    });
    expect(completion.choices).toHaveLength(2);
    expect(lastUpstreamBody()).toMatchObject({
      model: 'mock-small-upstream',
      n: 2,
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
      stop: ['END'],
      seed: 7,
      logprobs: true,
      top_logprobs: 2,
      my_vendor_param: 'kept',
    });
    expect(mock.requests.at(-1)!.headers.authorization).toBe(`Bearer ${MOCK_PROVIDER_KEY}`);
  });

  it('Gemini-backed model returns a normal OpenAI response', async () => {
    const completion = await client.chat.completions.create({
      model: 'gemini-mock',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
      ],
    });
    expect(completion.choices[0]?.message.content).toBe('Hello from the mock Gemini provider.');
    expect(completion.choices[0]?.finish_reason).toBe('stop');
    expect(completion.usage).toEqual({ prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 });
  });

  it('models.list() returns only models this key may use; models.retrieve() works', async () => {
    const ids: string[] = [];
    for await (const model of client.models.list()) ids.push(model.id);
    expect(ids).toContain('mock-small');
    expect(ids).not.toContain('mock-disabled');

    const limited = await gw.newKey({ allowedModels: ['mock-small'] });
    const limitedClient = new OpenAI({ baseURL: `${server.url}/v1`, apiKey: limited.plaintext, maxRetries: 0 });
    const limitedIds: string[] = [];
    for await (const model of limitedClient.models.list()) limitedIds.push(model.id);
    expect(limitedIds).toEqual(['mock-small']);

    expect((await client.models.retrieve('mock-small')).owned_by).toBe('mock');
  });

  describe('errors surface as the SDK error classes', () => {
    it('bad key -> AuthenticationError (401)', async () => {
      const bad = new OpenAI({ baseURL: `${server.url}/v1`, apiKey: 'tg_live_wrong', maxRetries: 0 });
      const err = await bad.models.list().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenAI.AuthenticationError);
      expect((err as InstanceType<typeof OpenAI.APIError>).status).toBe(401);
      expect((err as InstanceType<typeof OpenAI.APIError>).code).toBe('invalid_api_key');
    });

    it('forbidden model -> PermissionDeniedError (403)', async () => {
      const limited = await gw.newKey({ allowedModels: ['mock-large'] });
      const limitedClient = new OpenAI({ baseURL: `${server.url}/v1`, apiKey: limited.plaintext, maxRetries: 0 });
      const err = await limitedClient.chat.completions
        .create({ model: 'mock-small', messages: [{ role: 'user', content: 'x' }] })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenAI.PermissionDeniedError);
      expect((err as InstanceType<typeof OpenAI.APIError>).code).toBe('model_not_allowed');
    });

    it('unknown model -> NotFoundError (404) with code model_not_found', async () => {
      const err = await client.chat.completions
        .create({ model: 'no-such-model', messages: [{ role: 'user', content: 'x' }] })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenAI.NotFoundError);
      expect((err as InstanceType<typeof OpenAI.APIError>).code).toBe('model_not_found');
      expect((err as InstanceType<typeof OpenAI.APIError>).param).toBe('model');
    });

    it('missing messages -> BadRequestError (400) with param', async () => {
      const err = await create({ model: 'mock-small' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenAI.BadRequestError);
      expect((err as InstanceType<typeof OpenAI.APIError>).param).toBe('messages');
    });

    it('wrong role -> BadRequestError with param messages[0].role', async () => {
      const err = await create({ model: 'mock-small', messages: [{ role: 'robot', content: 'x' }] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpenAI.BadRequestError);
      expect((err as InstanceType<typeof OpenAI.APIError>).param).toBe('messages[0].role');
    });

    it('provider failure -> APIError 502 (the SDK treats it as a server error)', async () => {
      const err = await create({ model: 'mock-small', messages: [{ role: 'user', content: 'x' }], mock: { scenario: 'error', status: 500 } }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(OpenAI.InternalServerError);
      expect((err as InstanceType<typeof OpenAI.APIError>).status).toBe(502);
      expect((err as InstanceType<typeof OpenAI.APIError>).code).toBe('provider_error');
    });
  });

  it('model ids with slashes: models.retrieve and chat.completions.create', async () => {
    const model = await client.models.retrieve('meta-llama/llama-3.3-70b-instruct');
    expect(model).toMatchObject({ id: 'meta-llama/llama-3.3-70b-instruct', object: 'model', owned_by: 'mock' });
    expect((await client.models.retrieve('openrouter/anthropic/claude-x:beta')).id).toBe('openrouter/anthropic/claude-x:beta');
    await expect(client.models.retrieve('meta-llama/nope')).rejects.toBeInstanceOf(OpenAI.NotFoundError);

    const completion = await client.chat.completions.create({ model: 'openrouter/anthropic/claude-x:beta', messages: [{ role: 'user', content: 'hi' }] });
    expect(completion.choices[0]?.message.content).toBeTruthy();
    expect(lastUpstreamBody().model).toBe('claude-x-upstream');
  });

  it('streaming: for await over chunks, with usage when requested', async () => {
    const stream = await client.chat.completions.create({
      model: 'mock-small',
      messages: [{ role: 'user', content: 'Say hi' }],
      stream: true,
      stream_options: { include_usage: true },
      mock: { content: 'streamed via the sdk' },
    } as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming);
    let text = '';
    let finish: string | null = null;
    let usage: OpenAI.CompletionUsage | null | undefined;
    for await (const chunk of stream) {
      text += chunk.choices[0]?.delta.content ?? '';
      finish = chunk.choices[0]?.finish_reason ?? finish;
      usage = chunk.usage ?? usage;
    }
    expect(text).toBe('streamed via the sdk');
    expect(finish).toBe('stop');
    expect(usage?.completion_tokens).toBe(4);
  });

  it('streaming: a Gemini-backed model streams in OpenAI format', async () => {
    const stream = await client.chat.completions.create({ model: 'gemini-mock', messages: [{ role: 'user', content: 'hi' }], stream: true });
    let text = '';
    for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
    expect(text).toBe('Hello from the mock Gemini provider.');
  });

  it('streaming: a mid-stream failure surfaces as an SDK error after the partial content', async () => {
    const stream = await client.chat.completions.create({
      model: 'mock-small',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      mock: { scenario: 'midstream_fail', fail_after_chunks: 2, content: 'a b c d' },
    } as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming);
    let text = '';
    const consume = async () => {
      for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
    };
    await expect(consume()).rejects.toThrow(/failed mid-stream/);
    expect(text).toBe('a b');
  });
});
