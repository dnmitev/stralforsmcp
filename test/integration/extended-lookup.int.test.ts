// extended_channel_lookup through the real stack in PROD mode (ADR 0033): the POST reaches the container, a 400 is read as "not ready",
// the result is mapped per reference id, and no recipient data, correlation id or vendor text surfaces anywhere.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dump } from '../helpers/telemetry.ts';
import { integrationEnabled } from './docker.ts';
import { startWiremock, type WiremockStack } from './wiremock.ts';
import { bootWorld, errText, ok, type World } from './world.ts';

const enabled = await integrationEnabled();
const EXT = '/rest/outputmanagement/channellookup/v1/extendedlookup';
const PII = { ssn: 'CANARY-EXT-SSN', firstName: 'CANARY-EXT-FIRST', addressLine1: 'CANARY-EXT-ADDR', emailAddress: 'CANARY-EXT-MAIL', phoneNumber: 'CANARY-EXT-PHONE' };
const NOWHERE = [...Object.values(PII), 'CANARY-EXT-VENDOR', 'CANARY-EXT-NEWCHANNEL', 'CANARY-REF-NOT-ASKED'];
const ID = '40000000-0000-4000-8000-00000000000'; // prefix of every stub correlation id: in the result only, never in logs, audit, spans or metrics
const READY = `${ID}1`;
const PENDING = `${ID}2`;
const candidates = (ref: string) => [{ referenceId: ref, kivraRecipient: { ssn: PII.ssn }, einvoiceB2CRecipient: PII }];

describe.skipIf(!enabled)('extended_channel_lookup through the real stack (PROD)', () => {
  let wm: WiremockStack;
  let w: World;
  beforeAll(async () => {
    wm = await startWiremock();
    w = await bootWorld(wm, { STRALFORS_ENV: 'prod' });
  });
  afterAll(async () => {
    await w?.close();
    await wm?.stop();
  });
  beforeEach(() => wm.reset());
  const seen = async () => (await wm.journal()).filter((r) => r.url.startsWith(EXT)).map((r) => ({ method: r.method, url: r.url, body: r.body }));
  const sinks = async () => [w.logs(), w.audit.text(), dump(w.tel.spans()), await w.tel.text()].join('\n');

  it('is listed in PROD; the plain channel_lookup is not', async () => {
    const names = (await w.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('extended_channel_lookup');
    expect(names).not.toContain('channel_lookup');
  });

  it('POSTs the candidates, waits through a 400, maps the answer per reference id', async () => {
    const r = await w.call('extended_channel_lookup', { profile: 'a', candidates: [...candidates('CANARY-REF-READY'), { referenceId: 'CANARY-REF-SECOND', billoRecipient: { ssn: PII.ssn } }] });
    expect(ok(r)).toMatchObject({
      profile: 'a',
      status: 'ready',
      correlationId: READY,
      hiddenResults: 0,
      results: [{ referenceId: 'CANARY-REF-READY', available: ['Kivra'], notAvailable: ['eInvoiceB2C'] }, { referenceId: 'CANARY-REF-SECOND', available: [], notAvailable: [], missing: true }],
      failedChannels: [{ channel: 'Billo', reason: 'not_configured' }, { channel: 'eInvoiceB2B', reason: 'error' }],
      unknownChannels: 1,
    });
    const calls = await seen();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(EXT);
    expect(JSON.parse(post.body)).toEqual({ candidates: [...candidates('CANARY-REF-READY'), { referenceId: 'CANARY-REF-SECOND', billoRecipient: { ssn: PII.ssn } }] });
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2);
    const result = JSON.stringify(r);
    for (const v of NOWHERE) expect(result, v).not.toContain(v);
    const all = await sinks();
    for (const v of [...NOWHERE, ID, 'CANARY-REF-READY', 'CANARY-REF-SECOND']) expect(all, v).not.toContain(v);
  });

  it('read mode: only GETs the given id (upper case passes the PROD guard), never POSTs', async () => {
    const r = await w.call('extended_channel_lookup', { profile: 'a', correlationId: READY.toUpperCase() });
    expect(ok(r)).toMatchObject({ profile: 'a', status: 'ready', correlationId: READY.toUpperCase(), failedChannels: [{ channel: 'Billo', reason: 'not_configured' }, { channel: 'eInvoiceB2B', reason: 'error' }] });
    const calls = await seen();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(calls.every((c) => c.method === 'GET' && c.url.toLowerCase() === `${EXT}/${READY}`)).toBe(true);
    const all = await sinks();
    for (const v of [...NOWHERE, ID, ID.toUpperCase()]) expect(all, v).not.toContain(v);
    // read mode returns every vendor candidate (no input ids to filter by), so a reference id the vendor sent is shown here by design (ADR 0033 amendment)
    expect((ok(r) as { results: { referenceId: string }[] }).results.map((x) => x.referenceId)).toContain('CANARY-REF-NOT-ASKED');
    for (const v of NOWHERE.filter((x) => x !== 'CANARY-REF-NOT-ASKED')) expect(JSON.stringify(r), v).not.toContain(v);
  });

  it('a vendor refusal of the POST is a kind-only tool error and nothing is polled', async () => {
    const r = await w.call('extended_channel_lookup', { profile: 'a', candidates: candidates('CANARY-REF-REFUSED') });
    expect(errText(r)).toBe('tool failed: forbidden');
    expect((await seen()).map((c) => c.method)).toEqual(['POST']);
    const all = (await sinks()) + JSON.stringify(r);
    for (const v of [...NOWHERE, 'CANARY-REF-REFUSED']) expect(all, v).not.toContain(v);
  });

  it('a lookup that stays at 400 answers running with its id after about 20 s, one POST only; reading it again never POSTs', async () => {
    const r = await w.call('extended_channel_lookup', { profile: 'a', candidates: candidates('CANARY-REF-PENDING') });
    expect(ok(r)).toMatchObject({ status: 'running', correlationId: PENDING, results: [], failedChannels: [] });
    expect((await seen()).filter((c) => c.method === 'POST')).toHaveLength(1);
    const again = await w.call('extended_channel_lookup', { profile: 'a', correlationId: PENDING });
    expect(ok(again)).toMatchObject({ status: 'running', correlationId: PENDING });
    expect((await seen()).filter((c) => c.method === 'POST')).toHaveLength(1);
    const all = await sinks();
    for (const v of [...NOWHERE, ID, 'CANARY-REF-PENDING']) expect(all, v).not.toContain(v);
    for (const v of [...NOWHERE, 'CANARY-REF-PENDING']) expect(JSON.stringify(r) + JSON.stringify(again), v).not.toContain(v);
  }, 90_000);
});
