import express, { type RequestHandler } from 'express';

/**
 * JSON body parser with a size limit. Parse and size errors are turned into OpenAI-format
 * 400/413 responses by the error handler. `strict` rejects top-level primitives like `"x"`.
 */
export function jsonBody(limitBytes: number): RequestHandler {
  return express.json({ limit: limitBytes, strict: true, type: ['application/json', 'application/*+json'] });
}
