import { describe, expect, it } from 'vitest';
import { currentSignal } from '../stralfors/abort.ts';
import { BadRequestError, CancelledError, StralforsError, UpstreamError } from '../stralfors/errors.ts';
import { ERAS, connect, handlerFetch, principal, sink, toAuth } from '../../test/helpers/server.ts';
import { dump, memTelemetry } from '../../test/helpers/telemetry.ts';
import { buildMcp } from './mcp.ts';
import { callTool, ToolInputError } from './tools.ts';
import { createExtendedChannelLookup } from './extended-lookup-tool.ts';
import { STILL_RUNNING } from './lookup-tool.ts';
import { whoami } from './whoami.ts';

const CORR = '3f2b8c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const PII = { ssn: 'CANARY-SSN', firstName: 'CANARY-FIRST', lastName: 'CANARY-LAST', addressLine1: 'CANARY-ADDR', emailAddress: 'CANARY-MAIL', phoneNumber: 'CANARY-PHONE', birthday: 'CANARY-BDAY' };
const REF = 'CANARY-REF-a';
const ARGS = { candidates: [{ referenceId: REF, kivraRecipient: { ssn: PII.ssn }, einvoiceB2CRecipient: PII }, { referenceId: 'CANARY-REF-b', einvoiceB2BRecipient: { lookupId: 'CANARY-LOOKUPID', format: 'INVOICE', iso6523Code: '0007' } }] };
const RECIPIENT_CANARIES = [...Object.values(PII), 'CANARY-LOOKUPID'];
const notReady = () => new BadRequestError('bad request: 0 field(s)', { status: 400, operation: 'extendedLookupResult' });
const answer = () => () => ({ candidates: [{ referenceId: REF, availableInChannels: ['Kivra'], notAvailableInChannels: ['eInvoiceB2C'] }], channelErrors: [{ channel: 'eInvoiceB2B', error: 'CANARY-VENDOR-TEXT' }] });

interface Script { started?: () => unknown; results: (() => unknown)[] }
function fakeClient(s: Script) {
  const calls: { started: unknown[]; polled: string[] } = { started: [], polled: [] };
  let i = 0;
  return {
    calls,
    client: {
      extendedLookup: async (b: unknown) => { calls.started.push(b); return (s.started?.() ?? { correlationId: CORR }) as { correlationId: string }; },
      extendedLookupResult: async (id: string) => { calls.polled.push(id); const v = s.results[Math.min(i++, s.results.length - 1)]!(); if (v instanceof Error) throw v; return v as never; },
    } as never,
  };
}
const clock = () => { let t = 1_000_000; const sleeps: number[] = []; return { now: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; }, advance: (ms: number) => { t += ms; }, sleeps }; };
const deps = (f: ReturnType<typeof fakeClient>, c = clock()) => ({ clients: new Map([['p', f.client]]), now: c.now, sleep: c.sleep });
const ctx = {} as never;
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

