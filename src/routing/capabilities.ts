/**
 * Checks whether one route (provider + upstream model) can serve a request: tools, vision,
 * JSON mode, context window and output limit. Run before any provider is called, so fallback
 * chains skip routes that would fail anyway, and the client gets a clear 400 if none fits.
 */
import { estimatePromptTokens } from '../accounting/tokens.js';
import type { ModelRoute } from '../db/store.js';
import { ApiError } from '../errors.js';
import { requiredCapabilities, type ChatRequest } from '../validation/chatRequest.js';

export interface RequestNeeds {
  tools: boolean;
  vision: boolean;
  jsonMode: boolean;
  promptTokens: number;
  /** max_completion_tokens ?? max_tokens, if the client set one. */
  maxOutputTokens: number | null;
  /** Which param set it, for error messages. */
  outputParam: 'max_completion_tokens' | 'max_tokens';
}

export type Rejection =
  | { reason: 'tools' | 'vision' | 'json_mode'; param: string }
  | { reason: 'context_window'; param: 'messages'; needed: number; limit: number }
  | { reason: 'max_output'; param: string; needed: number; limit: number };

export function requestNeeds(request: ChatRequest): RequestNeeds {
  return {
    ...requiredCapabilities(request),
    promptTokens: estimatePromptTokens(request),
    maxOutputTokens: request.max_completion_tokens ?? request.max_tokens ?? null,
    outputParam: request.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens',
  };
}

/** Returns why the route cannot serve the request, or null if it can. */
export function checkRoute(route: ModelRoute, needs: RequestNeeds): Rejection | null {
  if (needs.tools && !route.supportsTools) return { reason: 'tools', param: 'tools' };
  if (needs.vision && !route.supportsVision) return { reason: 'vision', param: 'messages' };
  if (needs.jsonMode && !route.supportsJsonMode) return { reason: 'json_mode', param: 'response_format' };
  if (needs.maxOutputTokens !== null && route.maxOutputTokens !== null && needs.maxOutputTokens > route.maxOutputTokens) {
    return { reason: 'max_output', param: needs.outputParam, needed: needs.maxOutputTokens, limit: route.maxOutputTokens };
  }
  const needed = needs.promptTokens + (needs.maxOutputTokens ?? 0);
  if (needed > route.contextWindow) return { reason: 'context_window', param: 'messages', needed, limit: route.contextWindow };
  return null;
}

function describe(rejection: Rejection): string {
  switch (rejection.reason) {
    case 'tools':
      return 'does not support tools';
    case 'vision':
      return 'does not support image input';
    case 'json_mode':
      return 'does not support JSON mode (response_format)';
    case 'max_output':
      return `allows at most ${rejection.limit} output tokens (requested ${rejection.needed})`;
    case 'context_window':
      return `has a ${rejection.limit}-token context window (this request needs about ${rejection.needed})`;
  }
}

/** The 400 sent when no route of the model can serve the request. */
export function noRouteCanServe(modelId: string, rejections: { route: ModelRoute; rejection: Rejection }[]): ApiError {
  const details = rejections.map(({ route, rejection }) => `${route.provider}/${route.upstreamModel} ${describe(rejection)}`).join('; ');
  const first = rejections[0]?.rejection;
  const allContext = rejections.every((r) => r.rejection.reason === 'context_window');
  const code = allContext ? 'context_length_exceeded' : 'model_capability_unsupported';
  return new ApiError(
    400,
    `No available model can serve this request for '${modelId}': ${details}.`,
    'invalid_request_error',
    code,
    first?.param ?? null,
  );
}
