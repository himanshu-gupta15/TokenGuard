/**
 * Razorpay Subscriptions API (the calls billing needs) and webhook verification.
 *
 * - Basic auth with the key id and secret; the secret is never logged.
 * - RAZORPAY_API_URL points tests at an in-process mock: tests never call Razorpay.
 * - Webhooks: X-Razorpay-Signature is the hex HMAC-SHA256 of the raw request body with the
 *   webhook secret. It is checked with timingSafeEqual before the body is parsed.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { BillingEventInput, RazorpayPaymentEntity, RazorpaySubscriptionEntity } from './subscription.js';

export interface RazorpaySubscription {
  id: string;
  plan_id: string;
  status: string;
  short_url: string | null;
  current_end: number | null;
}

export interface RazorpayPlan {
  id: string;
  period: string;
  interval: number;
  amount: number;
  currency: string;
}

export class RazorpayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RazorpayError';
  }
}

export interface RazorpayApi {
  readonly keyId: string;
  createSubscription(input: { planId: string; totalCount: number; notes: Record<string, string> }): Promise<RazorpaySubscription>;
  fetchSubscription(id: string): Promise<RazorpaySubscription & { entity: RazorpaySubscriptionEntity }>;
  fetchPlan(planId: string): Promise<RazorpayPlan>;
  cancelSubscription(id: string, atCycleEnd: boolean): Promise<RazorpaySubscription>;
  /** Moves the subscription to another plan from the next cycle. */
  changePlanAtCycleEnd(id: string, planId: string): Promise<RazorpaySubscription>;
  cancelScheduledChanges(id: string): Promise<RazorpaySubscription>;
}

const subscriptionSchema = z.object({
  id: z.string().min(1).max(100),
  plan_id: z.string().min(1).max(100),
  status: z.string().min(1).max(40),
  short_url: z.string().nullish().transform((v) => v ?? null),
  current_start: z.number().int().nullish().transform((v) => v ?? null),
  current_end: z.number().int().nullish().transform((v) => v ?? null),
  ended_at: z.number().int().nullish().transform((v) => v ?? null),
  // Razorpay sends notes as an object, or [] when empty.
  notes: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).nullish().transform((n) => {
    if (!n || Array.isArray(n)) return {} as Record<string, string>;
    return Object.fromEntries(Object.entries(n).filter((e): e is [string, string] => typeof e[1] === 'string'));
  }),
});

const planSchema = z.object({
  id: z.string(),
  period: z.string(),
  interval: z.number().int(),
  item: z.object({ amount: z.number().int().nonnegative(), currency: z.string() }),
});

const errorSchema = z.object({ error: z.object({ code: z.string().optional(), description: z.string().optional() }).optional() });

