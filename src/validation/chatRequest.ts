import { z } from 'zod';
import { ApiError } from '../errors.js';

/**
 * Validates the parts of a chat request the gateway relies on. Objects are "loose": unknown
 * fields are kept and passed through to the provider.
 */
const textPart = z.looseObject({ type: z.literal('text'), text: z.string() });
const imagePart = z.looseObject({
  type: z.literal('image_url'),
  image_url: z.looseObject({ url: z.string().min(1), detail: z.enum(['auto', 'low', 'high']).optional() }),
});
const audioPart = z.looseObject({
  type: z.literal('input_audio'),
  input_audio: z.looseObject({ data: z.string(), format: z.string() }),
});
const filePart = z.looseObject({ type: z.literal('file'), file: z.looseObject({}) });
const refusalPart = z.looseObject({ type: z.literal('refusal'), refusal: z.string() });

const userPart = z.discriminatedUnion('type', [textPart, imagePart, audioPart, filePart]);
const assistantPart = z.discriminatedUnion('type', [textPart, refusalPart]);

const toolCall = z.looseObject({
  id: z.string(),
  type: z.literal('function'),
  function: z.looseObject({ name: z.string(), arguments: z.string() }),
});

const systemMessage = z.looseObject({
  role: z.enum(['system', 'developer']),
  content: z.union([z.string(), z.array(textPart).min(1)]),
  name: z.string().optional(),
});
const userMessage = z.looseObject({
  role: z.literal('user'),
  content: z.union([z.string(), z.array(userPart).min(1)]),
  name: z.string().optional(),
});
const assistantMessage = z
  .looseObject({
    role: z.literal('assistant'),
    content: z.union([z.string(), z.array(assistantPart), z.null()]).optional(),
    tool_calls: z.array(toolCall).optional(),
    refusal: z.string().nullable().optional(),
    name: z.string().optional(),
  })
  .refine((m) => (m.content !== undefined && m.content !== null) || (m.tool_calls?.length ?? 0) > 0, {
    message: 'Assistant messages must have content or tool_calls.',
    path: ['content'],
  });
const toolMessage = z.looseObject({
  role: z.literal('tool'),
  content: z.union([z.string(), z.array(textPart).min(1)]),
  tool_call_id: z.string().min(1),
});

const MESSAGE_SCHEMAS = {
  system: systemMessage,
  developer: systemMessage,
  user: userMessage,
  assistant: assistantMessage,
  tool: toolMessage,
} as const;
type Role = keyof typeof MESSAGE_SCHEMAS;
const ROLES = Object.keys(MESSAGE_SCHEMAS) as Role[];

const functionTool = z.looseObject({
  type: z.literal('function'),
  function: z.looseObject({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  }),
});

const requestSchema = z.looseObject({
  model: z.string().min(1),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().optional() }).nullable().optional(),
  n: z.number().int().min(1).max(128).optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  stop: z.union([z.string(), z.array(z.string()).max(4)]).nullable().optional(),
  seed: z.number().int().optional(),
  logprobs: z.boolean().optional(),
  top_logprobs: z.number().int().min(0).max(20).optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  tools: z.array(functionTool).optional(),
  tool_choice: z
    .union([
      z.enum(['none', 'auto', 'required']),
      z.looseObject({ type: z.literal('function'), function: z.looseObject({ name: z.string() }) }),
    ])
    .optional(),
  response_format: z
    .union([
      z.looseObject({ type: z.literal('text') }),
      z.looseObject({ type: z.literal('json_object') }),
      z.looseObject({ type: z.literal('json_schema'), json_schema: z.looseObject({ name: z.string() }) }),
    ])
    .optional(),
});

export type ChatMessage = z.infer<(typeof MESSAGE_SCHEMAS)[Role]>;
export type ChatRequest = z.infer<typeof requestSchema> & { messages: ChatMessage[] };

/** OpenAI-style param path: messages[0].content[1].image_url */
export function formatParam(path: PropertyKey[]): string {
  return path.reduce<string>((acc, part) => {
    if (typeof part === 'number') return `${acc}[${part}]`;
    return acc ? `${acc}.${String(part)}` : String(part);
  }, '');
}

function invalid(message: string, param: string): ApiError {
  return new ApiError(400, message, 'invalid_request_error', 'invalid_request', param);
}

export function firstIssue(error: z.ZodError, prefix: PropertyKey[]): ApiError {
  const issue = error.issues[0];
  if (!issue) return invalid('Invalid request.', formatParam(prefix));
  const path = [...prefix, ...issue.path];
  const param = formatParam(path);
  if (issue.code === 'invalid_type' && issue.message.includes('received undefined')) {
    return new ApiError(400, `Missing required parameter: '${param}'.`, 'invalid_request_error', 'missing_required_parameter', param);
  }
  if (issue.code === 'invalid_union' && path.at(-1) === 'content') {
    return invalid(`Invalid type for '${param}': expected a string or an array of content parts.`, param);
  }
  if (issue.code === 'invalid_union' && path.at(-1) === 'type') {
    return invalid(`Invalid value for '${param}': unsupported content part type.`, param);
  }
  return invalid(`Invalid value for '${param}': ${issue.message}`, param);
}

/** Validates a chat completion request body; throws a 400 ApiError naming the offending param. */
export function parseChatRequest(body: unknown): ChatRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalid('The request body must be a JSON object.', '');
  }
  const raw = body as Record<string, unknown>;
  if (!('messages' in raw) || raw.messages === undefined) {
    throw new ApiError(400, "Missing required parameter: 'messages'.", 'invalid_request_error', 'missing_required_parameter', 'messages');
  }
  if (!Array.isArray(raw.messages)) throw invalid("Invalid type for 'messages': expected an array.", 'messages');
  if (raw.messages.length === 0) {
    throw invalid("Invalid 'messages': empty array. Expected an array with at least one message.", 'messages');
  }

  const messages = raw.messages.map((message: unknown, i): ChatMessage => {
    const role = (message as { role?: unknown } | null)?.role;
    if (typeof message !== 'object' || message === null) {
      throw invalid(`Invalid type for 'messages[${i}]': expected an object.`, `messages[${i}]`);
    }
    if (typeof role !== 'string' || !ROLES.includes(role as Role)) {
      throw invalid(
        `Invalid value for 'messages[${i}].role': expected one of ${ROLES.map((r) => `'${r}'`).join(', ')}.`,
        `messages[${i}].role`,
      );
    }
    const parsed = MESSAGE_SCHEMAS[role as Role].safeParse(message);
    if (!parsed.success) throw firstIssue(parsed.error, ['messages', i]);
    return parsed.data;
  });

  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throw firstIssue(parsed.error, []);
  return { ...parsed.data, messages };
}

/** Features a request needs from the model (used for capability checks). */
export function requiredCapabilities(req: ChatRequest): { tools: boolean; vision: boolean; jsonMode: boolean } {
  const vision = req.messages.some(
    (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
  );
  const jsonMode = req.response_format?.type === 'json_object' || req.response_format?.type === 'json_schema';
  return { tools: (req.tools?.length ?? 0) > 0, vision, jsonMode };
}
