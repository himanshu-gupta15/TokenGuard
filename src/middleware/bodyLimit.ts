import express, { type RequestHandler } from 'express';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express augmentation requires a namespace
  namespace Express {
    interface Request {
      /** The exact request bytes, kept only for RAW_BODY_PATHS (webhook signatures cover them). */
      rawBody?: Buffer;
    }
  }
}

/** Paths whose raw body is kept: signatures are computed over the bytes, not the parsed JSON. */
export const RAW_BODY_PATHS: ReadonlySet<string> = new Set(['/api/billing/razorpay/webhook']);

/**
 * JSON body parser with a size limit. Parse and size errors are turned into OpenAI-format
 * 400/413 responses by the error handler. `strict` rejects top-level primitives like `"x"`.
 */
export function jsonBody(limitBytes: number): RequestHandler {
  return express.json({
    limit: limitBytes,
    strict: true,
    type: ['application/json', 'application/*+json'],
    verify: (req, _res, buf) => {
      const r = req as express.Request;
      if (RAW_BODY_PATHS.has((r.originalUrl ?? r.url ?? '').split('?')[0] ?? '')) r.rawBody = Buffer.from(buf);
    },
  });
}