export interface RazorpayClientOptions {
  keyId: string;
  keySecret: string;
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class RazorpayClient implements RazorpayApi {
  readonly keyId: string;
  private readonly auth: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: RazorpayClientOptions) {
    this.keyId = options.keyId;
    this.auth = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString('base64')}`;
    this.fetcher = options.fetch ?? fetch;
  }

  private async call(method: 'GET' | 'POST' | 'PATCH', path: string, body?: object): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetcher(`${this.options.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { authorization: this.auth, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (err) {
      throw new RazorpayError(0, 'network_error', err instanceof Error && err.name === 'TimeoutError' ? 'Razorpay did not answer in time.' : 'Razorpay is unreachable.');
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const parsed = errorSchema.safeParse(json);
      const e = parsed.success ? parsed.data.error : undefined;
      // Only Razorpay's own short code and description: never echo headers or our request.
      throw new RazorpayError(res.status, e?.code ?? `http_${res.status}`, (e?.description ?? `Razorpay answered ${res.status}.`).slice(0, 300));
    }
    return json;
  }

  private async subscription(method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) {
    const parsed = subscriptionSchema.safeParse(await this.call(method, path, body));
    if (!parsed.success) throw new RazorpayError(502, 'bad_response', 'Razorpay sent an unexpected subscription.');
    const s = parsed.data;
    return { id: s.id, plan_id: s.plan_id, status: s.status, short_url: s.short_url, current_end: s.current_end, entity: s };
  }

  createSubscription(input: { planId: string; totalCount: number; notes: Record<string, string> }): Promise<RazorpaySubscription> {
    return this.subscription('POST', '/subscriptions', { plan_id: input.planId, total_count: input.totalCount, customer_notify: 1, quantity: 1, notes: input.notes });
  }

  fetchSubscription(id: string) {
    return this.subscription('GET', `/subscriptions/${encodeURIComponent(id)}`);
  }

  async fetchPlan(planId: string): Promise<RazorpayPlan> {
    const parsed = planSchema.safeParse(await this.call('GET', `/plans/${encodeURIComponent(planId)}`));
    if (!parsed.success) throw new RazorpayError(502, 'bad_response', 'Razorpay sent an unexpected plan.');
    return { id: parsed.data.id, period: parsed.data.period, interval: parsed.data.interval, amount: parsed.data.item.amount, currency: parsed.data.item.currency };
  }

  cancelSubscription(id: string, atCycleEnd: boolean): Promise<RazorpaySubscription> {
    return this.subscription('POST', `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: atCycleEnd ? 1 : 0 });
  }

  changePlanAtCycleEnd(id: string, planId: string): Promise<RazorpaySubscription> {
    return this.subscription('PATCH', `/subscriptions/${encodeURIComponent(id)}`, { plan_id: planId, schedule_change_at: 'cycle_end', customer_notify: 1 });
  }

  cancelScheduledChanges(id: string): Promise<RazorpaySubscription> {
    return this.subscription('POST', `/subscriptions/${encodeURIComponent(id)}/cancel_scheduled_changes`);
  }

  /** Creates a plan (used by `npm run billing:plans`, never on the request path). */
  async createPlan(input: { period: 'monthly' | 'yearly'; amount: number; name: string; description: string }): Promise<RazorpayPlan> {
    const parsed = planSchema.safeParse(
      await this.call('POST', '/plans', { period: input.period, interval: 1, item: { name: input.name, amount: input.amount, currency: 'INR', description: input.description } }),
    );
    if (!parsed.success) throw new RazorpayError(502, 'bad_response', 'Razorpay sent an unexpected plan.');
    return { id: parsed.data.id, period: parsed.data.period, interval: parsed.data.interval, amount: parsed.data.item.amount, currency: parsed.data.item.currency };
  }
}

// ------------------------------------------------------------------ webhooks

/** Hex HMAC-SHA256 of the raw body: what Razorpay puts in X-Razorpay-Signature. */
export const webhookSignature = (rawBody: Buffer | string, secret: string): string => createHmac('sha256', secret).update(rawBody).digest('hex');

/** Constant-time check of X-Razorpay-Signature against the raw body. */
export function verifyWebhookSignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(webhookSignature(rawBody, secret), 'hex');
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const paymentSchema = z.object({
  id: z.string().min(1).max(100),
  amount: z.number().int().nonnegative(),
  currency: z.string().min(3).max(3),
  status: z.string().max(40),
  invoice_id: z.string().max(100).nullish().transform((v) => v ?? null),
  method: z.string().max(40).nullish().transform((v) => v ?? null),
  created_at: z.number().int(),
});

const envelopeSchema = z.object({
  entity: z.literal('event'),
  event: z.string().min(1).max(100),
  created_at: z.number().int().positive(),
  payload: z.record(z.string(), z.unknown()),
});

const subscriptionPayloadSchema = z.object({
  subscription: z.object({ entity: subscriptionSchema }),
  payment: z.object({ entity: paymentSchema }).optional(),
});

export type ParsedWebhook = { kind: 'subscription'; event: BillingEventInput } | { kind: 'ignored'; type: string };

/**
 * Parses a verified webhook body. Only subscription.* events change state; everything else
 * (payment.*, invoice.*, order.*) is acknowledged and ignored: the subscription events carry
 * the same information in the order that matters. Returns null for a body that is not an event.
 */
export function parseWebhook(body: unknown, eventId: string): ParsedWebhook | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) return null;
  const e = envelope.data;
  // Other events (payment.*, invoice.*) are acknowledged without being parsed further.
  if (!e.event.startsWith('subscription.')) return { kind: 'ignored', type: e.event };
  const payload = subscriptionPayloadSchema.safeParse(e.payload);
  if (!payload.success) return null;
  const sub = payload.data.subscription.entity;
  const subscription: RazorpaySubscriptionEntity = {
    id: sub.id,
    plan_id: sub.plan_id,
    status: sub.status,
    current_start: sub.current_start,
    current_end: sub.current_end,
    ended_at: sub.ended_at,
    notes: sub.notes,
  };
  const p = payload.data.payment?.entity;
  const payment: RazorpayPaymentEntity | null = p ? { id: p.id, amount: p.amount, currency: p.currency.toUpperCase(), status: p.status, invoice_id: p.invoice_id, method: p.method, created_at: p.created_at } : null;
  return { kind: 'subscription', event: { id: eventId, type: e.event, eventAt: new Date(e.created_at * 1000), subscription, payment } };
}
