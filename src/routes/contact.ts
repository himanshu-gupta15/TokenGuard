/**
 * Enterprise "Contact sales" (Phase 11):
 *
 *   POST  /api/contact                         public, from the web app only (Origin check)
 *   GET   /api/super/contact-requests          super admin
 *   PATCH /api/super/contact-requests/:id      super admin: mark handled / new
 *
 * Abuse controls: per-IP limits per hour and per day that fail closed (no Redis, no form), and
 * a honeypot field: a filled `website` gets the normal answer but nothing is stored or sent.
 * The sender's IP is stored only as a salted hash.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { RateLimiter } from '../accounting/rateLimiter.js';
import type { AccountsStore, ContactRequest } from '../accounts/store.js';
import { ApiError, errors } from '../errors.js';
import type { Logger } from '../logger.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import type { Mailer } from '../notify/mailer.js';
import { contactRequestEmail } from '../notify/templates.js';
import type { AccountsKit } from './accounts.js';
import { parse } from './admin.js';

export const TEAM_SIZES = ['1-10', '11-50', '51-200', '201-1000', '1000+'] as const;
export const MONTHLY_REQUESTS = ['<100k', '100k-1M', '1M-10M', '10M-100M', '100M+'] as const;

export interface ContactRouteDeps {
  accounts: AccountsStore;
  rateLimiter: RateLimiter;
  mailer: Mailer | null;
  notifyEmail: string | null;
  webOrigin: string;
  perHour: number;
  perDay: number;
  logger: Logger;
}

const text = (max: number) => z.string().trim().min(1).max(max);
/** One line: no control characters (names and companies appear in email subjects). */
const hasControl = (s: string) => [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
const line = (max: number) => text(max).refine((s) => !hasControl(s), 'must be a single line');

export const contactBody = z.object({
  name: line(100),
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  company: line(200),
  team_size: z.enum(TEAM_SIZES),
  monthly_requests: z.enum(MONTHLY_REQUESTS),
  message: text(5000),
  /** Honeypot: hidden in the form; people leave it empty. */
  website: z.string().max(500).optional().default(''),
});

const requestJson = (r: ContactRequest) => ({
  id: r.id,
  name: r.name,
  email: r.email,
  company: r.company,
  team_size: r.teamSize,
  monthly_requests: r.monthlyRequests,
  message: r.message,
  status: r.status,
  created_at: r.createdAt.toISOString(),
});

export const contactIpHash = (ip: string) => createHash('sha256').update(`tokenguard-contact:${ip}`).digest('hex').slice(0, 32);

export function contactRoutes(deps: ContactRouteDeps) {
  return (kit: AccountsKit): void => {
    const limit = async (bucket: string, perWindow: number, windowMs: number) => {
      let decision;
      try {
        decision = await deps.rateLimiter.acquire(bucket, randomUUID(), 0, { rpm: perWindow, tpm: Number.MAX_SAFE_INTEGER, windowMs });
      } catch {
        throw errors.unavailable('The contact form is temporarily unavailable. Please try again later.', 'contact_unavailable');
      }
      if (!decision.allowed) {
        const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
        throw new ApiError(429, 'Too many messages from your network. Please try again later.', 'rate_limit_error', 'rate_limited', null, { 'retry-after': String(seconds) });
      }
    };

    kit.pub.post(
      '/api/contact',
      kit.csrf,
      asyncHandler(async (req, res) => {
        const ipHash = contactIpHash(req.ip ?? 'unknown');
        await limit(`contact:hour:${ipHash}`, deps.perHour, 3600_000);
        await limit(`contact:day:${ipHash}`, deps.perDay, 24 * 3600_000);
        const b = parse(contactBody, req.body);
        if (b.website.trim() !== '') {
          // A bot filled the hidden field: answer as usual, keep nothing.
          deps.logger.info('contact form honeypot triggered');
          res.status(201).json({ status: 'received' });
          return;
        }
        const saved = await deps.accounts.createContactRequest({
          name: b.name,
          email: b.email,
          company: b.company,
          teamSize: b.team_size,
          monthlyRequests: b.monthly_requests,
          message: b.message,
          ipHash,
        });
        if (deps.mailer && deps.notifyEmail) {
          await deps.mailer
            .send(contactRequestEmail(deps.notifyEmail, { ...b, teamSize: b.team_size, monthlyRequests: b.monthly_requests, id: saved.id, adminUrl: `${deps.webOrigin}/admin/contact` }))
            .catch((err: unknown) => deps.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'contact request email failed; it is stored'));
        }
        res.status(201).json({ status: 'received' });
      }),
    );

    kit.sup.get(
      '/api/super/contact-requests',
      asyncHandler(async (_req, res) => {
        res.set('cache-control', 'no-store').json({ object: 'list', data: (await deps.accounts.listContactRequests(200)).map(requestJson) });
      }),
    );

    kit.sup.patch(
      '/api/super/contact-requests/:requestId',
      asyncHandler(async (req, res) => {
        const body = parse(z.object({ status: z.enum(['new', 'handled']) }), req.body);
        const updated = await deps.accounts.setContactRequestStatus(req.params.requestId ?? '', body.status);
        if (!updated) throw errors.notFound('Contact request not found.', 'contact_request_not_found');
        await kit.audit(req, { tenantId: null, action: 'contact_request.status', targetType: 'contact_request', targetId: updated.id, metadata: { status: body.status } });
        res.json(requestJson(updated));
      }),
    );
  };
}
