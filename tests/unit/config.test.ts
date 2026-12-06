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

  it('parses booleans strictly ("false" is false)', () => {
    expect(loadConfig({ ...TEST_ENV, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    expect(loadConfig({ ...TEST_ENV, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(configError({ ...TEST_ENV, TRUST_PROXY: 'maybe' }).issues[0]).toMatch(/^TRUST_PROXY:/);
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
});
