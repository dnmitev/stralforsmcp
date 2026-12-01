/*
 * 12-02: the audit line names the credential profile used, so a server with two PROD profiles can be reconstructed.
 * Only a configured id is ever recorded; a name the caller made up never reaches the audit.
 */
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import type { Env } from '../auth/index.ts';
import { AUDIT_KEYS } from '../audit/index.ts';
import { connect, handlerFetch, principal, sink, toAuth } from '../../test/helpers/server.ts';
import { memTelemetry } from '../../test/helpers/telemetry.ts';
import { createAudit } from '../audit/index.ts';
import { T } from '../../test/helpers/token-list.ts';
import { buildMcp } from './mcp.ts';
import { callTool, type ToolDef } from './tools.ts';

const PROFILES: { id: string; env: Env }[] = [{ id: 'se', env: 'test' }, { id: 'se-prod', env: 'prod' }, { id: 'se-prod2', env: 'prod' }];
const ann = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const readP: ToolDef = {
  spec: { name: 'read_p', access: 'read' }, title: 't', description: 'd', inputSchema: z.object({ profile: z.string().min(1).optional(), n: z.number().optional() }), outputSchema: z.object({ ok: z.boolean() }), annotations: ann,
  run: async () => ({ ok: true }),
};
const plain: ToolDef = { spec: { name: 'plain', access: 'read' }, title: 't', description: 'd', inputSchema: z.object({}), outputSchema: z.object({ ok: z.boolean() }), annotations: ann, run: async () => ({ ok: true }) };

const setup = async (profiles = PROFILES, p = principal('dev', ['test', 'prod'])) => {
  const s = sink();
  const m = memTelemetry();
  const factory = buildMcp({ env: 'test', envs: ['test', 'prod'], profiles, allowWrite: false, prodValidateEnabled: false, audit: s.audit, tools: [readP, plain], telemetry: m.t, knowledge: { docs: [] } });
  const c = await connect('modern', handlerFetch(factory, toAuth(p)).fetch);
  const call = async (name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args }).catch(() => undefined), s.lines().at(-1)!);
  return { call, s, m };
};

describe('audit profile (12-02)', () => {
  it('AUDIT_KEYS grows by exactly profile, right after env', () => {
    expect([...AUDIT_KEYS]).toEqual(['ts', 'userId', 'role', 'tool', 'env', 'profile', 'outcome', 'reason', 'durationMs', 'traceId', 'trace_id']);
  });

  it('a named configured profile is recorded', async () => {
    const { call } = await setup();
    expect(await call('read_p', { profile: 'se-prod2' })).toMatchObject({ env: 'prod', profile: 'se-prod2', outcome: 'allowed' });
  });

  it('the only profile that fits is filled in and recorded', async () => {
    const { call } = await setup(PROFILES.slice(0, 2), principal('dev', ['test', 'prod']));
    const l = await call('read_p', {});
    // two fit (test and prod): not filled in, nothing to record
    expect('profile' in l).toBe(false);
    const t = await setup(PROFILES, principal('dev', ['test']));
    expect(await t.call('read_p', {})).toMatchObject({ env: 'test', profile: 'se' });
  });

  it('a known profile the caller may not reach is recorded as the operator configured it; the caller sees unknown profile', async () => {
    const { call } = await setup(PROFILES, principal('dev', ['test']));
    expect(await call('read_p', { profile: 'se-prod' })).toMatchObject({ env: 'prod', profile: 'se-prod', outcome: 'denied' });
  });

  it('an unknown name never reaches the audit', async () => {
    const { call, s } = await setup();
    const l = await call('read_p', { profile: 'CANARY-zz-unknown' });
    expect('profile' in l).toBe(false);
    expect(s.text()).not.toContain('CANARY-zz-unknown');
  });

  it('schema rejection records only a configured id', async () => {
    const { call, s } = await setup();
    expect(await call('read_p', { profile: 'se-prod2', n: 'x' })).toMatchObject({ reason: 'invalid_input', env: 'prod', profile: 'se-prod2' });
    const l = await call('read_p', { profile: 'CANARY-zz-unknown', n: 'x' });
    expect(l).toMatchObject({ reason: 'invalid_input' });
    expect('profile' in l).toBe(false);
    expect(s.text()).not.toContain('CANARY-zz-unknown');
  });

  it('a tool without a profile argument has no profile key', async () => {
    const { call } = await setup(PROFILES, principal('dev', ['test']));
    expect('profile' in (await call('plain', {}))).toBe(false);
  });

  it('no metric instrument gets a profile label', async () => {
    const { call, m } = await setup();
    await call('read_p', { profile: 'se-prod2' });
    expect(await m.text()).not.toContain('se-prod2');
  });

  it('the record input and the returned event carry no profile key when none is chosen', async () => {
    const seen: object[] = [];
    const audit = { record: (i: object) => (seen.push(i), createAudit({ destination: { write: () => undefined }, now: () => T }).record(i as never)) };
    await callTool(plain, {}, principal('dev', ['test']), { env: 'test', allowWrite: false, prodValidateEnabled: false, audit, profiles: PROFILES } as never);
    expect('profile' in seen[0]!).toBe(false);
    const ev = createAudit({ destination: { write: () => undefined }, now: () => T }).record({ tool: 't', env: 'test', outcome: 'allowed', durationMs: 1 });
    expect('profile' in ev).toBe(false);
  });
});
