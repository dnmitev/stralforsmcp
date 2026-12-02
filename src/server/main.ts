import { readFileSync, realpathSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIndex, loadKnowledge } from '../knowledge/index.ts';
import { createAudit, fromBlocked, type Audit } from '../audit/index.ts';
import { createTokenStore, type Env } from '../auth/index.ts';
import { BusyError, ConfigError } from '../stralfors/errors.ts';
import { createClient, createLogger, loadConfig, type CreateClientOptions, type StralforsClient } from '../stralfors/index.ts';
import { createUpstreamLimit } from '../stralfors/limit.ts';
import { createListChannels } from './channels.ts';
import { serverInfo } from '../server-info.ts';
import { activeIds, createTelemetry, logMixin, upstreamInstrument, type Telemetry } from '../telemetry/index.ts';
import { currentPrincipal } from './context.ts';
import { text } from './guards.ts';
import { createHttpServer } from './http.ts';
import { buildMcp } from './mcp.ts';
import { createRulesCache } from './rules-cache.ts';
import { createChannelLookup } from './lookup-tool.ts';
import { createExtendedChannelLookup } from './extended-lookup-tool.ts';
import { createSearchDocs } from './search-tool.ts';
import { createTrackDocument } from './track-tool.ts';
import { createGetExampleInvoice, createGetRules } from './rules-tools.ts';
import { DEFAULT_MAX_OUTPUT_BYTES } from './tools.ts';
import { createRateLimiter } from './rate-limit.ts';
import { createSendInvoice } from './send-tool.ts';
import { createValidateInvoice } from './validate-tool.ts';
import { createWhoami } from './whoami.ts';

export interface StartDeps {
  readFile?: (path: string) => string;
  stderr?: { write(s: string): void };
  audit?: Audit;
  now?: () => number;
  /** limiter clock; must not step backwards (unlike wall-clock now, which token expiry needs) */
  monotonic?: () => number;
  onSignal?: (fn: () => void) => void;
  clientFactory?: (o: CreateClientOptions) => StralforsClient;
  /** directory of the shipped public docs; defaults to knowledge/public in the package (a test seam, not configuration) */
  knowledgePublicDir?: string;
  /** prebuilt telemetry (in-memory seams in tests); start() still owns its shutdown */
  telemetry?: Telemetry;
  /** test seam for the telemetry flush bound */
  timer?: typeof setTimeout;
}
export interface Started { port: number; metricsPort: number; close(): Promise<void> }
export const TELEMETRY_FLUSH_MS = 5_000;
export const CLIENT_CLOSE_MS = 3_000;

const HOSTNAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
// Allowlist entries: a hostname, or an IPv6 literal bare or bracketed (stored bracketed, as WHATWG URL reports it). No scheme, no port.
const entry = (h: string): string | undefined => {
  const m = /^\[(.*)\]$/.exec(h);
  const inner = m ? m[1]! : h;
  if (isIPv6(inner)) return inner.includes('%') ? undefined : new URL(`http://[${inner}]`).hostname; // canonical form, as the Host check sees it; zone ids are not valid in a Host header
  return m || !HOSTNAME.test(h) ? undefined : h.toLowerCase();
};
const list = (name: string, v: string): string[] => {
  const out = v.split(',').map((s) => s.trim()).filter(Boolean).map(entry);
  if (out.length === 0 || out.includes(undefined)) throw new ConfigError(`${name} is invalid`);
  return [...new Set(out as string[])];
};
const int = (name: string, v: string | undefined, def: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
  if (v === undefined) return def;
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < min || n > max) throw new ConfigError(`${name} is invalid`);
  return n;
};

// ':' separated, empty entries ignored, unset means none. ponytail: POSIX separator only (the image is Linux); Windows drive letters are not supported.
const overlayDirs = (v: string | undefined): string[] => (v ?? '').split(':').filter(Boolean);
const PUBLIC_DIR = fileURLToPath(new URL('../../knowledge/public', import.meta.url));

