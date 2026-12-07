/**
 * In-process stand-in for the Razorpay Subscriptions API (tests and `npm run dev:memory`).
 * Nothing here talks to Razorpay. It also plays Razorpay's side of a payment: the
 * /__mock routes move a subscription along and POST signed webhooks to the gateway, the same
 * shape Razorpay sends.
 */
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { webhookSignature } from './razorpay.js';

export interface MockPlan {
  id: string;
  period: 'monthly' | 'yearly';
  amount: number;
}

export interface MockSubscription {
  id: string;
  entity: 'subscription';
  plan_id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  notes: Record<string, string>;
  short_url: string;
  total_count: number;
  paid_count: number;
  has_scheduled_changes: boolean;
  scheduled_plan_id: string | null;
  cancel_at_cycle_end: boolean;
}

export interface MockRazorpayOptions {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  plans: MockPlan[];
  /** Where /__mock routes deliver webhooks (the gateway's /api/billing/razorpay/webhook). */
  webhookUrl?: string;
  now?: () => number;
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

const id = (prefix: string) => `${prefix}_${randomBytes(7).toString('hex')}`;
const PERIOD_SECONDS = { monthly: 30 * 86_400, yearly: 365 * 86_400 };

export class MockRazorpay {
  readonly app: Express;
  readonly subscriptions = new Map<string, MockSubscription>();
  readonly calls: RecordedCall[] = [];
  /** Make the next N API calls fail with this status (e.g. 500, or 400 for UPI plan changes). */
  failNext: { count: number; status: number; code: string; /** Only calls whose path matches. */ path?: RegExp } | null = null;
  /** Replaces the HTTP delivery to `webhookUrl` (tests post the webhook in-process). */
  deliverHook: ((e: { body: string; signature: string; eventId: string }) => Promise<void>) | null = null;
  private eventSeq = 0;

