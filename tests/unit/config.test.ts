import { describe, expect, it } from 'vitest';
import { ConfigError, decodeMasterKey, loadConfig, parseByteSize } from '../../src/config.js';
import { TEST_ENV } from '../helpers/app.js';

function configError(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('expected loadConfig to throw');
}

describe('config', () => {
  it('loads a valid environment with defaults', () => {
    const config = loadConfig(TEST_ENV);
    expect(config.PORT).toBe(8080);
    expect(config.BODY_LIMIT).toBe(2 * 1024 * 1024);
    expect(config.CORS_ORIGINS).toEqual([]);
    expect(config.READY_CRITICAL_COMPONENTS).toEqual(['postgres']);
    expect(config.MASTER_KEY).toHaveLength(32);
    expect(config.DEBUG_LOG_PROMPTS).toBe(false);
  });

  it('parses TRUST_PROXY as off, a hop count or proxy addresses', () => {
    const trust = (v: string) => loadConfig({ ...TEST_ENV, TRUST_PROXY: v }).TRUST_PROXY;
    expect(trust('false')).toBe(false);
    expect(trust('0')).toBe(false);
    expect(trust('true')).toBe(true);
    expect(trust('1')).toBe(1);
    expect(trust('2')).toBe(2);
    expect(trust('10.0.0.0/8, 192.168.1.4, loopback')).toEqual(['10.0.0.0/8', '192.168.1.4', 'loopback']);
    expect(trust('fd00::/8')).toEqual(['fd00::/8']);
    for (const bad of ['maybe', '10.0.0.0/33', '300.1.1.1', '1.2.3.4/8/9', 'fd00::/129', '-1', '100']) {
      expect(configError({ ...TEST_ENV, TRUST_PROXY: bad }).issues[0], bad).toMatch(/^TRUST_PROXY:/);
    }
    expect(loadConfig(TEST_ENV).TRUST_PROXY).toBe(false);
  });

  it('refuses settings in production that let clients choose their IP or origin', () => {
    const prod = { ...TEST_ENV, NODE_ENV: 'production' };
    expect(configError({ ...prod, TRUST_PROXY: 'true' }).issues).toEqual([expect.stringMatching(/^TRUST_PROXY:/)]);
    expect(loadConfig({ ...prod, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
    expect(configError({ ...prod, CORS_ORIGINS: 'http://app.example.com' }).issues[0]).toMatch(/^CORS_ORIGINS:.*https/);
    expect(configError({ ...prod, CORS_ORIGINS: '*' }).issues[0]).toMatch(/^CORS_ORIGINS:/);
    expect(loadConfig({ ...prod, CORS_ORIGINS: 'https://app.example.com' }).CORS_ORIGINS).toEqual(['https://app.example.com']);
    expect(configError({ ...prod, WEB_ORIGINS: 'http://localhost:3000' }).issues[0]).toMatch(/^WEB_ORIGINS:/);
    // Development keeps plain http for localhost.
    expect(loadConfig({ ...TEST_ENV, WEB_ORIGINS: 'http://localhost:3000' }).WEB_ORIGINS).toEqual(['http://localhost:3000']);
  });

  it('needs WEB_PROXY_SECRET in production when the web app or the demo is on', () => {
    const prod = { ...TEST_ENV, NODE_ENV: 'production', WEB_ORIGINS: 'https://app.example.com', FIREBASE_SERVICE_ACCOUNT_JSON: '{}' };
    expect(configError({ ...prod, FIREBASE_PROJECT_ID: 'tokenguard-prod' }).issues).toEqual([expect.stringMatching(/^WEB_PROXY_SECRET:/)]);
    expect(configError({ ...prod, DEMO_MODE: 'true' }).issues).toEqual([expect.stringMatching(/^WEB_PROXY_SECRET:/)]);
    expect(loadConfig({ ...prod, FIREBASE_PROJECT_ID: 'tokenguard-prod', WEB_PROXY_SECRET: 'p'.repeat(32) }).WEB_PROXY_SECRET).toBe('p'.repeat(32));
    // The API-key gateway alone does not need it.
    expect(loadConfig(prod).WEB_PROXY_SECRET).toBeUndefined();
    expect(loadConfig({ ...TEST_ENV, FIREBASE_PROJECT_ID: 'demo-x', WEB_ORIGINS: 'http://localhost:3000' }).WEB_PROXY_SECRET).toBeUndefined();
  });

  it('parses lists and sizes', () => {
    const config = loadConfig({
      ...TEST_ENV,
      CORS_ORIGINS: 'https://a.example, https://b.example,',
      BODY_LIMIT: '512kb',
      READY_CRITICAL_COMPONENTS: 'postgres,redis',
    });
    expect(config.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
    expect(config.BODY_LIMIT).toBe(512 * 1024);
    expect(config.READY_CRITICAL_COMPONENTS).toEqual(['postgres', 'redis']);
  });

  it('fails fast and lists every problem', () => {
    const err = configError({ PORT: '99999', BODY_LIMIT: 'huge' });
    const names = err.issues.map((i) => i.split(':')[0]);
    expect(names).toEqual(
      expect.arrayContaining(['PORT', 'BODY_LIMIT', 'REDIS_URL', 'DATABASE_URL', 'ADMIN_TOKEN', 'MASTER_KEY']),
    );
    expect(err.issues).toContain('REDIS_URL: is required');
  });

  it('rejects wrong URL schemes and unknown ready components', () => {
    expect(configError({ ...TEST_ENV, REDIS_URL: 'http://localhost:6379' }).issues[0]).toMatch(/^REDIS_URL/);
    expect(configError({ ...TEST_ENV, READY_CRITICAL_COMPONENTS: 'mysql' }).issues[0]).toMatch(
      /^READY_CRITICAL_COMPONENTS/,
    );
  });

  it('rejects weak secrets without echoing their values', () => {
    const err = configError({ ...TEST_ENV, ADMIN_TOKEN: 'short-secret-value', MASTER_KEY: 'not-a-real-key-value' });
    expect(err.message).toMatch(/ADMIN_TOKEN/);
    expect(err.message).toMatch(/MASTER_KEY/);
    expect(err.message).not.toContain('short-secret-value');
    expect(err.message).not.toContain('not-a-real-key-value');
  });

  it('decodes master keys in hex and base64 only when 32 bytes', () => {
    expect(decodeMasterKey('ab'.repeat(32))).toHaveLength(32);
    expect(decodeMasterKey(Buffer.alloc(32, 7).toString('base64'))).toHaveLength(32);
    expect(decodeMasterKey('ab'.repeat(16))).toBeNull();
    expect(decodeMasterKey(Buffer.alloc(16).toString('base64'))).toBeNull();
  });

  it('parses byte sizes', () => {
    expect(parseByteSize('2mb')).toBe(2097152);
    expect(parseByteSize('1.5KB')).toBe(1536);
    expect(parseByteSize('100')).toBe(100);
    expect(parseByteSize('lots')).toBeNull();
  });

  describe('phase 11: billing, email, SSO', () => {
    const rzp = {
      FIREBASE_PROJECT_ID: 'demo-x',
      WEB_ORIGINS: 'https://app.example',
      RAZORPAY_KEY_ID: 'rzp_test_abcdef123',
      RAZORPAY_KEY_SECRET: 'test-secret',
      RAZORPAY_WEBHOOK_SECRET: 'test-whsec',
      RAZORPAY_PLAN_TEAM_MONTHLY: 'plan_monthly01',
      RAZORPAY_PLAN_TEAM_YEARLY: 'plan_yearly001',
    };

    it('defaults: Team prices in paise, billing off, SSO off, jobs on', () => {
      const c = loadConfig(TEST_ENV);
      expect(c).toMatchObject({ PLAN_TEAM_MONTHLY_PAISE: 149_900, PLAN_TEAM_YEARLY_PAISE: 1_499_000, SSO_ENABLED: false, JOBS_ENABLED: true, RAZORPAY_LIVE_MODE: false });
      expect(c.RAZORPAY_KEY_ID).toBeUndefined();
      expect(loadConfig({ ...TEST_ENV, PLAN_TEAM_MONTHLY_PAISE: '199900' }).PLAN_TEAM_MONTHLY_PAISE).toBe(199_900);
      expect(configError({ ...TEST_ENV, PLAN_TEAM_MONTHLY_PAISE: '1499.5' }).issues.join()).toContain('PLAN_TEAM_MONTHLY_PAISE');
    });

    it('Razorpay settings are all or nothing, with distinct plans and accounts on', () => {
      expect(loadConfig({ ...TEST_ENV, ...rzp }).RAZORPAY_KEY_ID).toBe('rzp_test_abcdef123');
      expect(configError({ ...TEST_ENV, ...rzp, RAZORPAY_WEBHOOK_SECRET: undefined }).issues.join()).toContain('RAZORPAY_WEBHOOK_SECRET: is required');
      expect(configError({ ...TEST_ENV, ...rzp, RAZORPAY_PLAN_TEAM_YEARLY: 'plan_monthly01' }).issues.join()).toContain('must differ');
      expect(configError({ ...TEST_ENV, ...rzp, FIREBASE_PROJECT_ID: undefined }).issues.join()).toContain('FIREBASE_PROJECT_ID');
      expect(configError({ ...TEST_ENV, ...rzp, RAZORPAY_KEY_ID: 'pk_test_123456' }).issues.join()).toContain('RAZORPAY_KEY_ID');
    });

    it('live keys need RAZORPAY_LIVE_MODE=true, and live mode needs live keys; secrets are not echoed', () => {
      const err = configError({ ...TEST_ENV, ...rzp, RAZORPAY_KEY_ID: 'rzp_live_abcdef123' });
      expect(err.issues.join()).toContain('RAZORPAY_LIVE_MODE=true');
      expect(err.message).not.toContain('test-secret');
      expect(loadConfig({ ...TEST_ENV, ...rzp, RAZORPAY_KEY_ID: 'rzp_live_abcdef123', RAZORPAY_LIVE_MODE: 'true' }).RAZORPAY_LIVE_MODE).toBe(true);
      expect(configError({ ...TEST_ENV, ...rzp, RAZORPAY_LIVE_MODE: 'true' }).issues.join()).toContain('needs a live RAZORPAY_KEY_ID');
    });

    it('Resend needs a sender; SSO needs accounts; GSTIN is checked', () => {
      expect(configError({ ...TEST_ENV, RESEND_API_KEY: 're_testtesttest' }).issues.join()).toContain('EMAIL_FROM');
      expect(loadConfig({ ...TEST_ENV, RESEND_API_KEY: 're_testtesttest', EMAIL_FROM: 'TG <a@b.example>' }).EMAIL_FROM).toBe('TG <a@b.example>');
      expect(configError({ ...TEST_ENV, SSO_ENABLED: 'true' }).issues.join()).toContain('FIREBASE_PROJECT_ID');
      expect(configError({ ...TEST_ENV, BILLING_GSTIN: '12345' }).issues.join()).toContain('GSTIN');
      expect(loadConfig({ ...TEST_ENV, BILLING_GSTIN: '29ABCDE1234F1Z5' }).BILLING_GSTIN).toBe('29ABCDE1234F1Z5');
    });
  });
});