const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);
const level = (v: string | undefined): string => {
  if (v === undefined) return 'info';
  if (!LEVELS.has(v)) throw new ConfigError('MCP_LOG_LEVEL is invalid');
  return v;
};

const RATIO = /^(0|1|0?\.\d+|1\.0+)$/;
const ratio = (v: string | undefined): number => {
  if (v === undefined) return 0.1;
  if (!RATIO.test(v) || Number(v) > 1) throw new ConfigError('MCP_TRACE_SAMPLE_RATIO is invalid');
  return Number(v);
};
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const endpoint = (v: string | undefined, env: Record<string, string | undefined>): string | undefined => {
  if (!v) return undefined;
  try {
    const u = new URL(v);
    if (/^https?:$/.test(u.protocol) && !/[?#]/.test(v)) { // the exporter path is appended to the raw string: no query or fragment
      // the exporter reads these headers from process.env whatever the url, so check it and the supplied env: never send them in cleartext off the host
      if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname) && (env.OTEL_EXPORTER_OTLP_HEADERS || env.OTEL_EXPORTER_OTLP_TRACES_HEADERS || process.env.OTEL_EXPORTER_OTLP_HEADERS || process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS)) throw new ConfigError('OTEL_EXPORTER_OTLP_ENDPOINT must be https when OTLP headers are set');
      return v;
    }
  } catch (e) {
    if (e instanceof ConfigError) throw e;
  }
  throw new ConfigError('OTEL_EXPORTER_OTLP_ENDPOINT is invalid');
};

