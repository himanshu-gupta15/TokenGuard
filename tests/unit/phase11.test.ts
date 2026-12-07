/**
 * Phase 11 pieces without HTTP: custom PII detectors (RE2, names, session placeholders and
 * stream restore), the detector cache (fails closed), background jobs and the retention job,
 * retention + spend rollups in the memory usage store, and the Resend mailer.
 */
import { describe, expect, it } from 'vitest';
import type { UsageEvent } from '../../src/accounting/usageEvent.js';
import { DAY_MS } from '../../src/billing/plans.js';
import { retentionCutoff } from '../../src/db/clickhouse.js';
import { MemoryUsageStore } from '../../src/db/memoryUsage.js';
import { MemoryJobLock, runRetention, Scheduler } from '../../src/jobs/scheduler.js';
import { MailerError, MemoryMailer, ResendMailer } from '../../src/notify/mailer.js';
import { contactRequestEmail, downgradedEmail, inviteEmail, paymentFailedEmail } from '../../src/notify/templates.js';
import { compileDetectors, compilePattern, MAX_PATTERN_LENGTH, nameKey, normalizeName, testDetector, type CustomPiiDetector } from '../../src/pii/custom.js';
import { CustomDetectorCache } from '../../src/pii/customCache.js';
import { PII_TYPES, type PiiType } from '../../src/pii/detectors.js';
import { PiiSession } from '../../src/pii/session.js';
import { StreamRestorer } from '../../src/pii/streamRestorer.js';
import { captureLogger } from '../helpers/app.js';

const ALL = new Set<PiiType>(PII_TYPES);
const NOW = Date.UTC(2026, 11, 7, 12);

const detector = (name: string, pattern: string, p: Partial<CustomPiiDetector> = {}): CustomPiiDetector => ({
  id: name,
  tenantId: 't',
  name,
  pattern,
  caseInsensitive: false,
  shouldMatch: [],
  shouldNotMatch: [],
  enabled: true,
  createdAt: new Date(NOW),
  updatedAt: new Date(NOW),
  ...p,
});

