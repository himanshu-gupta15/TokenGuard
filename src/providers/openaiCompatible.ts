import type { Dispatcher } from 'undici';
import { openAIChunks } from '../streaming/upstream.js';
import type { ChatRequest } from '../validation/chatRequest.js';
import { postJson, send } from './http.js';
import { chatCompletionSchema, ProviderError, type ChatStream, type ProviderAdapter, type ProviderTarget } from './types.js';

const endpoint = (target: ProviderTarget) => `${target.baseUrl.replace(/\/+$/, '')}/chat/completions`;
const auth = (target: ProviderTarget) => ({ authorization: `Bearer ${target.apiKey}` });

/**
 * OpenAI, Groq, OpenRouter and the mock provider all speak the OpenAI API, so one adapter
 * serves them. The request is forwarded as-is (unknown params included) with only `model`
 * replaced by the upstream model name. Streams always ask for usage
 * (stream_options.include_usage), so the gateway can bill real numbers.
 */
export function createOpenAICompatibleAdapter(dispatcher: Dispatcher): ProviderAdapter {
  return {
    async chat(request: ChatRequest, target: ProviderTarget, signal: AbortSignal) {
      const json = await postJson({
        provider: target.provider,
        url: endpoint(target),
        headers: auth(target),
        body: { ...request, model: target.upstreamModel },
        signal,
        dispatcher,
      });
      const parsed = chatCompletionSchema.safeParse(json);
      if (!parsed.success) {
        throw new ProviderError(target.provider, 'malformed', 'provider response is not a valid chat completion', 200);
      }
      return { body: parsed.data, droppedParams: [] };
    },

    async stream(request: ChatRequest, target: ProviderTarget, signal: AbortSignal): Promise<ChatStream> {
      const streamOptions = request.stream_options ?? {};
      const res = await send({
        provider: target.provider,
        url: endpoint(target),
        headers: auth(target),
        body: { ...request, model: target.upstreamModel, stream: true, stream_options: { ...streamOptions, include_usage: true } },
        signal,
        dispatcher,
        accept: 'text/event-stream',
      });
      return { droppedParams: [], chunks: openAIChunks(target.provider, res.body, signal) };
    },
  };
}
