import { createPrivateKey } from 'node:crypto';
import { Agent, request, type Dispatcher } from 'undici';
import type { Profile } from './config.ts';
import { CancelledError, ResponseTooLargeError, StralforsError, TimeoutError, TlsError, UpstreamError } from './errors.ts';

/** One keep-alive agent per profile. The key is checked eagerly so a wrong passphrase fails at startup, not at the first call. */
export function createAgent(profile: Profile, opts: { ca?: string } = {}): Dispatcher {
  try {
    createPrivateKey({ key: profile.key, passphrase: profile.passphrase });
  } catch {
    throw new TlsError(`cannot load client key of profile ${profile.id}`, { profile: profile.id });
  }
  return new Agent({
    connections: 8,
    connect: { cert: profile.cert, key: profile.key, passphrase: profile.passphrase, ca: opts.ca, rejectUnauthorized: true },
  });
}

const BASE = '/rest/outputmanagement/apiomni';
const PROD_READS = new Set(['/v2/apiinfo', '/v1/manage/health', '/v2/invoices/channels', '/v2/invoices/templates', '/v2/invoices/rules', '/v2/invoices/document'].map((p) => BASE + p));

const TT = '/rest/outputmanagement/tracktrace/v1/document/';
const trackRead = (path: string) => path === `${TT}documents` || new RegExp(`^${TT}[A-Za-z0-9]{1,10}/documentinfohistory$`).test(path);

// The one POST outside allowWrite: a Channel Lookup request creates no document and sends nothing. Exact path, no query, TEST only (PROD never reaches it).
const LOOKUP = '/rest/outputmanagement/channellookup/v1/lookup';
// Extended lookup (ADR 0033): served by the vendor on PROD only, creates no document, sends nothing. The only POST the PROD guard allows:
// exact path, no query. Its result is a GET by uuid.
const EXTENDED_LOOKUP = '/rest/outputmanagement/channellookup/v1/extendedlookup';
const extendedRead = (path: string) => /^\/rest\/outputmanagement\/channellookup\/v1\/extendedlookup\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(path);
// The one route allowWrite opens: sending an invoice. Exact path, no query, TEST only (ADR 0001 amendment, ADR 0028).
const SEND = `${BASE}/v2/invoices/true`;

export function isAllowed(policy: { env: 'test' | 'prod'; allowWrite: boolean; prodValidateEnabled: boolean }, method: string, pathWithQuery: string): boolean {
  const u = new URL(pathWithQuery, 'http://x');
  const path = u.pathname;
  const m = method.toUpperCase();
  // the vendor binds query keys case-insensitively (.NET case folding, first value wins), so no key may sit next to the flag: the dry run is
  // exactly `?test=true` and nothing else (R-33, R-45)
  const dryRun = m === 'PUT' && path === `${BASE}/v2/invoices/validate` && u.search === '?test=true';
  const extendedStart = m === 'POST' && path === EXTENDED_LOOKUP && u.search === '';
  if (policy.env === 'prod') return (m === 'GET' && (PROD_READS.has(path) || trackRead(path) || extendedRead(path))) || extendedStart || (dryRun && policy.prodValidateEnabled);
  if (m === 'GET' || dryRun || extendedStart || (m === 'POST' && path === LOOKUP && u.search === '')) return true;
  return policy.allowWrite && m === 'POST' && path === SEND && u.search === ''; // fail closed: the flag opens the send route and nothing else
}

export interface Raw {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bytes: number;
}

const TLS_CODE = /^(ERR_SSL|ERR_TLS|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|CERT_)/;
// ponytail: TLS 1.3 reports a rejected client cert as a reset/closed socket, so those count as TLS until the agent has had one HTTP response;
// afterwards they are keep-alive races (upstream). A reset on a first request that is not TLS is still misreported.
const RESET_CODE = /^(ECONNRESET|UND_ERR_SOCKET)/;
const proven = new WeakSet<Dispatcher>();

/** One request with an overall timeout and a body cap enforced while streaming. Throws StralforsError only. */
export async function send(
  agent: Dispatcher,
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number; maxBytes: number; signal?: AbortSignal },
): Promise<Raw> {
  const timeout = AbortSignal.timeout(init.timeoutMs);
  const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
  try {
    const res = await request(url, { dispatcher: agent, method: init.method as Dispatcher.HttpMethod, headers: init.headers, body: init.body, signal });
    proven.add(agent); // any HTTP response proves the handshake
    if (Number([res.headers['content-length']].flat()[0]) > init.maxBytes) {
      res.body.destroy();
      throw new ResponseTooLargeError(`response exceeds ${init.maxBytes} bytes`);
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += (chunk as Buffer).length;
      if (bytes > init.maxBytes) {
        // Stryker disable next-line CallExpression: leaving the for-await by a throw destroys the stream anyway; the call only makes that explicit
        res.body.destroy();
        throw new ResponseTooLargeError(`response exceeds ${init.maxBytes} bytes`);
      }
      chunks.push(chunk as Buffer);
    }
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), bytes };
  } catch (e) {
    if (e instanceof StralforsError) throw e;
    if (timeout.aborted) throw new TimeoutError(`no complete response within ${init.timeoutMs} ms`);
    if (signal.aborted) throw new CancelledError('request cancelled by the caller');
    const err = e as { code?: string; cause?: { code?: string } };
    const code = err.code ?? err.cause?.code ?? '';
    if (TLS_CODE.test(code) || (RESET_CODE.test(code) && !proven.has(agent))) throw new TlsError(`TLS failure (${code})`);
    throw new UpstreamError(`network error (${code})`);
  }
}