describe('tool definition', () => {
  const t = createExtendedChannelLookup({ clients: new Map() });
  it('is named extended_channel_lookup, access extendedLookup, PROD only, never stores data', () => {
    expect(t.spec).toEqual({ name: 'extended_channel_lookup', access: 'extendedLookup' });
    expect(t.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(t.description).toMatch(/PROD/);
    expect(t.description).toMatch(/never stored|not stored/i);
    expect(t.description).toMatch(/label/i);
  });
  it('input: the client request schema plus profile, and no long digit runs in reference ids', () => {
    const ok = (a: unknown) => t.inputSchema.safeParse(a).success;
    expect(ok(ARGS)).toBe(true);
    expect(ok({ ...ARGS, profile: 'p' })).toBe(true);
    expect(ok({ ...ARGS, profile: '' })).toBe(false);
    expect(ok({ candidates: [] })).toBe(false);
    expect(ok({ candidates: [{ referenceId: 'x' }] })).toBe(false);
    expect(ok({ candidates: [{ referenceId: 'p-12345', kivraRecipient: {} }] })).toBe(true);
    expect(ok({ candidates: [{ referenceId: 'p-123456', kivraRecipient: {} }] })).toBe(false);
    expect(ok({ candidates: [{ referenceId: '199001011234', kivraRecipient: {} }] })).toBe(false);
    expect(ok({ candidates: [{ referenceId: 'a', kivraRecipient: {} }, { referenceId: 'a', kivraRecipient: {} }] })).toBe(false);
  });
  it('input: exactly one mode; correlationId is the client uuid (upper case too); subCustomers only when starting', () => {
    const ok = (a: unknown) => t.inputSchema.safeParse(a).success;
    expect(ok({ correlationId: CORR })).toBe(true);
    expect(ok({ correlationId: CORR.toUpperCase(), profile: 'p' })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ profile: 'p' })).toBe(false);
    expect(ok({ ...ARGS, correlationId: CORR })).toBe(false);
    expect(ok({ correlationId: 'not-a-uuid' })).toBe(false);
    expect(ok({ correlationId: `${CORR}/x` })).toBe(false);
    expect(ok({ correlationId: CORR, subCustomers: ['s'] })).toBe(false);
    expect(ok({ ...ARGS, subCustomers: ['s'] })).toBe(true);
    expect(ok({ correlationId: CORR, extra: 1 })).toBe(false);
  });
  it('description explains both modes, the id and what running means', () => {
    expect(t.description).toMatch(/correlationId/);
    expect(t.description).toMatch(/running/);
    expect(t.description).toMatch(/unknown or expired/);
  });
});

