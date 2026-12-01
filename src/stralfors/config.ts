import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { ConfigError } from './errors.ts';

export type Env = 'test' | 'prod';
export interface Profile {
  id: string;
  /** STRALFORS_PROFILE_<ID>_ENV, default STRALFORS_ENV: decides the base URL, the client write guard and the policy of every call on this profile */
  env: Env;
  baseUrl: string;
  country: string;
  agreements: { label?: string; id: string }[];
  clientId: string;
  clientSecret: string;
  cert: string;
  key: string;
  passphrase?: string;
  /** credential file paths, non-enumerable; the client re-reads them to pick up a rotated cert/key */
  files: { cert: string; key: string; passphrase?: string };
}
export interface Config {
  /** STRALFORS_ENV: the default env of a profile and the label of anything that has no profile */
  env: Env;
  /** the base URL of the default env */
  baseUrl: string;
  /** the distinct envs of the profiles, the default env first when a profile uses it */
  envs: Env[];
  allowWrite: boolean;
  prodValidateEnabled: boolean;
  timeoutMs: number;
  tokenRefreshMarginS: number;
  maxBodyBytes: number;
  certReloadS: number;
  profiles: Record<string, Profile>;
}

const BASE = { test: 'https://test.api.stralfors.com', prod: 'https://api.stralfors.com' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Hides everything from toString / JSON / inspect; secrets are additionally non-enumerable. */
const opaque = <T extends object>(o: T, label: string, secrets: string[] = []): T =>
  Object.defineProperties(o, {
    toString: { value: () => label },
    toJSON: { value: () => label },
    [inspect.custom]: { value: () => label },
    ...Object.fromEntries(secrets.map((k) => [k, { ...Object.getOwnPropertyDescriptor(o, k), enumerable: false }])),
  });

export function loadConfig(
  vars: Record<string, string | undefined>,
  fs: { readFileSync(path: string, enc: 'utf8'): string } = { readFileSync },
): Config {
  const need = (name: string) => {
    const v = vars[name];
    if (!v) throw new ConfigError(`missing ${name}`);
    return v;
  };
  const file = (name: string) => {
    let text: string;
    try {
      text = fs.readFileSync(need(name), 'utf8').trim();
    } catch (e) {
      throw e instanceof ConfigError ? e : new ConfigError(`cannot read file of ${name}`);
    }
    if (!text) throw new ConfigError(`file of ${name} is empty`);
    return text;
  };
  const num = (name: string, def: number) => {
    const v = vars[name];
    if (v === undefined) return def;
    if (!/^\d+$/.test(v) || Number(v) < 1) throw new ConfigError(`${name} must be a positive integer`);
    return Number(v);
  };
  // setInterval turns a delay above 2^31-1 ms into 1 ms, which would make every profile poll its files in a hot loop
  const certReloadS = () => {
    const n = num('STRALFORS_CERT_RELOAD_S', 60);
    if (n > 2_147_483) throw new ConfigError('STRALFORS_CERT_RELOAD_S must be at most 2147483');
    return n;
  };
  const bool = (name: string) => {
    const v = vars[name] ?? 'false';
    if (v !== 'true' && v !== 'false') throw new ConfigError(`${name} must be true or false`);
    return v === 'true';
  };

  const mode = need('STRALFORS_ENV');
  if (mode !== 'test' && mode !== 'prod') throw new ConfigError('STRALFORS_ENV must be test or prod');
  const allowWrite = bool('STRALFORS_ALLOW_WRITE');
  if (mode === 'prod' && allowWrite) throw new ConfigError('write is never allowed in prod (STRALFORS_ALLOW_WRITE)');

  const profiles: Record<string, Profile> = {};
  const seen = new Set<string>();
  for (const id of need('STRALFORS_PROFILES').split(',').map((s) => s.trim()).filter(Boolean)) {
    const P = `STRALFORS_PROFILE_${id.toUpperCase().replaceAll('-', '_')}`;
    // two ids that map to the same variable prefix (se / SE, a-b / a_b) would read the same files: refuse instead of silently overwriting
    if (seen.has(P)) throw new ConfigError('STRALFORS_PROFILES lists a profile id twice (ids are compared case-insensitively, with - and _ equal)');
    seen.add(P);
    const actionName = `${P}_ACTION_IDS`;
    const agreements = (vars[actionName] ?? '').split(',').map((e) => e.trim()).filter(Boolean).map((entry, i) => {
      const c = entry.indexOf(':');
      // Stryker disable next-line EqualityOperator: c === 0 gives label '' (original) or undefined (mutant); both mean no label
      const label = c < 0 ? undefined : entry.slice(0, c).trim();
      const id = entry.slice(c + 1).trim();
      if (!UUID.test(id)) throw new ConfigError(`${actionName}: invalid agreement id (entry ${i + 1})`);
      return label ? { label, id } : { id };
    });
    const labels = new Set<string>();
    for (const a of agreements) {
      if (a.label === undefined) continue;
      if (labels.has(a.label)) throw new ConfigError('duplicate agreement label in ACTION_IDS');
      labels.add(a.label);
    }
    const files: Profile['files'] = { cert: need(`${P}_CERT_FILE`), key: need(`${P}_KEY_FILE`) };
    if (vars[`${P}_KEY_PASSPHRASE_FILE`]) files.passphrase = need(`${P}_KEY_PASSPHRASE_FILE`);
    const envName = `${P}_ENV`;
    const env = vars[envName] ?? mode;
    if (env !== 'test' && env !== 'prod') throw new ConfigError(`${envName} must be test or prod`);
    const profile: Profile = {
      files, id, env, baseUrl: BASE[env], country: need(`${P}_COUNTRY`), agreements,
      clientId: file(`${P}_CLIENT_ID_FILE`), clientSecret: file(`${P}_CLIENT_SECRET_FILE`),
      cert: file(`${P}_CERT_FILE`), key: file(`${P}_KEY_FILE`),
    };
    if (vars[`${P}_KEY_PASSPHRASE_FILE`]) profile.passphrase = file(`${P}_KEY_PASSPHRASE_FILE`);
    profiles[id] = opaque(profile, `Profile(${id})`, ['files', 'clientId', 'clientSecret', 'cert', 'key', 'passphrase'].filter((k) => k in profile));
  }

  const used = new Set(Object.values(profiles).map((p) => p.env));
  // one process may hold TEST and PROD profiles (12-01); a PROD profile in it still forbids writes for all (ADR 0032)
  if (allowWrite && used.has('prod')) throw new ConfigError('write is never allowed in prod (STRALFORS_ALLOW_WRITE)');
  const envs = ([mode, mode === 'test' ? 'prod' : 'test'] as const).filter((e) => used.has(e));

  return opaque({
    env: mode, baseUrl: BASE[mode], envs, allowWrite, prodValidateEnabled: bool('STRALFORS_PROD_VALIDATE_ENABLED'),
    timeoutMs: num('STRALFORS_TIMEOUT_MS', 30000), tokenRefreshMarginS: num('STRALFORS_TOKEN_REFRESH_MARGIN_S', 300),
    maxBodyBytes: num('STRALFORS_MAX_BODY_BYTES', 8388608), certReloadS: certReloadS(), profiles,
  }, `Config(${mode})`);
}
