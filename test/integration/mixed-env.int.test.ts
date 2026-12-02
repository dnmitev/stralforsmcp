// One server process with a TEST profile (a) and a PROD profile (p), both pointed at the WireMock container (12-01): channel_lookup runs on
// the TEST profile, extended_channel_lookup on the PROD profile, the PROD profile never sends a TEST-only POST, and nothing private surfaces.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, loadConfig, WriteBlockedError } from '../../src/stralfors/index.ts';
import { makeEnv } from '../helpers/api.ts';
import { dump } from '../helpers/telemetry.ts';
import { integrationEnabled } from './docker.ts';
import { startWiremock, type WiremockStack } from './wiremock.ts';
import { bootWorld, errText, ok, type World } from './world.ts';

const enabled = await integrationEnabled();
const CL = '/rest/outputmanagement/channellookup/v1/lookup';
const EXT = '/rest/outputmanagement/channellookup/v1/extendedlookup';
const SEND = '/rest/outputmanagement/apiomni/v2/invoices/true';
const ID = '40000000-0000-4000-8000-00000000000'; // prefix of the extended lookup stub ids
const READY = `${ID}1`;
const PII = { ssn: 'CANARY-MIX-SSN', firstName: 'CANARY-MIX-FIRST', emailAddress: 'CANARY-MIX-MAIL' };
const NOWHERE = [...Object.values(PII), 'CANARY-EXT-VENDOR', 'CANARY-EXT-NEWCHANNEL', 'CANARY-CAND-', '30000000-0000-4000-8000', ID];

describe.skipIf(!enabled)('mixed TEST and PROD profiles in one server through the real stack', () => {
  let wm: WiremockStack;
  let w: World;
  let prodEnv: Record<string, string>;
  beforeAll(async () => {
    wm = await startWiremock();
    const p = makeEnv(wm.pki, { id: 'p' });
    const { STRALFORS_ENV: _e, STRALFORS_PROFILES: _p, ...files } = p.env;
    prodEnv = { ...files, STRALFORS_PROFILES: 'a,p', STRALFORS_PROFILE_P_ENV: 'prod' };
    w = await bootWorld(wm, prodEnv);
  });
  afterAll(async () => {
    await w?.close();
    await wm?.stop();
  });
  beforeEach(() => wm.reset());
  const journal = async () => (await wm.journal()).map((r) => ({ method: r.method, url: r.url.split('?')[0]! }));
  const sinks = async () => [w.logs(), w.audit.text(), dump(w.tel.spans()), await w.tel.text()].join('\n');
  const audits = () => w.audit.lines().map((l) => [l.tool, l.env, l.outcome]);

  it('lists both lookups and both profiles with their env to a dev with test and prod', async () => {
    const names = (await w.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['channel_lookup', 'extended_channel_lookup']));
    expect(ok(await w.call('whoami')).profiles).toEqual([{ id: 'a', country: 'SE', env: 'test' }, { id: 'p', country: 'SE', env: 'prod' }]);
  });

  it('channel_lookup on the TEST profile and extended_channel_lookup (start + read) on the PROD profile both succeed', async () => {
    const before = w.audit.lines().length;
    const l = await w.call('channel_lookup', { profile: 'a', channels: ['Kivra'], candidates: ['CANARY-CAND-READY-1', 'CANARY-CAND-READY-2'] });
    expect(ok(l)).toMatchObject({ profile: 'a', results: [{ channel: 'Kivra', available: [false, true] }] });
    const e = await w.call('extended_channel_lookup', { profile: 'p', candidates: [{ referenceId: 'CANARY-REF-READY', kivraRecipient: { ssn: PII.ssn }, einvoiceB2CRecipient: PII }] });
    expect(ok(e)).toMatchObject({ profile: 'p', status: 'ready', correlationId: READY });
    const read = await w.call('extended_channel_lookup', { profile: 'p', correlationId: READY });
    expect(ok(read)).toMatchObject({ profile: 'p', status: 'ready', correlationId: READY });
    const posts = (await journal()).filter((r) => r.method === 'POST' && r.url !== '/v1/oidc/token');
    expect(posts.map((r) => r.url).sort()).toEqual([EXT, CL].sort()); // one POST each, the read never POSTs
    expect(w.audit.lines().slice(before).map((x) => [x.tool, x.env, x.outcome])).toEqual([['channel_lookup', 'test', 'allowed'], ['extended_channel_lookup', 'prod', 'allowed'], ['extended_channel_lookup', 'prod', 'allowed']]);
    const all = await sinks();
    for (const v of [...NOWHERE, ...w.secrets()]) expect(all, v).not.toContain(v);
  });

  it('extended lookup on the TEST profile and channel_lookup on the PROD profile are denied with zero requests', async () => {
    expect(errText(await w.call('extended_channel_lookup', { profile: 'a', candidates: [{ referenceId: 'ref-x', kivraRecipient: { ssn: PII.ssn } }] }))).toBe('not allowed: extendedLookup');
    expect(errText(await w.call('channel_lookup', { profile: 'p', channels: ['Kivra'], candidates: ['CANARY-CAND-READY-1'] }))).toBe('not allowed: lookup');
    expect(await journal()).toEqual([]);
    expect(audits().slice(-2)).toEqual([['extended_channel_lookup', 'test', 'denied'], ['channel_lookup', 'prod', 'denied']]);
  });

  it('a PROD-profile read is a GET and passes; the journal shows no TEST-only POST', async () => {
    const r = ok(await w.call('list_channels', { profile: 'p' }));
    expect(r.profile).toBe('p');
    expect(r.channels).toContain('eInvoice');
    expect(audits().at(-1)).toEqual(['list_channels', 'prod', 'allowed']);
    const seen = await journal();
    expect(seen.filter((x) => x.url !== '/v1/oidc/token').map((x) => x.method)).toEqual(['GET']);
    expect(seen.filter((x) => x.method === 'POST' && (x.url === CL || x.url === SEND))).toEqual([]);
  });

  it('the PROD profile client blocks TEST-only routes in its guard before any request leaves', async () => {
    const config = loadConfig({ ...w.profile.env, ...prodEnv });
    const blocked: string[] = [];
    const c = createClient({ config, profileId: 'p', ca: wm.pki.ca, baseUrl: wm.httpsBase, onBlocked: (e) => void blocked.push(`${e.method} ${e.pathTemplate}`) });
    try {
      await expect(c.post(CL, { channels: ['Kivra'], candidates: ['CANARY-CAND-READY-1'] })).rejects.toBeInstanceOf(WriteBlockedError);
      await expect(c.post(SEND, {})).rejects.toBeInstanceOf(WriteBlockedError);
    } finally {
      await c.close();
    }
    expect(blocked).toEqual([`POST ${CL}`, `POST ${SEND}`]);
    expect(await journal()).toEqual([]); // not even a token fetch
  });
});
