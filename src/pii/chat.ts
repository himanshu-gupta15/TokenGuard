/**
 * PII for chat requests: which detectors apply, redacting a request (every message, tool-call
 * arguments, tool results, `user`), and restoring a completion.
 */
import type { AuthContext } from '../auth/authenticator.js';
import { PLAN_LIMITS } from '../billing/plans.js';
import { ApiError } from '../errors.js';
import type { ChatCompletion } from '../providers/types.js';
import type { CompiledDetector } from './custom.js';
import type { ChatMessage, ChatRequest } from '../validation/chatRequest.js';
import { PII_TYPES, type PiiType } from './detectors.js';
import { PiiSession } from './session.js';

export interface PiiSettings {
  /** Tenant switch; null = the gateway default. */
  tenantEnabled: boolean | null;
  /** Tenant detector list; empty = the gateway default. */
  tenantDetectors: readonly string[];
  defaultEnabled: boolean;
  defaultDetectors: readonly PiiType[];
}

const isPiiType = (t: string): t is PiiType => (PII_TYPES as readonly string[]).includes(t);

/** The detectors on for this request (empty set = PII handling off). */
export function piiTypesFor(s: PiiSettings): Set<PiiType> {
  if (!(s.tenantEnabled ?? s.defaultEnabled)) return new Set();
  const list = s.tenantDetectors.length > 0 ? s.tenantDetectors.map((t) => t.toUpperCase()).filter(isPiiType) : s.defaultDetectors;
  return new Set(list);
}

/** Loads an org's compiled custom detectors (CustomDetectorCache.get). */
export type CustomDetectorLoader = (tenantId: string) => Promise<CompiledDetector[]>;

export interface PiiDeps {
  enabled: boolean;
  detectors: readonly PiiType[];
  /** Custom detectors (Team plan); absent = built-in only. */
  custom?: CustomDetectorLoader;
}

/**
 * The PII session for a request: built-in detectors per the org's settings, plus its custom
 * detectors when PII is on and its plan includes them. If custom detectors are due but cannot
 * be loaded, the request is refused (503) instead of leaving the org's own PII unredacted.
 */
export async function piiSessionFor(auth: Pick<AuthContext, 'tenantId' | 'tenantPiiEnabled' | 'tenantPiiDetectors' | 'tenantPlan'>, deps: PiiDeps): Promise<PiiSession> {
  const types = piiTypesFor({ tenantEnabled: auth.tenantPiiEnabled, tenantDetectors: auth.tenantPiiDetectors, defaultEnabled: deps.enabled, defaultDetectors: deps.detectors });
  const on = auth.tenantPiiEnabled ?? deps.enabled;
  if (!on || !deps.custom || PLAN_LIMITS[auth.tenantPlan].customPiiDetectors === 0) return new PiiSession(types);
  let custom: CompiledDetector[];
  try {
    custom = await deps.custom(auth.tenantId);
  } catch {
    throw new ApiError(503, 'PII redaction is temporarily unavailable. Please retry.', 'service_unavailable_error', 'pii_unavailable', null, { 'Retry-After': '1' });
  }
  return new PiiSession(types, custom);
}

type Part = { type: string; text?: string; refusal?: string };

function partTexts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return (content as Part[]).flatMap((p) => [p.text, p.refusal].filter((t): t is string => typeof t === 'string'));
}

function messageTexts(m: ChatMessage): string[] {
  const texts = partTexts(m.content);
  if (m.role === 'assistant') for (const call of m.tool_calls ?? []) texts.push(call.function.arguments);
  return texts;
}

function redactContent<T>(content: T, session: PiiSession): T {
  if (typeof content === 'string') return session.redact(content) as T;
  if (!Array.isArray(content)) return content;
  return content.map((part: Part) => {
    if (typeof part.text === 'string') return { ...part, text: session.redact(part.text) };
    if (typeof part.refusal === 'string') return { ...part, refusal: session.redact(part.refusal) };
    return part;
  }) as T;
}

function redactMessage(m: ChatMessage, session: PiiSession): ChatMessage {
  if (m.role === 'assistant') {
    return {
      ...m,
      content: redactContent(m.content, session),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: session.redact(c.function.arguments) } })) } : {}),
    };
  }
  return { ...m, content: redactContent(m.content, session) } as ChatMessage;
}

/** A redacted copy of the request. The session keeps the mapping for restore(). */
export function redactChatRequest(request: ChatRequest, session: PiiSession): ChatRequest {
  if (!session.active) return request;
  session.reserve([...request.messages.flatMap(messageTexts), ...(typeof request.user === 'string' ? [request.user] : [])]);
  return {
    ...request,
    messages: request.messages.map((m) => redactMessage(m, session)),
    ...(typeof request.user === 'string' ? { user: session.redact(request.user) } : {}),
  };
}

/** A restored copy of a completion: content, refusal and tool-call arguments. */
export function restoreCompletion(body: ChatCompletion, session: PiiSession): ChatCompletion {
  return {
    ...body,
    choices: body.choices.map((choice) => {
      const message = { ...choice.message };
      if (typeof message.content === 'string') message.content = session.restore(message.content);
      if (typeof message.refusal === 'string') message.refusal = session.restore(message.refusal);
      if (message.tool_calls) {
        message.tool_calls = message.tool_calls.map((call) => {
          const fn = call.function as { arguments?: unknown } | undefined;
          if (!fn || typeof fn.arguments !== 'string') return call;
          return { ...call, function: { ...fn, arguments: session.restore(fn.arguments) } };
        });
      }
      return { ...choice, message };
    }),
  };
}