describe('run', () => {
  it('starts one lookup without the profile, polls while the vendor answers 400, maps the result', async () => {
    const f = fakeClient({ results: [notReady, notReady, answer()] });
    const c = clock();
    const t0 = c.now();
    const out = await createExtendedChannelLookup(deps(f, c)).run({ ...ARGS, profile: 'p' }, ctx);
    expect(out).toMatchObject({
      profile: 'p',
      status: 'ready',
      correlationId: CORR,
      hiddenResults: 0,
      results: [{ referenceId: REF, available: ['Kivra'], notAvailable: ['eInvoiceB2C'] }, { referenceId: 'CANARY-REF-b', available: [], notAvailable: [], missing: true }],
      failedChannels: [{ channel: 'eInvoiceB2B', reason: 'error' }],
      unknownChannels: 0,
    });
    expect(f.calls.started).toEqual([ARGS]);
    expect(f.calls.polled).toEqual([CORR, CORR, CORR]);
    expect(c.now() - t0).toBe(2000);
    expect(new Date(out.checkedAt).toISOString()).toBe(out.checkedAt);
    const text = JSON.stringify(out);
    for (const v of [...RECIPIENT_CANARIES, 'CANARY-VENDOR-TEXT']) expect(text).not.toContain(v);
  });
  it('still pending after 20 s: an answer with status running and the id, one POST, empty lists', async () => {
    const f = fakeClient({ results: [notReady] });
    const c = clock();
    const out = await createExtendedChannelLookup(deps(f, c)).run({ ...ARGS, profile: 'p' }, ctx);
    expect(out).toEqual({ profile: 'p', status: 'running', correlationId: CORR, results: [], failedChannels: [], unknownChannels: 0, hiddenResults: 0, checkedAt: new Date(c.now()).toISOString() });
    expect(f.calls.polled).toHaveLength(20);
    expect(f.calls.started).toHaveLength(1);
    expect(c.sleeps.every((ms) => ms === 1000)).toBe(true);
  });
  it('the budget includes the POST and never sleeps past it', async () => {
    const c = clock();
    const f = fakeClient({ started: () => { c.advance(19_500); return { correlationId: CORR }; }, results: [notReady] });
    expect(await createExtendedChannelLookup(deps(f, c)).run(ARGS, ctx)).toMatchObject({ status: 'running', correlationId: CORR });
    expect(f.calls.polled).toHaveLength(1);
    expect(c.sleeps).toEqual([500]);
  });
  it('read mode: never POSTs, reads the given id, returns vendor candidates in vendor order and hides digit runs', async () => {
    const f = fakeClient({ results: [notReady, () => ({ candidates: [{ referenceId: 'z', availableInChannels: ['Billo'], notAvailableInChannels: [] }, { referenceId: '199001011234', availableInChannels: ['Kivra'], notAvailableInChannels: [] }], channelErrors: [] })] });
    const c = clock();
    const out = await createExtendedChannelLookup(deps(f, c)).run({ correlationId: CORR.toUpperCase() }, ctx);
    expect(f.calls.started).toEqual([]);
    expect(f.calls.polled).toEqual([CORR.toUpperCase(), CORR.toUpperCase()]);
    expect(out).toMatchObject({ profile: 'p', status: 'ready', correlationId: CORR.toUpperCase(), results: [{ referenceId: 'z', available: ['Billo'], notAvailable: [] }], hiddenResults: 1 });
    expect(JSON.stringify(out)).not.toContain('199001011234');
  });
  it('read mode: a lookup that stays at 400 (pending, unknown or expired) answers running with the same id, never POSTs', async () => {
    const f = fakeClient({ results: [notReady] });
    const out = await createExtendedChannelLookup(deps(f)).run({ correlationId: CORR }, ctx);
    expect(out).toMatchObject({ status: 'running', correlationId: CORR, results: [] });
    expect(f.calls.started).toEqual([]);
  });
  it('subCustomers go to the POST only when given', async () => {
    const f = fakeClient({ results: [answer()] });
    await createExtendedChannelLookup(deps(f)).run({ ...ARGS, subCustomers: ['s1'], profile: 'p' }, ctx);
    expect(f.calls.started).toEqual([{ ...ARGS, subCustomers: ['s1'] }]);
  });
  it('a POST that does not finish within the budget: the fixed error, there is no id to give back', async () => {
    let fire: () => void = () => undefined;
    const client = {
      extendedLookup: async () => {
        const signal = currentSignal()!;
        queueMicrotask(() => fire());
        await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r())));
        throw new CancelledError('request cancelled by the caller');
      },
      extendedLookupResult: async () => { throw new Error('never polled'); },
    };
    const t = createExtendedChannelLookup({ clients: new Map([['p', client as never]]), timer: (f) => { fire = f; return () => undefined; } });
    const e = await rejection(t.run(ARGS, ctx));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as Error).message).toBe(STILL_RUNNING);
  });
  it('any other poll error ends the call unchanged', async () => {
    const boom = new UpstreamError('upstream', { status: 500, operation: 'extendedLookupResult' });
    const f = fakeClient({ results: [notReady, () => boom, answer()] });
    const e = await rejection(createExtendedChannelLookup(deps(f)).run(ARGS, ctx));
    expect(e).toBe(boom);
    expect(e).toBeInstanceOf(StralforsError);
    expect(f.calls.polled).toHaveLength(2);
  });
  it('a start failure propagates and nothing is polled', async () => {
    const boom = new UpstreamError('upstream', { status: 500, operation: 'extendedLookup' });
    const f = fakeClient({ started: () => { throw boom; }, results: [answer()] });
    expect(await rejection(createExtendedChannelLookup(deps(f)).run(ARGS, ctx))).toBe(boom);
    expect(f.calls.polled).toEqual([]);
  });
  it('the budget aborts a hanging poll', async () => {
    let fire: () => void = () => undefined;
    const client = {
      extendedLookup: async () => ({ correlationId: CORR }),
      extendedLookupResult: async () => {
        const signal = currentSignal()!;
        queueMicrotask(() => fire());
        await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r())));
        throw new CancelledError('request cancelled by the caller');
      },
    };
    const t = createExtendedChannelLookup({ clients: new Map([['p', client as never]]), timer: (f) => { fire = f; return () => undefined; } });
    expect(await t.run(ARGS, ctx)).toMatchObject({ status: 'running', correlationId: CORR });
  });
  it('a caller cancel is not a timeout: it propagates', async () => {
    const ac = new AbortController();
    const client = {
      extendedLookup: async () => ({ correlationId: CORR }),
      extendedLookupResult: async () => { ac.abort(); throw new CancelledError('request cancelled by the caller'); },
    };
    const t = createExtendedChannelLookup({ clients: new Map([['p', client as never]]) });
    const { withSignal } = await import('../stralfors/abort.ts');
    expect(await rejection(withSignal(ac.signal, () => t.run(ARGS, ctx)))).toBeInstanceOf(CancelledError);
  });
});

