/*
 * R6 typed operations. API under test:
 *   index.ts client methods (all go through the HTTP core, so guards/auth/errors apply):
 *     apiInfo(), healthV1(), channels(actionId?: string): Promise<string[]>, templates(),
 *     rules(channel: string, opts?: { templateStandardId?: number (default 0, ALWAYS sent);
 *                                     emailTemplateStandardId?: number; required?: boolean }),
 *     documentExample(opts: { channels: string | string[] (comma-joined); defaultChannel?: string; templateStandardId?: number }),
 *     validateInvoice(body: { actionId: string(uuid); consignmentId: string(10..50); document: {documentHeader; invoice} }):
 *         Promise<{ ok: true; guid?: string; isTest?: boolean; document?: object }>
 *         - always PUT .../v2/invoices/validate?test=true; no way to send test=false
 *         - local request check throws RequestValidationError (fields: ['actionId'|'consignmentId']) before any I/O
 *         - 200 body is a JSON string -> parsed; 204/empty -> { ok: true }
 *   operations.ts exports: schemas (lenient: extra keys kept), `rulesResponseSchema` (zod, recursive Rule).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AgreementNotFoundError, RequestValidationError, ValidationFailedError, mapHttpError } from './errors.ts';
import { rulesResponseSchema } from './operations.ts';
import { canary, fixture, fixtureJson, json, memoryLogger, startFakeApi, testClient, type FakeApi } from '../../test/helpers/api.ts';
import { generatePki, type Pki } from '../../test/helpers/mtls.ts';

let pki: Pki;
let fake: FakeApi | undefined;
beforeAll(() => void (pki = generatePki()));
afterAll(() => pki.cleanup());
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

const B = '/rest/outputmanagement/apiomni';
const V = `${B}/v2/invoices`;
const serve = (path: string, body: string) =>
  startFakeApi({ pki, api: (req, res) => (req.url!.split('?')[0] === path ? json(res, 200, body) : json(res, 404, 'No Mapping Rule matched', 'text/plain')) });
const rejection = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);
const validBody = () => ({ actionId: randomUUID(), consignmentId: 'CONSIGNMENT-0001', document: { documentHeader: {}, invoice: {} } });

describe('R6 fixture parses', () => {
  const cases: [string, string, string, (c: ReturnType<typeof testClient>['client']) => Promise<unknown>, string?][] = [
    ['apiInfo', `${B}/v2/apiinfo`, 'apiinfo.json', (c) => c.apiInfo()],
    ['healthV1', `${B}/v1/manage/health`, 'health-v1.json', (c) => c.healthV1()],
    ['channels', `${V}/channels`, 'channels.json', (c) => c.channels()],
    ['templates', `${V}/templates`, 'templates.json', (c) => c.templates()],
    ['rules(eBrevWeMail)', `${V}/rules`, 'rules-ebrevwemail.json', (c) => c.rules('eBrevWeMail')],
    ['documentExample', `${V}/document`, 'document-edi.json', (c) => c.documentExample({ channels: 'EDI' })],
    ['documentExample (JSON string)', `${V}/document`, 'document-edi.json', (c) => c.documentExample({ channels: 'EDI' }), 'string'],
  ];
  it.each(cases)('%s', async (_op, path, file, call, mode) => {
    const text = fixture(file);
    fake = await serve(path, mode === 'string' ? JSON.stringify(JSON.stringify(JSON.parse(text))) : text);
    const { client } = testClient(pki, fake);
    await expect(call(client)).resolves.toEqual(fixtureJson(file));
  });

  it('rules sends channel and templateStandardId (default 0)', async () => {
    fake = await serve(`${V}/rules`, fixture('rules-ebrevwemail.json'));
    const { client } = testClient(pki, fake);
    await client.rules('eBrevWeMail');
    await client.rules('EDI', { templateStandardId: 3, emailTemplateStandardId: 1 });
    const urls = fake.apiRequests.map((r) => new URL(r.url, 'https://x'));
    expect(urls[0]!.searchParams.get('channel')).toBe('eBrevWeMail');
    expect(urls[0]!.searchParams.get('templateStandardId')).toBe('0');
    expect(urls[1]!.searchParams.get('templateStandardId')).toBe('3');
    expect(urls[1]!.searchParams.get('emailTemplateStandardId')).toBe('1');
  });

  it('documentExample sends channels', async () => {
    fake = await serve(`${V}/document`, fixture('document-edi.json'));
    const { client } = testClient(pki, fake);
    await client.documentExample({ channels: ['EDI', 'eMail'] });
    expect(new URL(fake.apiRequests[0]!.url, 'https://x').searchParams.get('channels')).toBe('EDI,eMail');
  });
});

describe('R6 schemas', () => {
  it('rules tree with one dependency level', () => {
    const leaf = {
      id: '227', tag: 'EBrevWeMail', parameter: 'Document.X', isRequired: false, isOptional: true, ruleCriterias: null,
      expectedPattern: null, exampleValue: null, hasDependencies: false, dependencyOperator: null, dependencies: [],
    };
    const parent = { ...leaf, id: '226', hasDependencies: true, dependencyOperator: 'AnyRequired', dependencies: [leaf], extraKey: 1 };
    const parsed = rulesResponseSchema.parse({ channel: 'eBrevWeMail', templateStandardId: null, emailTemplateStandardId: null, rules: [parent] });
    expect(parsed.rules[0]!.dependencies[0]!.dependencies).toEqual([]);
    expect(parsed.rules[0]!.dependencyOperator).toBe('AnyRequired');
    expect(parsed.rules[0]!.dependencies[0]!.ruleCriterias ?? []).toEqual([]);
  });
});

describe('R6 channels and validate behaviour', () => {
  it('unknown channel value survives', async () => {
    fake = await serve(`${V}/channels`, JSON.stringify(['eBrevWeMail', 'FutureChannel']));
    const { client } = testClient(pki, fake);
    const result = await client.channels();
    expect(result).toEqual(['eBrevWeMail', 'FutureChannel']);
  });

  it('channels(actionId) sends the agreement id as query', async () => {
    const g = randomUUID();
    fake = await serve(`${V}/channels`, fixture('channels.json'));
    const { client } = testClient(pki, fake);
    await client.channels(g);
    expect(fake.apiRequests[0]!.url).toBe(`${V}/channels?actionId=${g}`);
  });

  it('validate request is checked before sending', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => { res.writeHead(204); res.end(); } });
    const { client } = testClient(pki, fake);
    const { actionId: _drop, ...noAction } = validBody();
    const e1 = await rejection(client.validateInvoice(noAction as never));
    expect(e1).toBeInstanceOf(RequestValidationError);
    expect((e1 as RequestValidationError).message).toContain('actionId');
    const e2 = await rejection(client.validateInvoice({ ...validBody(), consignmentId: 'short' }));
    expect(e2).toBeInstanceOf(RequestValidationError);
    expect((e2 as RequestValidationError).message).toContain('consignmentId');
    const e3 = await rejection(client.validateInvoice({ ...validBody(), consignmentId: 'x'.repeat(51) }));
    expect(e3).toBeInstanceOf(RequestValidationError);
    expect(fake.requests).toHaveLength(0);
    await expect(client.validateInvoice({ ...validBody(), consignmentId: 'x'.repeat(10) })).resolves.toMatchObject({ ok: true });
    await expect(client.validateInvoice({ ...validBody(), consignmentId: 'x'.repeat(50) })).resolves.toMatchObject({ ok: true });
  });

  it('validate always sends test=true as PUT with the body', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 204, '') });
    const { client } = testClient(pki, fake);
    const body = validBody();
    await client.validateInvoice(body);
    const r = fake.apiRequests[0]!;
    expect([r.method, r.url]).toEqual(['PUT', `${V}/validate?test=true`]);
    expect(JSON.parse(r.body)).toEqual(body);
  });

  it('validate 404 maps to agreement-not-found', async () => {
    const identity = canary('IDENT');
    const g = randomUUID();
    const msg = `ValidateInvoice | DtoGuid: ${randomUUID()} | CustomerContract was not found based on identityId '${identity}' and ActionId '${g}'.`;
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 404, { message: msg, compositeFault: null }) });
    const { client } = testClient(pki, fake);
    const err = await rejection(client.validateInvoice({ ...validBody(), actionId: g }));
    expect(err).toBeInstanceOf(AgreementNotFoundError);
    expect([(err as AgreementNotFoundError).status, (err as AgreementNotFoundError).actionId]).toEqual([404, g]);
    expect((err as Error).message).not.toContain(identity);
    expect((err as AgreementNotFoundError).message).not.toContain(identity);
  });

  it('validate 400 with faults (live shape)', async () => {
    const dto = randomUUID();
    const body = {
      message: `ValidateInvoice | DtoGuid: ${dto} | CreateInvoiceDto: Document is not valid.`,
      compositeFault: {
        faults: [{
          faultCode: null, explanationText: `ValidateInvoice | DtoGuid: ${dto} | CreateInvoiceDto: Document is not valid.`,
          paramValues: [
            { param: '#2:Document.DocumentHeader.TimeStamp', value: 'Required | ExpectedPattern: ^x$ | ExampleValue: 2021-02-03T04:05:06Z' },
            { param: '#105:Template0:Document.Invoice.AdditionalDocumentReference[].Id.Value', value: 'Required | ArrayWithValidItemsExpected' },
          ],
        }],
      },
    };
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 400, body) });
    const { client } = testClient(pki, fake);
    const err = await rejection(client.validateInvoice(validBody()));
    expect(err).toBeInstanceOf(ValidationFailedError);
    const e = err as ValidationFailedError;
    expect(e.violations).toEqual([
      { ruleId: '2', tag: undefined, path: 'Document.DocumentHeader.TimeStamp', criteria: ['Required', 'ExpectedPattern: ^x$', 'ExampleValue: 2021-02-03T04:05:06Z'] },
      { ruleId: '105', tag: 'Template0', path: 'Document.Invoice.AdditionalDocumentReference[].Id.Value', criteria: ['Required', 'ArrayWithValidItemsExpected'] },
    ]);
    expect(e.message).not.toContain(dto);
    expect(e.message).not.toContain(dto);
  });

  it('validate 400 fixture keeps ", " inside one criterion', () => {
    const e = mapHttpError({ status: 400, contentType: 'application/json', body: fixture('error-errorresponse-400-faults.json') }, { profile: 'a', operation: 'validate' }) as ValidationFailedError;
    expect(e.violations.map((v) => v.ruleId)).toEqual(['2', '3']);
    expect(e.violations[1]!.criteria).toContain('ValidChannels: eBrevWeMail, EDI');
    expect(e.violations[1]!.path).toBe('Document.DocumentHeader.ChannelPriority');
  });

  it('validate 400 with spec shape (string paramValues)', () => {
    const body = JSON.stringify({ message: 'm', compositeFault: { faults: [{ faultCode: 'F1', explanationText: 'e', paramValues: ['Document.Invoice.Id'] }] } });
    const e = mapHttpError({ status: 400, contentType: 'application/json', body }, { profile: 'a', operation: 'validate' }) as ValidationFailedError;
    expect(e.violations).toEqual([{ ruleId: undefined, path: 'Document.Invoice.Id', criteria: [] }]);
    expect((e.faults[0] as { faultCode: string }).faultCode).toBe('F1');
  });

  it('engine exception inside a value is flagged', () => {
    const exc = "Unexpected error occurred when rule was validated: Value cannot be null. (Parameter 'source')";
    const body = JSON.stringify({
      message: 'm',
      compositeFault: { faults: [{ faultCode: null, explanationText: 'e', paramValues: [{ param: '#7:Document.Invoice.Id', value: `Required | ${exc}` }] }] },
    });
    const e = mapHttpError({ status: 400, contentType: 'application/json', body }, { profile: 'a', operation: 'validate' }) as ValidationFailedError;
    expect(e.violations[0]!.serverError).toBe(true);
    expect(e.violations[0]!.criteria).toEqual(['Required']);
    expect(JSON.stringify(e.violations)).not.toContain('Unexpected error');
  });

  it('validate 200 echo', async () => {
    const guid = randomUUID();
    const action = randomUUID();
    const echo = JSON.stringify({ isTest: true, guid, actionId: action, document: {} });
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 200, JSON.stringify(echo)) });
    const { client } = testClient(pki, fake);
    await expect(client.validateInvoice(validBody())).resolves.toEqual({ ok: true, guid, isTest: true, document: {} });
    await fake.close();
    fake = await startFakeApi({ pki, api: (_q, res) => { res.writeHead(204); res.end(); } });
    const again = testClient(pki, fake);
    await expect(again.client.validateInvoice(validBody())).resolves.toEqual({ ok: true });
  });
});

describe('track operations (03-02a)', () => {
  const T = '/rest/outputmanagement/tracktrace/v1';
  const reply = (body: unknown, type = 'application/json') => startFakeApi({ pki, api: (_q, res) => json(res, 200, body, type) });
  const page = { documents: [{ documentId: 'M8I4', extra: 'kept', channels: [] }], lastDocuments: true };
  const only = (f: FakeApi) => f.apiRequests.map((r) => [r.method, r.url.split('?')[0], Object.fromEntries(new URL(r.url, 'https://x').searchParams)]);

  it('trackDocuments sends exactly the given filter, GET, and keeps extra keys (lenient)', async () => {
    fake = await reply(page);
    const { client } = testClient(pki, fake);
    await expect(client.trackDocuments({ invoiceNumber: 'INV-1' })).resolves.toEqual(page);
    expect(only(fake)).toEqual([['GET', `${T}/document/documents`, { invoiceNumber: 'INV-1' }]]);
  });
  it('trackDocuments passes cursor and channelId, and no key that was not given', async () => {
    fake = await reply(page);
    const { client } = testClient(pki, fake);
    await client.trackDocuments({ extDocumentId: 'ext_1.a-b', lastDocumentId: 'M8K0', channelId: 9 });
    await client.trackDocuments({ documentId: 'M8I4' });
    expect(only(fake)).toEqual([
      ['GET', `${T}/document/documents`, { extDocumentId: 'ext_1.a-b', lastDocumentId: 'M8K0', channelId: '9' }],
      ['GET', `${T}/document/documents`, { documentId: 'M8I4' }],
    ]);
  });
  it('trackDocuments unwraps a JSON string body', async () => {
    fake = await reply(JSON.stringify(JSON.stringify(page)), 'text/plain');
    const { client } = testClient(pki, fake);
    await expect(client.trackDocuments({ invoiceNumber: 'INV-1' })).resolves.toEqual(page);
  });
  it('trackDocuments reads documents: null (no match yet, spec nullable) as an empty page', async () => {
    fake = await reply({ documents: null, lastDocuments: true });
    await expect(testClient(pki, fake).client.trackDocuments({ invoiceNumber: 'a' })).resolves.toEqual({ documents: [], lastDocuments: true });
  });
  it('trackDocuments rejects a body without the list or the flag', async () => {
    fake = await reply({ documents: 'x', lastDocuments: true });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.trackDocuments({ invoiceNumber: 'a' }))).toMatchObject({ kind: 'schema' });
    await fake.close();
    fake = await reply({ documents: [] });
    expect(await rejection(testClient(pki, fake).client.trackDocuments({ invoiceNumber: 'a' }))).toMatchObject({ kind: 'schema' });
  });
  it('trackDocuments errors carry the fixed operation name and the profile', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 400, { message: 'x' }) });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.trackDocuments({ invoiceNumber: 'a' }))).toMatchObject({ profile: 'a', operation: 'trackDocuments' });
  });
  it('trackHistory builds document/<id>/documentinfohistory with the id path-encoded', async () => {
    fake = await reply({ status: 'Delivered', channels: [], extra: 1 });
    const { client } = testClient(pki, fake);
    await expect(client.trackHistory('M8I4')).resolves.toEqual({ status: 'Delivered', channels: [], extra: 1 });
    await client.trackHistory('a/b c');
    expect(fake.apiRequests.map((r) => [r.method, r.url])).toEqual([
      ['GET', `${T}/document/M8I4/documentinfohistory`],
      ['GET', `${T}/document/a%2Fb%20c/documentinfohistory`],
    ]);
  });
  it('trackHistory unwraps a JSON string body and errors name the operation', async () => {
    fake = await reply(JSON.stringify(JSON.stringify({ status: 'S' })), 'text/plain');
    const { client } = testClient(pki, fake);
    await expect(client.trackHistory('M8I4')).resolves.toEqual({ status: 'S' });
    await fake.close();
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 400, { message: 'x' }) });
    expect(await rejection(testClient(pki, fake).client.trackHistory('M8I4'))).toMatchObject({ operation: 'trackHistory' });
  });
});

describe('channel lookup operations', () => {
  const CL = '/rest/outputmanagement/channellookup/v1';
  const cid = randomUUID();
  const run = async (api: Parameters<typeof startFakeApi>[0]['api'], f: (c: ReturnType<typeof testClient>['client']) => Promise<unknown>, o: Parameters<typeof testClient>[2] = {}) => {
    fake = await startFakeApi({ pki, api });
    const t = testClient(pki, fake, o);
    return { out: await f(t.client), fake };
  };

  it('channelLookup POSTs channels and candidates (TEST, no allowWrite) and returns the correlation id', async () => {
    const { out, fake: f } = await run((_q, res) => json(res, 201, { correlationId: cid }), (c) => c.channelLookup({ channels: ['Kivra'], candidates: ['a1', 'b2'] }));
    expect(out).toMatchObject({ correlationId: cid });
    const r = f.apiRequests[0]!;
    expect([r.method, r.url]).toEqual(['POST', `${CL}/lookup`]);
    expect(JSON.parse(r.body)).toEqual({ channels: ['Kivra'], candidates: ['a1', 'b2'] });
  });

  it('channelLookup checks the request before any I/O', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 201, { correlationId: cid }) });
    const { client } = testClient(pki, fake);
    for (const bad of [{ channels: [], candidates: ['a'] }, { channels: ['K'], candidates: [] }, { channels: ['a', 'b', 'c', 'd', 'e'], candidates: ['a'] }, { channels: ['K'], candidates: Array.from({ length: 1001 }, (_, i) => `c${i}`) }]) {
      expect(await rejection(client.channelLookup(bad))).toBeInstanceOf(RequestValidationError);
    }
    for (const bad of [{ channels: ['bad channel!'], candidates: ['a'] }, { channels: ['K'], candidates: ['x'.repeat(41)] }]) {
      expect(await rejection(client.channelLookup(bad))).toBeInstanceOf(RequestValidationError); // the tool's limits, one shared schema
    }
    expect(fake.requests).toHaveLength(0);
    await expect(client.channelLookup({ channels: ['K'], candidates: Array.from({ length: 1000 }, (_, i) => `c${i}`) })).resolves.toMatchObject({ correlationId: cid });
  });

  it('a malformed POST answer is a schema error, not a crash', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 201, { nope: 1 }) });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.channelLookup({ channels: ['K'], candidates: ['a'] }))).toMatchObject({ kind: 'schema' });
  });

  it('channelLookupResult GETs the encoded id and keeps extra keys', async () => {
    const body = { customerId: 'x', results: [{ channel: 'Kivra', matchedCandidates: ['a1'], error: '' }] };
    const { out, fake: f } = await run((_q, res) => json(res, 200, body), (c) => c.channelLookupResult('a b/c'));
    expect(out).toMatchObject(body);
    expect(f.apiRequests[0]!.url).toBe(`${CL}/lookup/a%20b%2Fc`);
  });

  it('result error may be null or absent; a missing results array is a schema error', async () => {
    const ok = await run((_q, res) => json(res, 200, { results: [{ channel: 'K', matchedCandidates: [], error: null }, { channel: 'L', matchedCandidates: [] }] }), (c) => c.channelLookupResult('x'));
    expect(ok.out).toBeTruthy();
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 200, { customerId: 'x' }) });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.channelLookupResult('x'))).toMatchObject({ kind: 'schema' });
  });

  it('the JSON 404 of a lookup that is not completed is an AgreementNotFoundError (the tool treats it as not ready)', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 404, { message: 'No completed lookup found for CorrelationID: x' }) });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.channelLookupResult('x'))).toBeInstanceOf(AgreementNotFoundError);
  });

  it('candidates, the correlation id and upstream text reach no log line, error or onBlocked callback', async () => {
    const cand = canary('CAND');
    const upstream = canary('UP');
    const log = memoryLogger();
    const blocked: unknown[] = [];
    fake = await startFakeApi({ pki, api: (req, res) => (req.method === 'POST' ? json(res, 201, { correlationId: cid }) : json(res, 404, { message: `${upstream} ${cid}` })) });
    const { client } = testClient(pki, fake, { logger: log.logger, onBlocked: (b) => blocked.push(b) });
    await client.channelLookup({ channels: ['K'], candidates: [cand] });
    const err = await rejection(client.channelLookupResult(cid));
    for (const text of [log.text(), JSON.stringify(blocked), String(err), JSON.stringify(err)]) {
      expect(text).not.toContain(cand);
      expect(text).not.toContain(cid);
      expect(text).not.toContain(upstream);
    }
  });

  it('the POST is refused in prod before any request', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 201, { correlationId: cid }) });
    const { client } = testClient(pki, fake, { extra: { STRALFORS_ENV: 'prod' } });
    expect(await rejection(client.channelLookup({ channels: ['K'], candidates: ['a'] }))).toBeTruthy();
    expect(fake.requests).toHaveLength(0);
  });

  it('a 401 on the lookup POST is not replayed (one POST), the token is dropped for the next call', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 401, { message: 'no' }) });
    const { client } = testClient(pki, fake);
    const err = await rejection(client.channelLookup({ channels: ['K'], candidates: ['a'] }));
    expect(err).toMatchObject({ kind: 'auth' });
    expect(fake.apiRequests.map((r) => r.method)).toEqual(['POST']);
    expect(fake.tokenRequests).toHaveLength(1);
  });

  it('a 401 on a GET is still replayed once with a fresh token', async () => {
    let n = 0;
    fake = await startFakeApi({ pki, api: (_q, res) => (n++ === 0 ? json(res, 401, { message: 'no' }) : json(res, 200, { results: [] })) });
    const { client } = testClient(pki, fake);
    await expect(client.channelLookupResult('x')).resolves.toMatchObject({ results: [] });
    expect(fake.apiRequests).toHaveLength(2);
    expect(fake.tokenRequests).toHaveLength(2);
  });

  it('the correlation id is masked by position in logs and blocked events, whatever it looks like', async () => {
    const log = memoryLogger();
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 404, { message: 'x' }) });
    const { client } = testClient(pki, fake, { logger: log.logger });
    for (const id of ['lookup-key-alpha', 'a b/c', 'plainword']) await rejection(client.channelLookupResult(id));
    for (const id of ['lookup-key-alpha', 'a b', 'plainword', 'a%20b%2Fc']) expect(log.text()).not.toContain(id);
    expect(log.text()).toContain('/channellookup/v1/lookup/*');
  });

  it('a correlation id that is not well-formed UTF-16 is a schema error, not a URIError', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 201, '{"correlationId":"\\ud800"}', 'application/json') });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.channelLookup({ channels: ['K'], candidates: ['a'] }))).toMatchObject({ kind: 'schema' });
    expect(fake.apiRequests).toHaveLength(1); // the POST only: nothing was polled
  });
});

describe('extended channel lookup operations (11-01)', () => {
  const CL = '/rest/outputmanagement/channellookup/v1';
  const cid = randomUUID();
  const kivra = (ref = 'r1') => ({ referenceId: ref, kivraRecipient: { ssn: '190000000001' } });
  const full = () => ({
    candidates: [
      kivra('k1'),
      { referenceId: 'b2c', einvoiceB2CRecipient: { ssn: '1', issuerOrgNumber: '2', customerReference: '3', eInvoiceAddress: '4', firstName: 'A', lastName: 'B', addressLine1: 'C', addressLine2: 'D', city: 'E', countryCode: 'SE', zipCode: '1', emailAddress: 'a@b.c', birthday: '2000-01-01', phoneNumber: '+1' } },
      { referenceId: 'b2b', einvoiceB2BRecipient: { lookupId: '1', format: 'INVOICE', iso6523Code: '0007' } },
      { referenceId: 'both', kivraRecipient: { ssn: '1' }, billoRecipient: { ssn: '1' } },
    ],
    subCustomers: ['s1'],
  });
  const run = async (api: Parameters<typeof startFakeApi>[0]['api'], f: (c: ReturnType<typeof testClient>['client']) => Promise<unknown>, o: Parameters<typeof testClient>[2] = {}) => {
    fake = await startFakeApi({ pki, api });
    const t = testClient(pki, fake, o);
    return { out: await f(t.client), fake };
  };

  it.each(['test', 'prod'] as const)('extendedLookup POSTs the body as given, no query, and returns the correlation id (%s)', async (env) => {
    const body = full();
    const { out, fake: f } = await run((_q, res) => json(res, 201, { correlationId: cid }), (c) => c.extendedLookup(body), { extra: { STRALFORS_ENV: env } });
    expect(out).toEqual({ correlationId: cid });
    const r = f.apiRequests[0]!;
    expect([r.method, r.url]).toEqual(['POST', `${CL}/extendedlookup`]);
    expect(JSON.parse(r.body)).toEqual(body);
  });

  it('extendedLookup checks the request before any I/O and names paths only', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 201, { correlationId: cid }) });
    const { client } = testClient(pki, fake);
    const secret = canary('SSN');
    const bad: unknown[] = [
      { candidates: [] },
      { candidates: Array.from({ length: 1001 }, (_, i) => kivra(`r${i}`)) },
      { candidates: [{ referenceId: '', kivraRecipient: { ssn: secret } }] },
      { candidates: [kivra('same'), kivra('same')] },
      { candidates: [{ referenceId: 'none' }] },
      { candidates: [{ referenceId: 'x', kivraRecipient: { ssn: secret, extra: 'y' } }] },
      { candidates: [{ ...kivra(), unknown: { ssn: secret } }] },
      { candidates: [kivra()], other: 1 },
      { candidates: [{ referenceId: 'x', kivraRecipient: { ssn: 1 } }] },
      { candidates: [{ referenceId: 'x'.repeat(101), kivraRecipient: { ssn: secret } }] },
      { candidates: [{ referenceId: 'x', einvoiceB2CRecipient: { firstName: secret + 'x'.repeat(200) } }] },
      { candidates: [kivra()], subCustomers: Array.from({ length: 101 }, () => 's') },
      { candidates: [kivra()], subCustomers: ['x'.repeat(101)] },
    ];
    for (const b of bad) {
      const err = await rejection(client.extendedLookup(b as never));
      expect(err, JSON.stringify(b).slice(0, 80)).toBeInstanceOf(RequestValidationError);
      expect(String(err) + JSON.stringify(err)).not.toContain(secret);
    }
    expect(fake.requests).toHaveLength(0);
    await expect(client.extendedLookup({ candidates: Array.from({ length: 1000 }, (_, i) => kivra(`r${i}`)) })).resolves.toEqual({ correlationId: cid });
  });

  it('a non-uuid correlation id from the POST is a schema error', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 201, { correlationId: 'not-a-uuid' }) });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.extendedLookup({ candidates: [kivra()] }))).toMatchObject({ kind: 'schema' });
  });

  it('extendedLookupResult GETs by uuid and reads null arrays as []', async () => {
    const body = { candidates: [{ referenceId: 'k1', availableInChannels: ['Kivra'], notAvailableInChannels: null }, { referenceId: null, availableInChannels: null, notAvailableInChannels: ['Billo', 'NewChannel'] }], channelErrors: null };
    const { out, fake: f } = await run((_q, res) => json(res, 200, body), (c) => c.extendedLookupResult(cid));
    expect(f.apiRequests[0]!.url).toBe(`${CL}/extendedlookup/${cid}`);
    expect(out).toEqual({ candidates: [{ referenceId: 'k1', availableInChannels: ['Kivra'], notAvailableInChannels: [] }, { referenceId: '', availableInChannels: [], notAvailableInChannels: ['Billo', 'NewChannel'] }], channelErrors: [] });
    const empty = await run((_q, res) => json(res, 200, {}), (c) => c.extendedLookupResult(cid));
    expect(empty.out).toEqual({ candidates: [], channelErrors: [] });
    const errs = await run((_q, res) => json(res, 200, { channelErrors: [{ channel: 'Kivra', error: 'x' }, { channel: 'Billo', error: null }] }), (c) => c.extendedLookupResult(cid));
    expect(errs.out).toEqual({ candidates: [], channelErrors: [{ channel: 'Kivra', error: 'x' }, { channel: 'Billo', error: '' }] });
  });

  it('extendedLookupResult refuses a non-uuid id before any I/O', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 200, {}) });
    const { client } = testClient(pki, fake);
    for (const id of ['x', `${cid}/x`, `${cid} `, '']) expect(await rejection(client.extendedLookupResult(id))).toBeInstanceOf(RequestValidationError);
    expect(fake.requests).toHaveLength(0);
  });

  it('the POST is not replayed on 401', async () => {
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 401, { message: 'no' }) });
    const { client } = testClient(pki, fake);
    expect(await rejection(client.extendedLookup({ candidates: [kivra()] }))).toMatchObject({ kind: 'auth' });
    expect(fake.apiRequests.map((r) => r.method)).toEqual(['POST']);
  });

  it.each([400, 404, 500])('a vendor %i that echoes candidate data reaches no message, JSON or log line', async (status) => {
    const ssn = canary('SSN');
    const name = canary('NAME');
    const ref = canary('REF');
    const echo = { message: `${ssn} ${name}`, title: ref, errors: { [`candidates[0].${ref}`]: [`${ssn} invalid`] }, compositeFault: { faults: [{ faultCode: 'x', explanationText: name, paramValues: [{ param: ref, value: ssn }] }] } };
    const log = memoryLogger();
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, status, echo) });
    const { client } = testClient(pki, fake, { logger: log.logger });
    const body = { candidates: [{ referenceId: ref, einvoiceB2CRecipient: { ssn, firstName: name } }] };
    const errs = [await rejection(client.extendedLookup(body)), await rejection(client.extendedLookupResult(cid))];
    for (const err of errs) {
      expect(err).toBeTruthy();
      for (const text of [String(err), JSON.stringify(err), log.text()]) for (const c of [ssn, name, ref, cid]) expect(text).not.toContain(c);
    }
  });

  it('the correlation id is masked in logs', async () => {
    const log = memoryLogger();
    fake = await startFakeApi({ pki, api: (_q, res) => json(res, 500, { message: 'x' }) });
    const { client } = testClient(pki, fake, { logger: log.logger });
    await rejection(client.extendedLookupResult(cid));
    expect(log.text()).not.toContain(cid);
    expect(log.text()).toContain('/channellookup/v1/extendedlookup/*');
  });
});
