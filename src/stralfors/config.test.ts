/*
 * R1 config. API under test (src/stralfors/config.ts):
 *   loadConfig(env: Record<string, string | undefined>, fs?: { readFileSync(path, 'utf8'): string }): Config
 *   Config { env: 'test'|'prod'; baseUrl: string; allowWrite: boolean; prodValidateEnabled: boolean;
 *            timeoutMs: number; tokenRefreshMarginS: number; maxBodyBytes: number;
 *            profiles: Record<string, Profile> }
 *   Profile { id: string; country: string; agreements: { label?: string; id: string }[];
 *             clientId; clientSecret; cert; key: string; passphrase?: string }
 *   - Secret props (clientId, clientSecret, cert, key, passphrase) are readable by name but NON-enumerable;
 *     Config/Profile have toString/toJSON/inspect.custom that never reveal them.
 *   - Env additions beyond R1: STRALFORS_PROD_VALIDATE_ENABLED=true|false (default false).
 *   - File contents are trimmed (trailing newline) before use.
 *   - Errors: ConfigError from errors.ts; message names the env variable (or entry position), never a value or a label.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from './config.ts';
import { ConfigError } from './errors.ts';
import { makeEnv } from '../../test/helpers/api.ts';
import { generatePki, type Pki } from '../../test/helpers/mtls.ts';

let pki: Pki;
beforeAll(() => void (pki = generatePki()));
afterAll(() => pki.cleanup());

const two = () => {
  const a = makeEnv(pki, { id: 'a' });
  const b = makeEnv(pki, { id: 'test-x' });
  const g1 = randomUUID();
  const g2 = randomUUID();
  const env: Record<string, string | undefined> = {
    ...a.env, ...b.env, STRALFORS_PROFILES: 'a,test-x',
    STRALFORS_PROFILE_TEST_X_ACTION_IDS: `billing:${g1},${g2}`,
  };
  return { a, b, env, g1, g2 };
};
const throwsConfig = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as ConfigError).kind).toBe('config');
    return e as ConfigError;
  }
  throw new Error('expected ConfigError');
};

describe('R1 configuration loading', () => {
  it('valid test config with two profiles', () => {
    const { a, b, env, g1, g2 } = two();
    const config = loadConfig(env);
    expect(config.env).toBe('test');
    expect(config.baseUrl).toBe('https://test.api.stralfors.com');
    expect(Object.keys(config.profiles)).toEqual(['a', 'test-x']);
    const pa = config.profiles['a']!;
    const pb = config.profiles['test-x']!;
    expect(pa.country).toBe('SE');
    expect(pa.agreements).toEqual([]);
    expect(pb.agreements).toEqual([{ label: 'billing', id: g1 }, { id: g2 }]);
    expect(pa.clientId).toBe(a.clientId);
    expect(pa.clientSecret).toBe(a.clientSecret);
    expect(pa.passphrase).toBe(a.passphrase);
    expect(pa.cert).toContain('BEGIN CERTIFICATE');
    expect(pa.key).toContain('ENCRYPTED PRIVATE KEY');
    expect(pb.clientSecret).toBe(b.clientSecret);
    for (const text of [String(config), JSON.stringify(config), inspect(config, { depth: null }), JSON.stringify(pa), inspect(pa, { depth: null })]) {
      for (const secret of [a.clientId, a.clientSecret, a.passphrase, b.clientSecret, pki.client.key.split('\n')[1]!]) {
        expect(text).not.toContain(secret);
      }
    }
  });

  it('defaults and overrides', () => {
    const { env } = two();
    const d = loadConfig(env);
    expect([d.timeoutMs, d.tokenRefreshMarginS, d.maxBodyBytes, d.allowWrite, d.prodValidateEnabled]).toEqual([30000, 300, 8388608, false, false]);
    const o = loadConfig({
      ...env, STRALFORS_TIMEOUT_MS: '200', STRALFORS_TOKEN_REFRESH_MARGIN_S: '60', STRALFORS_MAX_BODY_BYTES: '1024',
      STRALFORS_ALLOW_WRITE: 'true', STRALFORS_PROD_VALIDATE_ENABLED: 'true',
    });
    expect([o.timeoutMs, o.tokenRefreshMarginS, o.maxBodyBytes, o.allowWrite, o.prodValidateEnabled]).toEqual([200, 60, 1024, true, true]);
    const prod = loadConfig({ ...env, STRALFORS_ENV: 'prod' });
    expect(prod.env).toBe('prod');
    expect(prod.baseUrl).toBe('https://api.stralfors.com');
  });

  it('missing required variable', () => {
    const { a, env } = two();
    delete env['STRALFORS_PROFILE_A_CERT_FILE'];
    const e = throwsConfig(() => loadConfig(env));
    expect(e.message).toContain('STRALFORS_PROFILE_A_CERT_FILE');
    expect(e.message).not.toContain(a.clientSecret);
    expect(e.message).not.toContain(a.clientId);
    for (const name of ['STRALFORS_ENV', 'STRALFORS_PROFILES', 'STRALFORS_PROFILE_A_COUNTRY']) {
      const copy: Record<string, string | undefined> = { ...two().env };
      delete copy[name];
      expect(throwsConfig(() => loadConfig(copy)).message).toContain(name);
    }
  });

  it('unreadable or empty secret file', () => {
    const { a, env } = two();
    writeFileSync(env['STRALFORS_PROFILE_A_CLIENT_SECRET_FILE']!, '');
    const e = throwsConfig(() => loadConfig(env));
    expect(e.message).toContain('STRALFORS_PROFILE_A_CLIENT_SECRET_FILE');
    expect(e.message).not.toContain(a.clientId);
    const gone = two().env;
    gone['STRALFORS_PROFILE_A_CLIENT_ID_FILE'] = `${pki.dir}/does-not-exist`;
    expect(throwsConfig(() => loadConfig(gone)).message).toContain('STRALFORS_PROFILE_A_CLIENT_ID_FILE');
  });

  it('agreement ids must be uuids', () => {
    const { env } = two();
    env['STRALFORS_PROFILE_A_ACTION_IDS'] = 'billing:not-a-uuid';
    const e = throwsConfig(() => loadConfig(env));
    expect(e.message).toContain('ACTION_IDS');
    expect(e.message).toContain('entry 1');
    expect(e.message).not.toContain('billing');
    expect(e.message).not.toContain('not-a-uuid');
  });

  it('ACTION_IDS tolerates whitespace around entries, labels and ids', () => {
    const [g1, g2, g3] = [randomUUID(), randomUUID(), randomUUID()];
    const load = (v: string) => {
      const { env } = two();
      env['STRALFORS_PROFILE_A_ACTION_IDS'] = v;
      return loadConfig(env).profiles['a']!.agreements;
    };
    expect(load(`billing:${g1}, ${g2}`)).toEqual([{ label: 'billing', id: g1 }, { id: g2 }]);
    expect(load(` billing : ${g1} `)).toEqual([{ label: 'billing', id: g1 }]);
    expect(load(`  :${g3}`)).toEqual([{ id: g3 }]);
  });

  it('ACTION_IDS invalid id names the variable and entry position only, even with whitespace', () => {
    const { env } = two();
    env['STRALFORS_PROFILE_A_ACTION_IDS'] = ' billing : not-a-uuid ';
    const e = throwsConfig(() => loadConfig(env));
    expect(e.message).toContain('ACTION_IDS');
    expect(e.message).toContain('entry 1');
    expect(e.message).not.toContain('billing');
    expect(e.message).not.toContain('not-a-uuid');
  });

  it('duplicate agreement labels in one profile are refused with fixed text: no variable name, label or id', () => {
    const [g1, g2] = [randomUUID(), randomUUID()];
    const { env } = two();
    env['STRALFORS_PROFILE_A_ACTION_IDS'] = `billing:${g1}, billing:${g2}`;
    const e = throwsConfig(() => loadConfig(env));
    expect(e.message).toBe('duplicate agreement label in ACTION_IDS');
    expect(e.message).not.toContain('billing');
    expect(e.message).not.toContain(g1);
    expect(e.message).not.toContain(g2);
  });

  it('the same label in two different profiles, and unlabelled entries, are fine', () => {
    const [g1, g2, g3] = [randomUUID(), randomUUID(), randomUUID()];
    const { env } = two();
    env['STRALFORS_PROFILE_A_ACTION_IDS'] = `billing:${g1}, ${g2}, ${g3}`;
    expect(loadConfig(env).profiles['a']!.agreements).toHaveLength(3);
  });

  it.each([['a,A'], ['a,a'], ['a-b,a_b']])('duplicate profile ids %s are refused without printing paths', (ids) => {
    const { env } = two();
    env['STRALFORS_PROFILES'] = ids;
    // the first id of 'a-b,a_b' needs its own variables so the load reaches the second id
    for (const [k, v] of Object.entries({ ...env })) if (k.startsWith('STRALFORS_PROFILE_A_')) env[k.replace('STRALFORS_PROFILE_A_', 'STRALFORS_PROFILE_A_B_')] = v;
    const e = throwsConfig(() => loadConfig(env));
    expect(e.message).toContain('profile id twice');
    expect(e.message).not.toContain(pki.dir);
  });

  it('prod refuses write', () => {
    const { env } = two();
    const e = throwsConfig(() => loadConfig({ ...env, STRALFORS_ENV: 'prod', STRALFORS_ALLOW_WRITE: 'true' }));
    expect(e.message).toContain('write is never allowed in prod');
  });

  it('unknown env', () => {
    const { env } = two();
    const e = throwsConfig(() => loadConfig({ ...env, STRALFORS_ENV: 'staging' }));
    expect(e.message).toContain('test');
    expect(e.message).toContain('prod');
  });
  // 02-06 cert hot-swap seams
  it('certReloadS defaults to 60 and reads STRALFORS_CERT_RELOAD_S', () => {
    const { env } = two();
    expect(loadConfig(env).certReloadS).toBe(60);
    expect(loadConfig({ ...env, STRALFORS_CERT_RELOAD_S: '5' }).certReloadS).toBe(5);
  });

  it.each(['0', '-1', '1.5', 'abc', '', ' 5', '5s'])('STRALFORS_CERT_RELOAD_S=%j is rejected, naming only the variable', (v) => {
    const { env } = two();
    const e = throwsConfig(() => loadConfig({ ...env, STRALFORS_CERT_RELOAD_S: v }));
    expect(e.message).toBe('STRALFORS_CERT_RELOAD_S must be a positive integer');
  });

  it('STRALFORS_CERT_RELOAD_S above the timer limit is rejected, the limit itself is accepted', () => {
    const { env } = two();
    expect(loadConfig({ ...env, STRALFORS_CERT_RELOAD_S: '2147483' }).certReloadS).toBe(2147483);
    const e = throwsConfig(() => loadConfig({ ...env, STRALFORS_CERT_RELOAD_S: '2147484' }));
    expect(e.message).toBe('STRALFORS_CERT_RELOAD_S must be at most 2147483');
  });

  it('Profile keeps the credential file paths, non-enumerable and hidden from serialisation', () => {
    const { a, env } = two();
    const withPass = loadConfig(env).profiles['a']!;
    expect(withPass.files).toEqual({
      cert: env['STRALFORS_PROFILE_A_CERT_FILE'], key: env['STRALFORS_PROFILE_A_KEY_FILE'], passphrase: env['STRALFORS_PROFILE_A_KEY_PASSPHRASE_FILE'],
    });
    expect(Object.keys(withPass)).not.toContain('files');
    expect(JSON.stringify(withPass)).not.toContain(a.dir);
    expect(inspect(withPass, { depth: null })).not.toContain(a.dir);
    expect(String(withPass)).not.toContain(a.dir);
    delete env['STRALFORS_PROFILE_A_KEY_PASSPHRASE_FILE'];
    const without = loadConfig(env).profiles['a']!;
    expect(without.files).toEqual({ cert: env['STRALFORS_PROFILE_A_CERT_FILE'], key: env['STRALFORS_PROFILE_A_KEY_FILE'] });
    expect('passphrase' in without.files).toBe(false);
  });
});

// 12-01: one process, TEST and PROD profiles side by side
describe('per-profile env (12-01)', () => {
  const mixed = (extra: Record<string, string | undefined> = {}) => {
    const t = makeEnv(pki, { id: 'se' });
    const p = makeEnv(pki, { id: 'se-prod' });
    return { ...t.env, ...p.env, STRALFORS_PROFILES: 'se,se-prod', STRALFORS_PROFILE_SE_PROD_ENV: 'prod', ...extra };
  };

  it('a profile without its own ENV takes STRALFORS_ENV; a config without any is unchanged', () => {
    const { env } = two();
    const c = loadConfig(env);
    expect(Object.values(c.profiles).map((p) => [p.env, p.baseUrl])).toEqual([['test', 'https://test.api.stralfors.com'], ['test', 'https://test.api.stralfors.com']]);
    expect(c.envs).toEqual(['test']);
    const prod = loadConfig({ ...env, STRALFORS_ENV: 'prod' });
    expect(Object.values(prod.profiles).map((p) => [p.env, p.baseUrl])).toEqual([['prod', 'https://api.stralfors.com'], ['prod', 'https://api.stralfors.com']]);
    expect(prod.envs).toEqual(['prod']);
  });

  it('each profile carries its env and base url; the default env stays on the config and comes first in envs', () => {
    const c = loadConfig(mixed());
    expect([c.env, c.baseUrl]).toEqual(['test', 'https://test.api.stralfors.com']);
    expect([c.profiles['se']!.env, c.profiles['se']!.baseUrl]).toEqual(['test', 'https://test.api.stralfors.com']);
    expect([c.profiles['se-prod']!.env, c.profiles['se-prod']!.baseUrl]).toEqual(['prod', 'https://api.stralfors.com']);
    expect(c.envs).toEqual(['test', 'prod']);
    expect(Object.keys(c.profiles['se-prod']!)).toEqual(expect.arrayContaining(['env', 'baseUrl']));
    const flipped = loadConfig(mixed({ STRALFORS_ENV: 'prod', STRALFORS_PROFILE_SE_ENV: 'test', STRALFORS_PROFILE_SE_PROD_ENV: undefined }));
    expect(flipped.envs).toEqual(['prod', 'test']);
    expect(flipped.profiles['se']!.env).toBe('test');
    expect(flipped.profiles['se-prod']!.env).toBe('prod');
  });

  it('envs lists only the envs some profile uses', () => {
    const c = loadConfig(mixed({ STRALFORS_PROFILE_SE_ENV: 'prod' }));
    expect(c.env).toBe('test');
    expect(c.envs).toEqual(['prod']);
  });

  it.each(['staging', 'TEST', 'Prod', '', ' test'])('a per-profile ENV of %j is refused, naming the variable only', (v) => {
    const e = throwsConfig(() => loadConfig(mixed({ STRALFORS_PROFILE_SE_PROD_ENV: v })));
    expect(e.message).toBe('STRALFORS_PROFILE_SE_PROD_ENV must be test or prod');
  });

  it('write is refused when any profile is prod', () => {
    const e = throwsConfig(() => loadConfig(mixed({ STRALFORS_ALLOW_WRITE: 'true' })));
    expect(e.message).toContain('write is never allowed in prod');
    expect(loadConfig(mixed({ STRALFORS_ALLOW_WRITE: 'true', STRALFORS_PROFILE_SE_PROD_ENV: 'test' })).allowWrite).toBe(true);
  });

  it('STRALFORS_ENV=prod still refuses write, even when every profile is overridden to test', () => {
    const e = throwsConfig(() => loadConfig(mixed({ STRALFORS_ENV: 'prod', STRALFORS_ALLOW_WRITE: 'true', STRALFORS_PROFILE_SE_ENV: 'test', STRALFORS_PROFILE_SE_PROD_ENV: 'test' })));
    expect(e.message).toContain('write is never allowed in prod');
  });
});