  constructor(private readonly options: MockRazorpayOptions) {
    const app = express();
    app.use(express.json());
    const now = () => Math.floor((options.now ?? Date.now)() / 1000);

    app.use((req, res, next) => {
      if (req.path.startsWith('/__mock')) return next();
      this.calls.push({ method: req.method, path: req.path, body: req.body });
      const expected = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString('base64')}`;
      if (req.headers.authorization !== expected) return void res.status(401).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
      if (this.failNext && this.failNext.count > 0 && (!this.failNext.path || this.failNext.path.test(req.path))) {
        this.failNext.count--;
        return void res.status(this.failNext.status).json({ error: { code: this.failNext.code, description: 'Mock failure' } });
      }
      next();
    });

    const plan = (planId: string) => options.plans.find((p) => p.id === planId);
    const sub = (subId: string | undefined) => (subId ? this.subscriptions.get(subId) : undefined);
    const notFound = (res: express.Response) => res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } });

    app.get('/plans/:id', (req, res) => {
      const p = plan(req.params.id);
      if (!p) return void notFound(res);
      res.json({ id: p.id, entity: 'plan', period: p.period, interval: 1, item: { name: 'TokenGuard Team', amount: p.amount, currency: 'INR' } });
    });

    app.post('/plans', (req, res) => {
      const body = req.body as { period?: string; interval?: number; item?: { name?: string; amount?: number; currency?: string } };
      if ((body.period !== 'monthly' && body.period !== 'yearly') || body.interval !== 1 || !Number.isInteger(body.item?.amount) || body.item?.currency !== 'INR') {
        return void res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Invalid plan' } });
      }
      const p: MockPlan = { id: id('plan'), period: body.period, amount: body.item.amount as number };
      options.plans.push(p);
      res.json({ id: p.id, entity: 'plan', period: p.period, interval: 1, item: { name: body.item.name ?? '', amount: p.amount, currency: 'INR' } });
    });

    app.post('/subscriptions', (req, res) => {
      const body = req.body as { plan_id?: string; total_count?: number; notes?: Record<string, string> };
      if (!body.plan_id || !plan(body.plan_id)) return void notFound(res);
      const s: MockSubscription = {
        id: id('sub'),
        entity: 'subscription',
        plan_id: body.plan_id,
        status: 'created',
        current_start: null,
        current_end: null,
        ended_at: null,
        notes: body.notes ?? {},
        short_url: 'https://rzp.io/mock',
        total_count: body.total_count ?? 12,
        paid_count: 0,
        has_scheduled_changes: false,
        scheduled_plan_id: null,
        cancel_at_cycle_end: false,
      };
      this.subscriptions.set(s.id, s);
      res.json(s);
    });

    app.get('/subscriptions/:id', (req, res) => {
      const s = sub(req.params.id);
      if (!s) return void notFound(res);
      res.json(s);
    });

    app.post('/subscriptions/:id/cancel', (req, res) => {
      const s = sub(req.params.id);
      if (!s) return void notFound(res);
      if (['cancelled', 'completed', 'expired'].includes(s.status)) return void res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Subscription is not cancellable in cancelled status.' } });
      const atEnd = (req.body as { cancel_at_cycle_end?: number }).cancel_at_cycle_end === 1;
      if (atEnd) s.cancel_at_cycle_end = true;
      else {
        s.status = 'cancelled';
        s.ended_at = now();
      }
      res.json(s);
    });

    app.patch('/subscriptions/:id', (req, res) => {
      const s = sub(req.params.id);
      const body = req.body as { plan_id?: string; schedule_change_at?: string };
      if (!s || !body.plan_id || !plan(body.plan_id)) return void notFound(res);
      if (s.status !== 'active') return void res.status(400).json({ error: { code: 'BAD_REQUEST_ERROR', description: 'Subscription is not in active state.' } });
      s.has_scheduled_changes = true;
      s.scheduled_plan_id = body.plan_id;
      res.json(s);
    });

    app.post('/subscriptions/:id/cancel_scheduled_changes', (req, res) => {
      const s = sub(req.params.id);
      if (!s) return void notFound(res);
      s.has_scheduled_changes = false;
      s.scheduled_plan_id = null;
      res.json(s);
    });

    // ---- Razorpay's side of a payment (development / e2e only)
    app.post('/__mock/subscriptions/:id/:action', (req, res) => {
      const s = sub(req.params.id);
      if (!s) return void notFound(res);
      const action = req.params.action;
      void (async () => {
        if (action === 'pay') await this.pay(s.id);
        else if (action === 'fail') await this.fail(s.id);
        else if (action === 'renew') await this.renew(s.id);
        else return void res.status(404).json({ error: 'unknown action' });
        res.json(this.subscriptions.get(s.id));
      })().catch((err: unknown) => res.status(500).json({ error: err instanceof Error ? err.message : String(err) }));
    });
    this.app = app;
  }

  private nowSeconds(): number {
    return Math.floor((this.options.now ?? Date.now)() / 1000);
  }

  /** A webhook body as Razorpay sends it, with its signature and event id. */
  event(type: string, s: MockSubscription, payment?: { id: string; amount: number; status: string }, createdAt?: number): { body: string; signature: string; eventId: string } {
    const created = createdAt ?? this.nowSeconds();
    const payload: Record<string, unknown> = { subscription: { entity: { ...s } } };
    if (payment) {
      payload.payment = {
        entity: { id: payment.id, entity: 'payment', amount: payment.amount, currency: 'INR', status: payment.status, invoice_id: id('inv'), method: 'card', created_at: created },
      };
    }
    const body = JSON.stringify({ entity: 'event', account_id: 'acc_mock', event: type, contains: Object.keys(payload), payload, created_at: created });
    return { body, signature: webhookSignature(body, this.options.webhookSecret), eventId: `evt_${(++this.eventSeq).toString().padStart(6, '0')}_${randomBytes(4).toString('hex')}` };
  }

  private async deliver(e: { body: string; signature: string; eventId: string }): Promise<void> {
    if (this.deliverHook) return this.deliverHook(e);
    if (!this.options.webhookUrl) return;
    await fetch(this.options.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': e.signature, 'x-razorpay-event-id': e.eventId }, body: e.body });
  }

  private periodOf(s: MockSubscription): number {
    const p = this.options.plans.find((x) => x.id === s.plan_id);
    return PERIOD_SECONDS[p?.period ?? 'monthly'];
  }

  /** First payment: authenticated → activated → charged. */
  async pay(subId: string): Promise<void> {
    const s = this.subscriptions.get(subId);
    if (!s) return;
    const t = this.nowSeconds();
    s.status = 'authenticated';
    await this.deliver(this.event('subscription.authenticated', s));
    s.status = 'active';
    s.current_start = t;
    s.current_end = t + this.periodOf(s);
    s.paid_count++;
    await this.deliver(this.event('subscription.activated', s));
    const amount = this.options.plans.find((p) => p.id === s.plan_id)?.amount ?? 0;
    await this.deliver(this.event('subscription.charged', s, { id: id('pay'), amount, status: 'captured' }));
  }

  /** A renewal: applies a scheduled plan change, then charges the next period. */
  async renew(subId: string): Promise<void> {
    const s = this.subscriptions.get(subId);
    if (!s) return;
    if (s.cancel_at_cycle_end) {
      s.status = 'cancelled';
      s.ended_at = s.current_end;
      await this.deliver(this.event('subscription.cancelled', s));
      return;
    }
    if (s.scheduled_plan_id) {
      s.plan_id = s.scheduled_plan_id;
      s.scheduled_plan_id = null;
      s.has_scheduled_changes = false;
    }
    const start = s.current_end ?? this.nowSeconds();
    s.status = 'active';
    s.current_start = start;
    s.current_end = start + this.periodOf(s);
    s.paid_count++;
    const amount = this.options.plans.find((p) => p.id === s.plan_id)?.amount ?? 0;
    await this.deliver(this.event('subscription.charged', s, { id: id('pay'), amount, status: 'captured' }));
  }

  /** A failed renewal: pending (Razorpay retries), as after a declined card. */
  async fail(subId: string): Promise<void> {
    const s = this.subscriptions.get(subId);
    if (!s) return;
    s.status = 'pending';
    await this.deliver(this.event('subscription.pending', s));
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<{ url: string; close: () => Promise<void> }> {
    const server: Server = await new Promise((resolve) => {
      const srv = this.app.listen(port, host, () => resolve(srv));
    });
    const { port: actual } = server.address() as AddressInfo;
    return {
      url: `http://${host}:${actual}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }
}