describe.each(ERAS)('through the registry and the SDK (%s)', (era) => {
  async function setup(env: 'test' | 'prod', role: 'dev' | 'qa' | 'pm' = 'dev', script: Script = { results: [answer()] }) {
    const f = fakeClient(script);
    const s = sink();
    const m = memTelemetry();
    const tool = createExtendedChannelLookup({ clients: new Map([['p', f.client]]), ...clock() });
    const p = principal(role, role === 'dev' ? ['test', 'prod'] : ['test', 'prod']);
    const h = handlerFetch(buildMcp({ env, allowWrite: false, prodValidateEnabled: false, audit: s.audit, tools: [whoami, tool], telemetry: m.t }), toAuth(p));
    return { f, s, m, c: await connect(era, h.fetch) };
  }
  const call = (c: Awaited<ReturnType<typeof connect>>, args: Record<string, unknown> = ARGS) => c.callTool({ name: 'extended_channel_lookup', arguments: args });

  it('prod env: listed for dev and returns structured content', async () => {
    const { c, f } = await setup('prod');
    expect((await c.listTools()).tools.map((t) => t.name)).toContain('extended_channel_lookup');
    const r = await call(c);
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as { results: unknown[] }).results[0]).toMatchObject({ referenceId: REF, available: ['Kivra'] });
    expect(f.calls.started).toHaveLength(1);
  });
  it.each<['test' | 'prod', 'dev' | 'qa' | 'pm']>([['test', 'dev'], ['test', 'qa'], ['test', 'pm'], ['prod', 'qa']])('%s env, %s: not listed, a direct call never reaches the client', async (env, role) => {
    const { c, f } = await setup(env, role);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('extended_channel_lookup');
    expect(await call(c).then((r) => r.isError === true, () => true)).toBe(true);
    expect(f.calls.started).toHaveLength(0);
  });
  it('audit, spans and metrics hold no recipient data, reference id, correlation id or vendor text; the result holds no recipient data', async () => {
    const echo = () => new BadRequestError(`bad request ${PII.ssn} ${REF}`, { status: 400, operation: 'extendedLookup' });
    for (const script of [{ results: [answer()] }, { results: [notReady] }, { results: [() => new UpstreamError('upstream', { status: 500, operation: 'x' })] }, { started: () => { throw echo(); }, results: [answer()] }]) {
      const { c, s, m } = await setup('prod', 'dev', script);
      const r = await call(c);
      const sinks = s.text() + dump(m.spans()) + (await m.text());
      for (const v of [...RECIPIENT_CANARIES, REF, 'CANARY-REF-b', CORR, 'CANARY-VENDOR-TEXT']) expect(sinks, v).not.toContain(v);
      for (const v of [...RECIPIENT_CANARIES, 'CANARY-VENDOR-TEXT']) expect(JSON.stringify(r), v).not.toContain(v);
      expect(s.lines().every((l) => Object.keys(l).every((k) => !/arg|candidate|reference/i.test(k)))).toBe(true);
    }
  });
  it('read mode through the SDK: no POST; the id is in the result and nowhere else', async () => {
    const { c, f, s, m } = await setup('prod', 'dev', { results: [answer()] });
    const r = await call(c, { correlationId: CORR });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: 'ready', correlationId: CORR });
    expect(f.calls.started).toHaveLength(0);
    expect(s.text() + dump(m.spans()) + (await m.text())).not.toContain(CORR);
  });
  it('both modes at once is refused before the client is reached', async () => {
    const { c, f } = await setup('prod');
    expect((await call(c, { ...ARGS, correlationId: CORR })).isError).toBe(true);
    expect(f.calls.started.length + f.calls.polled.length).toBe(0);
  });
  it('a pending lookup is a successful call, audited allowed', async () => {
    const f = fakeClient({ results: [notReady] });
    const s = sink();
    const tool = createExtendedChannelLookup({ clients: new Map([['p', f.client]]), ...clock() });
    const r = await callTool(tool as never, ARGS, principal('dev', ['prod']), { env: 'prod', allowWrite: false, prodValidateEnabled: false, audit: s.audit });
    expect(r.isError).toBeFalsy();
    expect(s.lines()[0]).toMatchObject({ outcome: 'allowed' });
    expect(s.text()).not.toContain(CORR);
  });
});
