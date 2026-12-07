import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ApiError, errors } from '../errors.js';

/** Shape of the errors raised by body-parser (express.json). */
interface BodyParserError extends Error {
  type: string;
  status?: number;
  limit?: number;
}

function isBodyParserError(err: unknown): err is BodyParserError {
  return err instanceof Error && typeof (err as Partial<BodyParserError>).type === 'string';
}

/** Converts any thrown value into an ApiError that is safe to return. Unknown errors never leak details. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (isBodyParserError(err)) {
    switch (err.type) {
      case 'entity.parse.failed':
        return errors.badRequest(
          'We could not parse the JSON body of your request. Make sure it is valid JSON.',
          'invalid_json',
        );
      case 'entity.too.large':
        return new ApiError(
          413,
          `Request body is too large. The maximum size is ${err.limit ?? 'limited'} bytes.`,
          'invalid_request_error',
          'request_too_large',
        );
      case 'encoding.unsupported':
      case 'charset.unsupported':
        return new ApiError(415, 'Unsupported request encoding or charset.', 'invalid_request_error', 'unsupported_encoding');
      case 'request.aborted':
        return errors.badRequest('The request was aborted while the body was being read.', 'request_aborted');
      case 'request.size.invalid':
        return errors.badRequest('Request size did not match Content-Length.', 'invalid_content_length');
    }
  }
  return errors.internal();
}

/** Handles errors; unexpected ones (5xx that are not deliberate ApiErrors) also go to `report`. */
export function errorHandlerWith(report?: (err: unknown, req: Parameters<ErrorRequestHandler>[1]) => void): ErrorRequestHandler {
  return (err, req, res, next) => handle(err, req, res, next, report);
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => handle(err, req, res, next, undefined);

function handle(err: unknown, req: Parameters<ErrorRequestHandler>[1], res: Parameters<ErrorRequestHandler>[2], _next: unknown, report: ((err: unknown, req: Parameters<ErrorRequestHandler>[1]) => void) | undefined): void {
  const apiError = toApiError(err);
  if (apiError.status >= 500) {
    req.log.error({ err }, 'request failed');
    // A deliberate 503 (a datastore or provider is down) is an outage, not a bug: logs and /ready cover it.
    if (report && !(err instanceof ApiError && apiError.status !== 500)) {
      try {
        report(err, req);
      } catch {
        // Reporting must never break the response.
      }
    }
  } else {
    req.log.debug({ code: apiError.code }, 'request rejected');
  }

  if (res.headersSent) {
    // Too late for a JSON error (e.g. mid-stream). Streaming routes send their own error event;
    // here we only make sure the connection is not left hanging.
    res.end();
    return;
  }
  for (const [name, value] of Object.entries(apiError.headers)) res.setHeader(name, value);
  res.status(apiError.status).json(apiError.toBody());
}

/** Unknown routes return an OpenAI-style 404 instead of Express's HTML page. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(errors.notFound(`Invalid URL (${req.method} ${req.path})`, 'unknown_url'));
};
