/*
 * 12-01: one server process with TEST and PROD profiles. SDK client against buildMcp with fake clients that count every upstream call.
 * The profile a call uses decides its env: policy, visibility, whoami, audit / metric / span labels. Synthetic ids only.
 */
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import type { Env, Principal } from '../auth/index.ts';
import { ERAS, connect, handlerFetch, principal, sink, toAuth } from '../../test/helpers/server.ts';
import { memTelemetry } from '../../test/helpers/telemetry.ts';
import { createRulesCache } from './rules-cache.ts';
import { buildMcp } from './mcp.ts';
import { createChannelLookup } from './lookup-tool.ts';
import { createExtendedChannelLookup } from './extended-lookup-tool.ts';
import { resolveProfile } from './profile.ts';
import { callTool, type ToolDef } from './tools.ts';
import { createValidateInvoice } from './validate-tool.ts';
import { createWhoami } from './whoami.ts';

const CORR = '3f2b8c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const LOOKUP = { channels: ['Kivra'], candidates: ['CANARY-cand-1'] };
const EXT = { candidates: [{ referenceId: 'ref-a', kivraRecipient: { ssn: 'CANARY-SSN' } }] };

type P = { id: string; country: string; env: Env };
const MIXED: P[] = [{ id: 'se', country: 'SE', env: 'test' }, { id: 'se-prod', country: 'SE', env: 'prod' }];