describe('custom detectors: RE2', () => {
  it('compiles linear-time patterns and rejects what RE2 cannot run', () => {
    expect(compilePattern('EMP-\\d{5}', false).ok).toBe(true);
    for (const bad of ['(?=x)y', '(?<!x)y', '(a)\\1', '(', '', 'x*', '(?:)|a', 'a'.repeat(MAX_PATTERN_LENGTH + 1)]) {
      expect(compilePattern(bad, false), bad).toMatchObject({ ok: false });
    }
  });

  it('a catastrophic-backtracking pattern runs in linear time', () => {
    const c = compilePattern('(a+)+$', false);
    if (!c.ok) throw new Error('should compile');
    const t0 = performance.now();
    expect(testDetector({ pattern: '(a+)+$', caseInsensitive: false, shouldMatch: [], shouldNotMatch: [`${'a'.repeat(100_000)}!`] }).examples[0]?.ok).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('names: normalised to UPPER_SNAKE; uniqueness ignores underscores', () => {
    expect(normalizeName('  employee id ')).toBe('EMPLOYEE_ID');
    expect(normalizeName('emp--id__2')).toBe('EMP_ID_2');
    expect(nameKey('EMP_ID')).toBe(nameKey('EMPID'));
  });

  it('testDetector: case-insensitive flag, positions, pass/fail', () => {
    const r = testDetector({ pattern: 'acme-\\d+', caseInsensitive: true, shouldMatch: ['ID ACME-42 here'], shouldNotMatch: ['acme-x'] });
    expect(r).toMatchObject({ valid: true, passed: true, examples: [{ matches: [{ start: 3, end: 10 }] }, { matched: false }] });
    expect(testDetector({ pattern: 'acme-\\d+', caseInsensitive: false, shouldMatch: ['ACME-42'], shouldNotMatch: [] }).passed).toBe(false);
    expect(testDetector({ pattern: 'x', caseInsensitive: false, shouldMatch: [], shouldNotMatch: [] }).passed).toBe(false);
  });

  it('compileDetectors: enabled only, oldest first, skips patterns that no longer compile', () => {
    const list = compileDetectors([
      detector('NEW', 'b', { createdAt: new Date(NOW + 1) }),
      detector('OFF', 'c', { enabled: false }),
      detector('OLD', 'a', { createdAt: new Date(NOW - 1) }),
      detector('BROKEN', '(?=x)'),
    ]);
    expect(list.map((d) => d.name)).toEqual(['OLD', 'NEW']);
  });
});

describe('custom detectors in a PII session', () => {
  const custom = compileDetectors([detector('EMP_ID', 'EMP-\\d{5}'), detector('PROJECT', 'PRJ[A-Z]{3}', { createdAt: new Date(NOW + 1) })]);

  it('redacts after built-ins, numbers per value, restores', () => {
    const s = new PiiSession(ALL, custom);
    const text = 'EMP-12345 on PRJABC mailed a@b.example; EMP-12345 again, EMP-54321 too';
    const red = s.redact(text);
    expect(red).toBe('[[PII_CUSTOM_EMP_ID_1]] on [[PII_CUSTOM_PROJECT_1]] mailed [[PII_EMAIL_1]]; [[PII_CUSTOM_EMP_ID_1]] again, [[PII_CUSTOM_EMP_ID_2]] too');
    expect(s.restore(red)).toBe(text);
    expect(s.counts).toMatchObject({ CUSTOM_EMP_ID: 3, CUSTOM_PROJECT: 1, EMAIL: 1 });
    expect(s.countsForUsage()).toEqual({ custom: 4, email: 1 });
  });

  it('restores the variations models write back', () => {
    const s = new PiiSession(ALL, custom);
    s.redact('EMP-12345');
    for (const v of ['[[PII_CUSTOM_EMP_ID_1]]', '[PII_CUSTOM_EMP_ID_1]', 'pii custom emp id 1', 'PII-CUSTOM-EMPID-1', '[[ PII_CUSTOM_EMP_ID_1 ]]']) {
      expect(s.restore(`x ${v} y`), v).toBe('x EMP-12345 y');
    }
    // Unknown numbers or types stay as written.
    expect(s.restore('[[PII_CUSTOM_EMP_ID_9]] [[PII_CUSTOM_OTHER_1]]')).toBe('[[PII_CUSTOM_EMP_ID_9]] [[PII_CUSTOM_OTHER_1]]');
  });

  it('a custom match overlapping a built-in one is dropped; the older custom detector wins', () => {
    const overlapping = compileDetectors([detector('WIDE', '[a-z]+@[a-z.]+'), detector('LATER', 'EMP-\\d+', { createdAt: new Date(NOW + 1) }), detector('EARLY', 'EMP-\\d{2}', { createdAt: new Date(NOW - 1) })]);
    const s = new PiiSession(ALL, overlapping);
    expect(s.redact('x@y.example EMP-12345')).toBe('[[PII_EMAIL_1]] [[PII_CUSTOM_EARLY_1]]345');
  });

  it('a custom type named like a built-in does not confuse restore', () => {
    const s = new PiiSession(ALL, compileDetectors([detector('EMAIL', 'TKT-\\d+')]));
    const red = s.redact('TKT-9 from a@b.example');
    expect(red).toBe('[[PII_CUSTOM_EMAIL_1]] from [[PII_EMAIL_1]]');
    expect(s.restore(red)).toBe('TKT-9 from a@b.example');
  });

  it('works with built-ins switched off', () => {
    const s = new PiiSession(new Set(), custom);
    expect(s.active).toBe(true);
    expect(s.redact('a@b.example EMP-11111')).toBe('a@b.example [[PII_CUSTOM_EMP_ID_1]]');
  });

  it('stream restore: a long custom placeholder split at every point', () => {
    const s = new PiiSession(ALL, compileDetectors([detector('A_VERY_LONG_DETECTOR_NAME_32CHR', 'SECRET-\\d+')]));
    const red = s.redact('value SECRET-777 end');
    expect(red).toContain('[[PII_CUSTOM_A_VERY_LONG_DETECTOR_NAME_32CHR_1]]');
    for (let i = 1; i < red.length; i++) {
      const r = new StreamRestorer(s);
      expect(r.push(red.slice(0, i)) + r.push(red.slice(i)) + r.flush(), `split at ${i}`).toBe('value SECRET-777 end');
    }
  });
});

describe('CustomDetectorCache', () => {
  it('caches, invalidates, refreshes after the TTL', async () => {
    let t = NOW;
    let loads = 0;
    let list = [detector('A', 'a+b')];
    const cache = new CustomDetectorCache(async () => (loads++, list), 30_000, () => t);
    expect((await cache.get('t')).map((d) => d.name)).toEqual(['A']);
    await cache.get('t');
    expect(loads).toBe(1);
    list = [detector('B', 'b+c')];
    cache.invalidate('t');
    expect((await cache.get('t')).map((d) => d.name)).toEqual(['B']);
    t += 30_001;
    await cache.get('t');
    expect(loads).toBe(3);
  });

  it('fails closed with nothing cached; serves the last known list on a later failure', async () => {
    let t = NOW;
    let fail = true;
    const cache = new CustomDetectorCache(async () => {
      if (fail) throw new Error('db down');
      return [detector('A', 'a+b')];
    }, 1000, () => t);
    await expect(cache.get('t')).rejects.toThrow('db down');
    fail = false;
    await cache.get('t');
    fail = true;
    t += 5000;
    expect((await cache.get('t')).map((d) => d.name)).toEqual(['A']);
  });

  it('bounds its size', async () => {
    const cache = new CustomDetectorCache(async () => [], 30_000, () => NOW, 2);
    for (const id of ['a', 'b', 'c']) await cache.get(id);
    const entries = (cache as unknown as { entries: Map<string, unknown> }).entries;
    expect([...entries.keys()]).toEqual(['b', 'c']);
  });
});

// ------------------------------------------------------------------ jobs and retention

describe('scheduler', () => {
  it('runs each job once per interval across instances; a failure is logged and retried later', async () => {
    const { logger, lines } = captureLogger();
    let t = NOW;
    const lock = new MemoryJobLock(() => t);
    let runs = 0;
    let fail = true;
    const job = { name: 'j', intervalMs: 3600_000, run: async () => {
      runs++;
      if (fail) throw new Error('boom');
      return { ok: true };
    } };
    const a = new Scheduler([job], lock, logger);
    const b = new Scheduler([job], lock, logger);
    expect(await a.tick()).toEqual([]);
    expect(await b.tick()).toEqual([]);
    expect(runs).toBe(1);
    expect(lines().some((l) => l.includes('job failed'))).toBe(true);
    fail = false;
    t += 3600_001;
    expect(await b.tick()).toEqual(['j']);
    expect(await a.tick()).toEqual([]);
    expect(runs).toBe(2);
  });

  it('a lock outage skips the tick instead of running everywhere', async () => {
    const { logger } = captureLogger();
    let runs = 0;
    const s = new Scheduler([{ name: 'j', intervalMs: 1000, run: async () => runs++ }], { claim: async () => Promise.reject(new Error('redis down')) }, logger);
    expect(await s.tick()).toEqual([]);
    expect(runs).toBe(0);
  });
});

const event = (tenant: string, key: string, ts: number, cost: number): UsageEvent =>
  ({ request_id: `${tenant}-${ts}-${Math.random()}`, tenant_id: tenant, key_id: key, timestamp: new Date(ts).toISOString(), cost_usd: cost }) as unknown as UsageEvent;

describe('usage retention', () => {
  it('cutoff is whole UTC days', () => {
    expect(new Date(retentionCutoff(NOW, 7)).toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(new Date(retentionCutoff(Date.UTC(2026, 11, 7, 0, 0, 1), 0)).toISOString()).toBe('2026-12-07T00:00:00.000Z');
  });

  it('deletes per org retention, rolls spend up first, so budgets still see the whole month', async () => {
    const usage = new MemoryUsageStore();
    usage.events.push(
      event('free', 'k1', NOW - 10 * DAY_MS, 1),
      event('free', 'k1', NOW - 10 * DAY_MS + 1000, 2),
      event('free', 'k1', NOW - 2 * DAY_MS, 4),
      event('team', 'k2', NOW - 10 * DAY_MS, 8),
      event('team', 'k2', NOW - 100 * DAY_MS, 16),
    );
    const monthStart = Date.UTC(2026, 10, 1);
    const before = await usage.spendMicros('tenant', 'free', NOW - 20 * DAY_MS, NOW + 1);
    const tenants = {
      listTenants: async () => [
        { id: 'free', billingPlan: 'free', planOverride: null, retentionKeepDays: null, retentionKeepUntil: null },
        { id: 'team', billingPlan: 'team', planOverride: null, retentionKeepDays: null, retentionKeepUntil: null },
      ],
    } as unknown as Parameters<typeof runRetention>[0];
    expect(await runRetention(tenants, usage, NOW)).toEqual({ orgs: 2, overrides: 1 });
    expect(usage.events.map((e) => e.cost_usd).sort((a, b) => a - b)).toEqual([4, 8]);
    expect(await usage.spendMicros('tenant', 'free', NOW - 20 * DAY_MS, NOW + 1)).toBe(before);
    expect(await usage.spendMicros('key', 'k1', monthStart, NOW + 1)).toBe(7_000_000);
    // A second run changes nothing (rollups are not doubled).
    await runRetention(tenants, usage, NOW);
    expect(await usage.spendMicros('tenant', 'free', NOW - 20 * DAY_MS, NOW + 1)).toBe(7_000_000);
    expect(usage.rollups.size).toBe(2);
  });

  it('the warning period keeps the old retention', async () => {
    const usage = new MemoryUsageStore();
    usage.events.push(event('down', 'k', NOW - 30 * DAY_MS, 1));
    const until = new Date(NOW + DAY_MS);
    const tenants = { listTenants: async () => [{ id: 'down', billingPlan: 'free', planOverride: null, retentionKeepDays: 90, retentionKeepUntil: until }] } as unknown as Parameters<typeof runRetention>[0];
    await runRetention(tenants, usage, NOW);
    expect(usage.events).toHaveLength(1);
    await runRetention(tenants, usage, until.getTime());
    expect(usage.events).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ email

describe('mailer', () => {
  it('Resend: posts the message with the API key; errors never include the key', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = new ResendMailer({ apiKey: 're_secret_123', from: 'TokenGuard <no-reply@tg.example>', baseUrl: 'https://resend.test/', fetch: async (url, init) => (calls.push({ url: String(url), init: init ?? {} }), new Response('{"id":"1"}')) });
    await ok.send({ to: 'a@b.example', subject: 'S', text: 'T', tag: 'invite', replyTo: 'r@b.example' });
    expect(calls[0]?.url).toBe('https://resend.test/emails');
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer re_secret_123');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ from: 'TokenGuard <no-reply@tg.example>', to: ['a@b.example'], subject: 'S', text: 'T', tags: [{ name: 'type', value: 'invite' }], reply_to: 'r@b.example' });

    const refused = new ResendMailer({ apiKey: 're_secret_123', from: 'x@tg.example', baseUrl: 'https://resend.test', fetch: async () => new Response('{"message":"domain not verified"}', { status: 403 }) });
    const err = await refused.send({ to: 'a@b.example', subject: 'S', text: 'T', tag: 't' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailerError);
    expect(String((err as Error).message)).toContain('domain not verified');
    expect(String((err as Error).message)).not.toContain('re_secret_123');

    const down = new ResendMailer({ apiKey: 'k', from: 'x@tg.example', baseUrl: 'https://resend.test', fetch: async () => Promise.reject(new Error('ECONNREFUSED')) });
    await expect(down.send({ to: 'a@b.example', subject: 'S', text: 'T', tag: 't' })).rejects.toThrow('unreachable');
  });

  it('MemoryMailer keeps messages and can fail', async () => {
    const m = new MemoryMailer();
    await m.send({ to: 'a', subject: 's', text: 't', tag: 'x' });
    expect(m.byTag('x')).toHaveLength(1);
    m.failing = true;
    await expect(m.send({ to: 'a', subject: 's', text: 't', tag: 'x' })).rejects.toThrow();
  });

  it('templates keep user text out of headers and say what happens next', () => {
    const contact = contactRequestEmail('sales@tg.example', { name: 'A\nB', email: 'a@b.example', company: 'Co\r\nBcc: x', teamSize: '1-10', monthlyRequests: '<100k', message: 'm', id: 'id1', adminUrl: 'https://app/admin/contact' });
    expect(contact.subject).not.toMatch(/[\r\n]/);
    expect(contact.replyTo).toBe('a@b.example');
    const failed = paymentFailedEmail('o@x.example', { orgName: 'Acme', graceUntil: new Date(NOW), billingUrl: 'https://app/b' });
    expect(failed.text).toContain('https://app/b');
    expect(failed.text).toContain('2026');
    const down = downgradedEmail('o@x.example', { orgName: 'Acme', from: 'team', to: 'free', retentionDays: 7, retentionStartsAt: new Date(NOW + 7 * DAY_MS), billingUrl: 'https://app/b' });
    expect(down.subject).toContain('Free');
    expect(down.text).toMatch(/nothing (is|was|has been) deleted|kept/i);
    expect(inviteEmail('i@x.example', { orgName: 'Acme', role: 'ADMIN', link: 'https://app/invite#token=x', invitedBy: 'Owner' }).text).toContain('https://app/invite#token=x');
  });
});