export async function start(env: Record<string, string | undefined>, deps: StartDeps = {}): Promise<Started> {
  const file = env.MCP_TOKEN_LIST_FILE;
  if (!file) throw new ConfigError('missing MCP_TOKEN_LIST_FILE');
  if (!env.MCP_HOSTNAMES) throw new ConfigError('missing MCP_HOSTNAMES');
  const hosts = list('MCP_HOSTNAMES', env.MCP_HOSTNAMES);
  const origins = env.MCP_ORIGINS === undefined ? hosts : list('MCP_ORIGINS', env.MCP_ORIGINS);
  const port = int('MCP_PORT', env.MCP_PORT, 3000, 0, 65535); // ponytail: 0 is accepted outside tests too (random port); harmless
  const maxBodyBytes = int('MCP_MAX_BODY_BYTES', env.MCP_MAX_BODY_BYTES, 1_048_576, 1);
  const drainMs = int('MCP_DRAIN_MS', env.MCP_DRAIN_MS, 10_000, 0);
  if (env.STRALFORS_ENV !== 'test' && env.STRALFORS_ENV !== 'prod') throw new ConfigError('STRALFORS_ENV is invalid');
  if (env.STRALFORS_ALLOW_WRITE !== undefined && env.STRALFORS_ALLOW_WRITE !== 'true' && env.STRALFORS_ALLOW_WRITE !== 'false') throw new ConfigError('STRALFORS_ALLOW_WRITE is invalid');
  if (env.STRALFORS_ENV === 'prod' && env.STRALFORS_ALLOW_WRITE === 'true') throw new ConfigError('write is never allowed in prod (STRALFORS_ALLOW_WRITE)');
  const metricsPort = int('MCP_METRICS_PORT', env.MCP_METRICS_PORT, 9464, 0, 65535);
  const metricsHost = env.MCP_METRICS_HOST ?? '0.0.0.0';
  if (!metricsHost.trim()) throw new ConfigError('MCP_METRICS_HOST is invalid');
  const sampleRatio = ratio(env.MCP_TRACE_SAMPLE_RATIO);
  const otlpEndpoint = endpoint(env.OTEL_EXPORTER_OTLP_ENDPOINT, env);
  const logLevel = level(env.MCP_LOG_LEVEL);
  const perMinute = int('MCP_RATE_PER_MINUTE', env.MCP_RATE_PER_MINUTE, 120, 1);
  const burst = int('MCP_RATE_BURST', env.MCP_RATE_BURST, 30, 1);
  const maxOutputBytes = int('MCP_TOOL_OUTPUT_MAX_BYTES', env.MCP_TOOL_OUTPUT_MAX_BYTES, DEFAULT_MAX_OUTPUT_BYTES, 1);
  const rulesCacheS = int('MCP_RULES_CACHE_S', env.MCP_RULES_CACHE_S, 3600, 0, 86_400);
  const upstreamConcurrency = int('MCP_UPSTREAM_CONCURRENCY', env.MCP_UPSTREAM_CONCURRENCY, 16, 1, 1000);
  const readyDelayMs = int('MCP_READY_DELAY_MS', env.MCP_READY_DELAY_MS, 0, 0, 120_000);
  const heartbeatS = int('MCP_HEARTBEAT_S', env.MCP_HEARTBEAT_S, 60, 0, 3600);
  const staleAfterMs = int('MCP_TOKEN_STALE_MS', env.MCP_TOKEN_STALE_MS, 900_000, 1);

  const now = deps.now ?? Date.now;
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const stderr = deps.stderr ?? process.stderr;
  const config = loadConfig(env, { readFileSync: (p) => readFile(p) }); // before the store: a config error leaves nothing to close
  if (Object.keys(config.profiles).length === 0) throw new ConfigError('STRALFORS_PROFILES is empty');
  const deploy: Env = config.env;
  const allowWrite = config.allowWrite;
  const logger = createLogger({ level: logLevel, destination: stderr, mixin: logMixin });
  const telemetry = deps.telemetry ?? createTelemetry({ serviceVersion: serverInfo.version, env: deploy, sampleRatio, otlpEndpoint });
  const timer = deps.timer ?? setTimeout;
  const shutdownTelemetry = async () => {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([telemetry.shutdown(), new Promise<never>((_, rej) => void (t = timer(() => rej(new Error('timeout')), TELEMETRY_FLUSH_MS)).unref?.())]);
    } finally {
      clearTimeout(t);
    }
  };
  let store: ReturnType<typeof createTokenStore>;
  try {
    store = createTokenStore({
      read: () => readFile(file), now, staleAfterMs, log: logger,
      onStale: () => logger.warn({}, 'token_list.stale'),
      onReload: (r) => telemetry.instruments.tokenReloads.add(1, { outcome: r.ok ? 'ok' : 'failed' })
    });
  } catch (e) { // a malformed list: release the telemetry owner so a caller that retries can register a new one
    await shutdownTelemetry().catch(() => undefined);
    throw e;
  }
  telemetry.instruments.observeStale(store.staleMs);
  const audit = deps.audit ?? createAudit({ destination: process.stdout, now, otelTraceId: () => activeIds()?.trace_id });
  const clients = new Map<string, StralforsClient>();
  const make = deps.clientFactory ?? createClient;
  const upstreamLimit = createUpstreamLimit(upstreamConcurrency); // one cap shared by every profile's client in this pod
  /** true when some client's close rejected, even if another is still unfinished; an unfinished close (abandoned after CLIENT_CLOSE_MS) is not an error */
  const closeClients = async () => {
    let t: ReturnType<typeof setTimeout> | undefined;
    let failed = false;
    try {
      // Stryker disable next-line OptionalChaining: equivalent under test, every timer double returns a handle with unref(); the optional call only tolerates one without
      await Promise.race([Promise.all([...clients.values()].map((c) => (async () => c.close())().catch(() => void (failed = true)))), new Promise<void>((r) => void (t = timer(() => r(), CLIENT_CLOSE_MS)).unref?.())]);
      return failed;
    } finally {
      clearTimeout(t);
    }
  };
  const metrics: Server = createServer((req, res) => {
    let path: string | undefined;
    try {
      path = new URL(req.url ?? '/', 'http://x').pathname;
    } catch { /* malformed target, e.g. '//' */ }
    if (req.method === 'GET' && path === '/metrics') return telemetry.metricsHandler(req, res);
    const r = path === undefined ? text(400, 'bad request') : text(404, 'not found');
    res.writeHead(r.status, r.headers).end(r.body);
  });
  const closeMetrics = () => new Promise<void>((r) => {
    if (!metrics.listening) return r();
    metrics.close(() => r());
    metrics.closeAllConnections();
  });
  let srv: ReturnType<typeof createHttpServer>;
  let listening: { port: number };
  let metricsListening: number;
  try {
    // a counter of its own (not stralfors.requests, whose error ratio it would dilute), at 0 from the start so the alert sees the first block
    telemetry.instruments.writeBlocked.add(0);
    for (const { id, env: profileEnv } of Object.values(config.profiles)) {
      logger.info({ profile: id, env: profileEnv }, 'profile.env'); // which env each profile serves (12-01): id and env only
      clients.set(id, make({ config, profileId: id, logger, now, instrument: upstreamInstrument(telemetry), onBlocked: (e) => { telemetry.instruments.writeBlocked.add(1); audit.record({ ...fromBlocked(e), principal: currentPrincipal(), env: profileEnv, profile: e.profile }); }, onCredentialReload: (r) => telemetry.instruments.credentialReloads.add(1, { outcome: r.ok ? 'ok' : 'failed' }), upstreamLimit }));
    }
    if (allowWrite) {
      // write tools are listed only when a profile's real token holds the write scope (R-35): fetch each token once now, not on a request path
      await Promise.all([...clients].map(async ([id, c]) => c.token.get().then(() => undefined, () => logger.warn({ profile: id }, 'credentials.token_prefetch_failed'))));
    }
    // a request holds scope s when any profile's last fetched token holds it; send_invoice re-checks the chosen profile (ADR 0028). Cached claims only, never a fetch.
    const claimsFor = () => ({ hasScope: (s: string) => [...clients.values()].some((c) => c.token.peek()?.hasScope(s) ?? false) });
    const profiles = Object.values(config.profiles).map((p) => ({ id: p.id, country: p.country, env: p.env }));
    const cache = createRulesCache({ ttlMs: rulesCacheS * 1000, now });
    const { docs, warnings } = await loadKnowledge({ publicDir: deps.knowledgePublicDir ? resolve(deps.knowledgePublicDir) : PUBLIC_DIR, overlayDirs: overlayDirs(env.KNOWLEDGE_DIRS).map((d) => resolve(d)) });
    const skipped = warnings.filter((w) => w.source === 'public').map((w) => w.text); // public file names are safe to log; private ones are counted only
    logger[warnings.length ? 'warn' : 'debug']({}, `knowledge loaded: ${docs.length} docs, ${warnings.length} warnings${skipped.length ? ` (${skipped.join('; ')})` : ''}`); // silent unless a doc was skipped; the logger drops unlisted keys, so everything is in the message
    const tools = [createWhoami(profiles, deploy), createListChannels({ clients, config }), createGetRules({ clients, cache }), createGetExampleInvoice({ clients }), createValidateInvoice({ clients, config, cache }), createSendInvoice({ clients, config }), createTrackDocument({ clients, now }), createChannelLookup({ clients }), createExtendedChannelLookup({ clients }), createSearchDocs({ index: createIndex(docs) })];
    const limiter = createRateLimiter({ perMinute, burst, now: deps.monotonic ?? (() => performance.now()) });
    metricsListening = await new Promise<number>((resolve, reject) => {
      metrics.once('error', () => reject(new ConfigError('metrics listener failed (port in use or not permitted; see MCP_METRICS_PORT)'))); // the OS error carries the address: not forwarded
      metrics.listen(metricsPort, metricsHost, () => resolve((metrics.address() as { port: number }).port));
    });
    srv = createHttpServer({ store, audit, telemetry, monotonic: deps.monotonic, env: deploy, hosts, origins, maxBodyBytes, drainMs, readyDelayMs, timer: deps.timer, now, limiter, factory: buildMcp({ env: deploy, envs: config.envs, profiles: profiles.map(({ id, env }) => ({ id, env })), allowWrite, prodValidateEnabled: config.prodValidateEnabled, audit, tools, now, telemetry, maxOutputBytes, knowledge: { docs }, claimsFor }) });
    listening = await srv.listen(port, env.MCP_LISTEN_HOST ?? '0.0.0.0').catch(() => { // the OS error carries the address: not forwarded
      throw new ConfigError('HTTP listener failed (port in use or not permitted; see MCP_PORT)');
    });
    logger.debug({}, 'listening'); // the one line at debug: proves the level took effect; ports are not logged
  } catch (e) {
    await closeClients();
    await closeMetrics();
    await shutdownTelemetry().catch(() => undefined);
    store.close();
    throw e;
  }
  telemetry.instruments.observeCertExpiry(() => Math.min(...[...clients.values()].map((c) => (c.certExpiresAt() - now()) / 1000)));
  // Vendor heartbeat: never touches readiness. One warn per state change; no body or error text is logged.
  let closing: Promise<void> | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  if (heartbeatS > 0) {
    const last = new Map<string, boolean>();
    let state: 0 | 1 | undefined;
    const byEnv = new Map<Env, 0 | 1>();
    let busy = false; // one round at a time: a slow earlier round must not overwrite a newer result or log a stale recovery
    const probe = async () => {
      if (busy || closing) return;
      busy = true;
      try {
        // a probe refused by the full upstream cap (busy) says nothing about the vendor: keep the last value (first round: up, requests are in flight)
        // Stryker disable next-line ArrowFunction: equivalent, a rejected probe mapped to undefined instead of false is still falsy for every(Boolean)
        await Promise.all([...clients].map(async ([id, c]) => void last.set(id, await Promise.resolve().then(() => c.healthV1()).then((h) => h.status === 'UP', (e: unknown) => (e instanceof BusyError ? (last.get(id) ?? true) : false)))));
        if (closing) return; // a round that finishes during shutdown must not publish or log
        const next = [...last.values()].every(Boolean) ? 1 : 0;
        // one stralfors_up series per served env, each from that env's profiles only (12-01)
        for (const e of config.envs) byEnv.set(e, Object.values(config.profiles).every((p) => p.env !== e || last.get(p.id)) ? 1 : 0);
        if (next !== state) {
          if (next) logger.info({}, 'upstream.up');
          else logger.warn({}, 'upstream.down');
        }
        state = next;
      } finally {
        busy = false;
      }
    };
    for (const e of config.envs) telemetry.instruments.observeUp(() => byEnv.get(e), e);
    beat = setInterval(() => void probe(), heartbeatS * 1000);
    beat.unref();
  }
  const close = () => (closing ??= (async () => {
    let first: string | undefined;
    if (beat) clearInterval(beat);
    try {
      await srv.close();
    } finally {
      // ponytail: a probe already in flight keeps its socket until the upstream timeout (the probe runs outside any abort scope); run it under withSignal and abort here if shutdown ever waits on it
      if (await closeClients()) first = 'client close failed';
      await closeMetrics().catch(() => undefined);
      await shutdownTelemetry().catch(() => void (first ??= 'telemetry shutdown failed'));
      store.close();
    }
    if (first) throw new Error(first);
  })());
  const onSignal = deps.onSignal ?? ((fn) => {
    process.once('SIGTERM', fn);
    process.once('SIGINT', fn);
  });
  onSignal(() => void close().then(() => void (process.exitCode = 0), () => void (process.exitCode = 1)));
  return { port: listening.port, metricsPort: metricsListening, close };
}

// import.meta.main needs Node 24.2; engines requires 24.12
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  start(process.env).catch((e: unknown) => {
    process.stderr.write(`refusing to start: ${e instanceof ConfigError ? e.message : 'unexpected error'}\n`);
    process.exit(1);
  });
}