function world(profiles: P[] = MIXED, defaultEnv: Env = 'test') {
  const calls: string[] = [];
  const fake = (id: string) => ({
    channelLookup: async () => (calls.push(`${id} channelLookup`), { correlationId: 'corr-1' }),
    channelLookupResult: async () => (calls.push(`${id} channelLookupResult`), { results: [{ channel: 'Kivra', matchedCandidates: ['CANARY-cand-1'], error: null }] }),
    extendedLookup: async () => (calls.push(`${id} extendedLookup`), { correlationId: CORR }),
    extendedLookupResult: async () => (calls.push(`${id} extendedLookupResult`), { candidates: [{ referenceId: 'ref-a', availableInChannels: ['Kivra'], notAvailableInChannels: [] }], channelErrors: [] }),
  });
  const clients = new Map(profiles.map((p) => [p.id, fake(p.id)] as const));
  // a read tool with a profile argument: allowed in both envs, so it shows the default choice when TEST and PROD both fit
  const readP: ToolDef = {
    spec: { name: 'read_p', access: 'read' }, title: 't', description: 'd', inputSchema: z.object({ profile: z.string().min(1).optional() }), outputSchema: z.object({ profile: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (a) => ({ profile: resolveProfile(clients, (a as { profile?: string }).profile).profile }),
  };
  const tools = [createWhoami(profiles, defaultEnv), createChannelLookup({ clients: clients as never }), createExtendedChannelLookup({ clients: clients as never }), readP];
  const s = sink();
  const m = memTelemetry();
  const envs = [defaultEnv, defaultEnv === 'test' ? 'prod' : 'test'].filter((e) => profiles.some((p) => p.env === e)) as Env[];
  const factory = buildMcp({ env: defaultEnv, envs, profiles: profiles.map(({ id, env }) => ({ id, env })), allowWrite: false, prodValidateEnabled: false, audit: s.audit, tools, telemetry: m.t, knowledge: { docs: [] } });
  const as = async (p: Principal, era: (typeof ERAS)[number] = 'modern') => {
    const c = await connect(era, handlerFetch(factory, toAuth(p)).fetch);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await c.callTool({ name, arguments: args });
      return { r, text: (r.content as { text: string }[])[0]?.text, line: s.lines().at(-1)! };
    };
    return { c, call, tools: async () => (await c.listTools()).tools.map((t) => t.name) };
  };
  return { as, calls, s, m };
}

const dev2 = principal('dev', ['test', 'prod']);
const devTest = principal('dev', ['test']);
const qa2 = principal('qa', ['test', 'prod']);
const devProd = principal('dev', ['prod']);
const pm2 = principal('pm', ['test', 'prod']);
const pmTest = principal('pm', ['test']);

describe.each(ERAS)('mixed server over the SDK (%s era)', (era) => {
  it.each([['dev', dev2], ['pm', pm2]] as const)('a %s with [test, prod] sees both lookups and both profiles in whoami with their env; env stays the default', async (_n, p) => {
    const w = world();
    const u = await w.as(p, era);
    expect(await u.tools()).toEqual(['whoami', 'channel_lookup', 'extended_channel_lookup', 'read_p']);
    const { r } = await u.call('whoami', {});
    expect(r.structuredContent).toMatchObject({ env: 'test', profiles: [{ id: 'se', country: 'SE', env: 'test' }, { id: 'se-prod', country: 'SE', env: 'prod' }] });
  });

  it.each([['dev [test]', 'env', devTest], ['pm [test]', 'env', pmTest], ['qa [test, prod]', 'role', qa2]] as const)('%s sees no extended lookup and no PROD profile; naming one answers unknown profile, audit denied/%s, no upstream call', async (_n, reason, p) => {
    const w = world();
    const u = await w.as(p, era);
    expect(await u.tools()).toEqual(['whoami', 'channel_lookup', 'read_p']);
    expect((await u.call('whoami', {})).r.structuredContent).toMatchObject({ profiles: [{ id: 'se', country: 'SE', env: 'test' }] });
    for (const [tool, args] of [['channel_lookup', LOOKUP], ['read_p', {}]] as const) {
      const { r, text, line } = await u.call(tool, { ...args, profile: 'se-prod' });
      expect(r.isError).toBe(true);
      expect(text).toBe('unknown profile');
      expect(line).toMatchObject({ tool, env: 'prod', outcome: 'denied', reason });
    }
    // an unknown name gives the same text: the caller cannot tell a PROD profile from no profile
    const unknown = await u.call('channel_lookup', { ...LOOKUP, profile: 'zz' });
    expect(unknown.text).toBe('unknown profile');
    expect(unknown.line).toMatchObject({ env: 'test', outcome: 'error', reason: 'bad_input' });
    expect(w.calls).toEqual([]);
  });

  it('channel_lookup on the PROD profile is denied lookup; extended lookup on the TEST profile is denied extendedLookup; nothing reaches upstream', async () => {
    const w = world();
    const u = await w.as(dev2, era);
    const a = await u.call('channel_lookup', { ...LOOKUP, profile: 'se-prod' });
    expect([a.text, a.line.env, a.line.outcome, a.line.reason]).toEqual(['not allowed: lookup', 'prod', 'denied', 'lookup']);
    const b = await u.call('extended_channel_lookup', { ...EXT, profile: 'se' });
    expect([b.text, b.line.env, b.line.outcome, b.line.reason]).toEqual(['not allowed: extendedLookup', 'test', 'denied', 'extendedLookup']);
    expect(w.calls).toEqual([]);
  });

  it('each call runs on its own profile and is labelled with that profile env (audit, metric, span)', async () => {
    const w = world();
    const u = await w.as(dev2, era);
    const e = await u.call('extended_channel_lookup', { ...EXT, profile: 'se-prod' });
    expect(e.r.structuredContent).toMatchObject({ profile: 'se-prod', status: 'ready' });
    expect(e.line).toMatchObject({ tool: 'extended_channel_lookup', env: 'prod', outcome: 'allowed' });
    const l = await u.call('channel_lookup', { ...LOOKUP, profile: 'se' });
    expect(l.r.structuredContent).toMatchObject({ profile: 'se' });
    expect(l.line).toMatchObject({ tool: 'channel_lookup', env: 'test', outcome: 'allowed' });
    expect(w.calls).toEqual(['se-prod extendedLookup', 'se-prod extendedLookupResult', 'se channelLookup', 'se channelLookupResult']);
    const series = (await w.m.series('mcp.tool.calls')).map((x) => [x.attributes['tool'], x.attributes['env']]);
    expect(series).toEqual(expect.arrayContaining([['extended_channel_lookup', 'prod'], ['channel_lookup', 'test']]));
    expect(w.m.byName('mcp.tool extended_channel_lookup')[0]!.attributes['env']).toBe('prod');
    expect(w.m.byName('mcp.tool channel_lookup')[0]!.attributes['env']).toBe('test');
  });

  it('no profile named: the only profile that allows the tool for the caller is used', async () => {
    const w = world();
    const u = await w.as(dev2, era);
    expect((await u.call('channel_lookup', LOOKUP)).r.structuredContent).toMatchObject({ profile: 'se' });
    const e = await u.call('extended_channel_lookup', EXT);
    expect(e.r.structuredContent).toMatchObject({ profile: 'se-prod' });
    expect(e.line.env).toBe('prod');
    const q = await (await w.as(qa2, era)).call('read_p', {});
    expect(q.r.structuredContent).toEqual({ profile: 'se' }); // qa reaches only the TEST profile
    expect(q.line.env).toBe('test');
  });

  it('no profile named and TEST and PROD both fit: profile is required, never PROD silently', async () => {
    const w = world();
    const { text, line } = await (await w.as(dev2, era)).call('read_p', {});
    expect(text).toBe('profile is required');
    expect(line).toMatchObject({ env: 'test', outcome: 'error', reason: 'bad_input' });
    const many = world([{ id: 'se', country: 'SE', env: 'test' }, { id: 'no', country: 'NO', env: 'test' }, { id: 'se-prod', country: 'SE', env: 'prod' }]);
    const u = await many.as(dev2, era);
    expect((await u.call('channel_lookup', LOOKUP)).text).toBe('profile is required');
    expect((await u.call('extended_channel_lookup', EXT)).r.structuredContent).toMatchObject({ profile: 'se-prod' });
    expect(many.calls).toEqual(['se-prod extendedLookup', 'se-prod extendedLookupResult']);
  });

  it('no profile named and two PROD profiles fit a PROD-only tool: profile is required, not a TEST-env denial', async () => {
    const w = world([{ id: 'se', country: 'SE', env: 'test' }, { id: 'se-prod', country: 'SE', env: 'prod' }, { id: 'no-prod', country: 'NO', env: 'prod' }]);
    const { text, line } = await (await w.as(dev2, era)).call('extended_channel_lookup', EXT);
    expect(text).toBe('profile is required');
    expect(line).toMatchObject({ tool: 'extended_channel_lookup', env: 'prod', outcome: 'error', reason: 'bad_input' });
    expect(w.calls).toEqual([]);
  });

  it('invalid input is labelled with the env of a known named profile, else the default env', async () => {
    const w = world();
    const u = await w.as(dev2, era);
    await u.c.callTool({ name: 'channel_lookup', arguments: { channels: [], candidates: [], profile: 'se-prod' } }).catch(() => undefined);
    await u.c.callTool({ name: 'channel_lookup', arguments: { channels: [], candidates: [], profile: 'zz' } }).catch(() => undefined);
    await u.c.callTool({ name: 'channel_lookup', arguments: { channels: [] } }).catch(() => undefined);
    expect(w.s.lines().map((l) => [l.reason, l.env])).toEqual([['invalid_input', 'prod'], ['invalid_input', 'test'], ['invalid_input', 'test']]);
    expect(JSON.stringify(w.s.lines())).not.toContain('zz');
  });

  it('a profile-less tool is labelled with the first served env the caller passes', async () => {
    const w = world();
    const { r, line } = await (await w.as(devProd, era)).call('whoami', {});
    expect(r.structuredContent).toMatchObject({ env: 'test', profiles: [{ id: 'se-prod', env: 'prod' }] });
    expect(line.env).toBe('prod');
  });

  it('resources and prompts are offered when a plain read passes in a served env and audited with that env', async () => {
    const w = world();
    const prodOnly = await w.as(devProd, era);
    await prodOnly.c.getPrompt({ name: 'prepare_validation', arguments: { channel: 'EDI' } });
    await prodOnly.c.readResource({ uri: 'knowledge://index' });
    const testOnly = await w.as(devTest, era);
    await testOnly.c.getPrompt({ name: 'prepare_validation', arguments: { channel: 'EDI' } });
    expect(w.s.lines().map((l) => [l.tool, l.env])).toEqual([['prompt:get', 'prod'], ['resource:read', 'prod'], ['prompt:get', 'test']]);
    const qa = await w.as(principal('qa', ['prod']), era); // role refused on prod, no test: nothing passes
    expect((await qa.c.listPrompts().catch(() => ({ prompts: [] }))).prompts).toEqual([]);
  });
});

describe('PROD-only server unchanged: a PROD profile under STRALFORS_ENV=prod', () => {
  it('whoami env is prod, the PROD profile is listed, channel_lookup is hidden', async () => {
    const w = world([{ id: 'se-prod', country: 'SE', env: 'prod' }], 'prod');
    const u = await w.as(dev2);
    expect(await u.tools()).toEqual(['whoami', 'extended_channel_lookup', 'read_p']);
    expect((await u.call('whoami', {})).r.structuredContent).toMatchObject({ env: 'prod', profiles: [{ id: 'se-prod', env: 'prod' }] });
  });
});

describe('direct callTool without a profile list keeps the single-env path', () => {
  it('a principal outside the only env is denied with the env text, even when naming a profile', async () => {
    const s = sink();
    const tool = createChannelLookup({ clients: new Map() });
    const r = await callTool(tool, { ...LOOKUP, profile: 'x' }, principal('qa', ['prod']), { env: 'test', allowWrite: false, prodValidateEnabled: false, audit: s.audit });
    expect((r.content as { text: string }[])[0]!.text).toBe('not allowed: env');
  });
  it('a mixed registry: a caller who reaches no served env keeps the env text for a named profile', async () => {
    const s = sink();
    const tool = createChannelLookup({ clients: new Map() });
    const r = await callTool(tool, { ...LOOKUP, profile: 'se' }, principal('qa', ['prod']), { env: 'test', envs: ['test', 'prod'], profiles: MIXED, allowWrite: false, prodValidateEnabled: false, audit: s.audit });
    expect((r.content as { text: string }[])[0]!.text).toBe('not allowed: env');
    expect(s.lines()[0]).toMatchObject({ env: 'test', outcome: 'denied', reason: 'env' });
  });
});

describe('profile choice edge cases (12-01)', () => {
  it('served envs default to the default env: profiles without envs still hide an unreachable PROD profile', async () => {
    const s = sink();
    const r = await callTool(createChannelLookup({ clients: new Map() }), { ...LOOKUP, profile: 'se-prod' }, devTest, { env: 'test', profiles: MIXED, allowWrite: false, prodValidateEnabled: false, audit: s.audit });
    expect((r.content as { text: string }[])[0]!.text).toBe('unknown profile');
    expect(s.lines()[0]).toMatchObject({ env: 'prod', outcome: 'denied', reason: 'env' });
  });
  it('a call without arguments still runs (no profile to read)', async () => {
    const s = sink();
    const r = await callTool(createWhoami(MIXED, 'test'), undefined, dev2, { env: 'test', envs: ['test', 'prod'], profiles: MIXED, allowWrite: false, prodValidateEnabled: false, audit: s.audit });
    expect(r.isError).toBeUndefined();
    expect(s.lines()[0]).toMatchObject({ tool: 'whoami', env: 'test', outcome: 'allowed' });
  });
});

describe('validate_invoice follows the chosen profile env', () => {
  const agreement = { id: '6a8f1f1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f' };
  const doc = { documentHeader: { channelPriority: ['X'] }, invoice: {} };
  const make = (profiles: Record<string, { env: Env }>) => {
    const client = { rules: async () => ({ rules: [] }), validateInvoice: async () => ({}) }; // no isTest in the answer
    const config = { env: 'test', profiles: Object.fromEntries(Object.entries(profiles).map(([id, p]) => [id, { id, env: p.env, agreements: [agreement] }])) };
    return createValidateInvoice({ clients: new Map(Object.keys(profiles).map((id) => [id, client as never])), config: config as never, cache: createRulesCache({ ttlMs: 0 }) });
  };
  it('a PROD profile demands isTest proof, a TEST profile in the same server does not; readOnlyHint is false when any profile is prod', async () => {
    const t = make({ se: { env: 'test' }, 'se-prod': { env: 'prod' } });
    expect(t.annotations.readOnlyHint).toBe(false);
    await expect(t.run({ profile: 'se-prod', document: doc }, {} as never)).rejects.toMatchObject({ kind: 'not_dry_run' });
    await expect(t.run({ profile: 'se', document: doc }, {} as never)).resolves.toMatchObject({ valid: true });
    expect(make({ se: { env: 'test' } }).annotations.readOnlyHint).toBe(true);
  });
});
