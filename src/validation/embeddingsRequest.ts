/** POST /v1/embeddings request body (OpenAI shape). Unknown fields pass through to the provider. */
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { firstIssue } from './chatRequest.js';

/** OpenAI's limits: at most 2048 inputs per request. */
export const MAX_EMBEDDING_INPUTS = 2048;

const tokens = z.array(z.number().int().nonnegative()).min(1);

const schema = z.looseObject({
  model: z.string().min(1).max(256),
  input: z.union([
    z.string().min(1),
    z.array(z.string().min(1)).min(1).max(MAX_EMBEDDING_INPUTS),
    tokens,
    z.array(tokens).min(1).max(MAX_EMBEDDING_INPUTS),
  ]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.number().int().positive().max(65_536).optional(),
  user: z.string().max(256).optional(),
});

export type EmbeddingsRequest = z.infer<typeof schema>;

export function parseEmbeddingsRequest(body: unknown): EmbeddingsRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ApiError(400, 'The request body must be a JSON object.', 'invalid_request_error', 'invalid_request', '');
  }
  if ((body as Record<string, unknown>).input === undefined) {
    throw new ApiError(400, "Missing required parameter: 'input'.", 'invalid_request_error', 'missing_required_parameter', 'input');
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.path[0] === 'input' && issue.code === 'invalid_union') {
      throw new ApiError(
        400,
        `Invalid 'input': expected a non-empty string, an array of up to ${MAX_EMBEDDING_INPUTS} non-empty strings, or token arrays.`,
        'invalid_request_error',
        'invalid_request',
        'input',
      );
    }
    throw firstIssue(parsed.error, []);
  }
  return parsed.data;
}

/** The inputs as text, or null when they are token arrays. */
export function textInputs(request: EmbeddingsRequest): string[] | null {
  const { input } = request;
  if (typeof input === 'string') return [input];
  if (input.every((i): i is string => typeof i === 'string')) return input;
  return null;
}
