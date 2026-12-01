import { SpanKind, SpanStatusCode, type Span } from '@opentelemetry/api';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type * as z from 'zod/v4';
import type { Audit, AuditInput, AuditReason } from '../audit/index.ts';
import type { Env, Principal } from '../auth/index.ts';
import { withSignal } from '../stralfors/abort.ts';
import { withPrincipal } from './context.ts';
import { ConfigError, StralforsError, type StralforsErrorKind } from '../stralfors/errors.ts';
import { setSafe, withSpan, type Telemetry } from '../telemetry/index.ts';
import { decide, visibleTools, type DenyReason, type PolicyContext, type ScopeHolder, type ToolSpec } from '../policy/index.ts';
import { UNKNOWN_PROFILE } from './profile.ts';

export interface ToolContext { principal: Principal; env: Env; allowWrite: boolean; prodValidateEnabled: boolean; visible: ToolSpec[] }

export interface ToolDef<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  spec: ToolSpec;
  title: string;
  description: string;
  inputSchema: I;
  outputSchema: O;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run(args: z.infer<I>, ctx: ToolContext): Promise<z.infer<O>>;
  /** A fixed code for the audit line of a successful call (send_invoice records its outcome); never a value from the result. */
  auditReason?(out: z.infer<O>): AuditReason;
}

export interface ProfileEnv { id: string; env: Env }
/**
 * `env` is the default env (STRALFORS_ENV). `envs` are the envs the server serves, default first (default `[env]`). `profiles` lists every
 * profile with its env (12-01); without it every call is decided with the default env, as on a single-env server.
 */
export interface RegistryDeps { env: Env; envs?: Env[]; profiles?: readonly ProfileEnv[]; allowWrite: boolean; prodValidateEnabled: boolean; audit: Audit; now?: () => number; /** The claims of the caller this registry serves; resolved per request by buildMcp, never process-wide. */ claims?: ScopeHolder; telemetry?: Telemetry; maxOutputBytes?: number }

export const DENIED_TEXT = (reason: DenyReason) => `not allowed: ${reason}`;
export const ERROR_TEXT = 'tool failed';
export const TOO_LARGE_TEXT = 'tool output too large; narrow the request';
export const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

export const KIND_TEXT = (kind: StralforsErrorKind) => `tool failed: ${kind}`;

/** What a tool may put on its own refusal: fixed codes only. `invalid_input` is reserved for SDK schema rejection (auditInvalid). */
export type InputReason = Extract<AuditReason, 'bad_input' | 'not_found' | 'timeout' | 'agreement_not_found' | 'scope'>;

/** A tool refusing its own arguments before any upstream call. message is a fixed text, never the argument value. */
export class ToolInputError extends Error {
  override readonly name = 'ToolInputError';
  /** The audit reason: a fixed code, never an argument value. */
  readonly reason: InputReason;
  constructor(message: string, reason: InputReason = 'bad_input') {
    super(message);
    this.reason = reason;
  }
}

const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });

/** The env and role rules alone: a read tool without a scope. */
// Stryker disable next-line all: equivalent, decide reads only `access`, and a spec without one passes every rule a read passes
const PLAIN_READ: ToolSpec = { name: 'read', access: 'read' };

/** The first of `envs` in which `tool` passes the policy for this caller, else undefined. */
export const reachableEnv = (ctx: Omit<PolicyContext, 'env'>, envs: readonly Env[], tool: ToolSpec = PLAIN_READ): Env | undefined => envs.find((env) => decide({ ...ctx, env, tool }).allow);

export interface Choice { env: Env; args: unknown; /** the configured id when one was chosen or named and known; never caller text (12-02) */ profile?: string; /** the caller named a profile it may not use but reaches another served env: an env / role denial reads as an unknown profile */ hide?: boolean }

/**
 * The one place a call's profile and env are chosen (12-01), before decide; decide, the args the tool gets and every label use this result.
 * A named known profile brings its env. With none named, the only profile whose env allows this tool for this caller is filled in, so the
 * tool sees an explicit id. Otherwise (an unknown name, no profile or several fit, a tool without a profile argument) the args stay as they
 * are, the env is the first served env the caller passes (else the default), and the tool's own resolveProfile answers "unknown profile"
 * or "profile is required": a PROD profile is never picked silently while a TEST one also fits.
 */
export function chooseProfile(def: ToolDef, args: unknown, principal: Principal, deps: RegistryDeps): Choice {
  const ctx = { principal, allowWrite: deps.allowWrite, prodValidateEnabled: deps.prodValidateEnabled, claims: deps.claims };
  const reached = reachableEnv(ctx, deps.envs ?? [deps.env]);
  const named = (Object(args) as { profile?: unknown }).profile;
  const fits = deps.profiles && 'profile' in def.inputSchema.shape
    ? deps.profiles.filter((p) => (named === undefined ? decide({ ...ctx, env: p.env, tool: def.spec }).allow : p.id === named))
    : [];
  const one = fits.length === 1 ? fits[0]! : undefined;
  if (one) return { env: one.env, profile: one.id, args: { ...(args as object), profile: one.id }, hide: reached !== undefined };
  // several fit and none was named: decide in an env where the tool is allowed, so the tool itself answers "profile is required"
  return { env: fits[0]?.env ?? reached ?? deps.env, args };
}

/** Policy re-check, one audit line, sanitised errors. Arguments and results never reach the audit. */
/** `signal` is the MCP request's abort signal: upstream requests the tool starts are aborted with it (CancelledError, audited `cancelled`). */
export async function callTool(def: ToolDef, args: unknown, principal: Principal, deps: RegistryDeps, visible?: ToolSpec[], signal?: AbortSignal): Promise<CallToolResult> {
  const choice = chooseProfile(def, args, principal, deps);
  const tel = deps.telemetry;
  if (!tel) return run(def, choice, principal, deps, visible, undefined, signal);
  return withSpan(tel.tracer, `mcp.tool ${def.spec.name}`, SpanKind.INTERNAL, { tool: def.spec.name, env: choice.env }, (span) => run(def, choice, principal, deps, visible, span, signal), () => 'error');
}

async function run(def: ToolDef, { env, args, hide, profile }: Choice, principal: Principal, deps: RegistryDeps, visible?: ToolSpec[], span?: Span, signal?: AbortSignal): Promise<CallToolResult> {
  const now = deps.now ?? Date.now;
  const start = now();
  const ctx = { principal, env, allowWrite: deps.allowWrite, prodValidateEnabled: deps.prodValidateEnabled, claims: deps.claims };
  const record = (r: Pick<AuditInput, 'outcome' | 'reason' | 'traceId'>) => {
    const ms = now() - start;
    deps.audit.record({ principal, tool: def.spec.name, env, ...(profile === undefined ? {} : { profile }), durationMs: Math.max(0, Math.round(ms)), ...r });
    const tel = deps.telemetry;
    if (!span || !tel) return;
    setSafe(span, { outcome: r.outcome, ...(r.reason === undefined ? {} : { 'error.type': r.reason }) });
    if (r.outcome === 'error') span.setStatus({ code: SpanStatusCode.ERROR });
    tel.instruments.toolCalls.add(1, { tool: def.spec.name, outcome: r.outcome, env });
    tel.instruments.toolDuration.record(Math.max(0, ms) / 1000, { tool: def.spec.name, outcome: r.outcome });
  };
  const d = decide({ ...ctx, tool: def.spec });
  if (!d.allow) {
    record({ outcome: 'denied', reason: d.reason });
    // a named profile in an env the caller may not use reads like an unknown one (12-01 S1); only the audit keeps env / role
    return fail(hide && (d.reason === 'env' || d.reason === 'role') ? UNKNOWN_PROFILE : DENIED_TEXT(d.reason));
  }
  try {
    const out = await withPrincipal(principal, () => withSignal(signal, () => def.run(args as never, { ...ctx, visible: visible ?? visibleTools(ctx, [def.spec]) })));
    const body = JSON.stringify(out);
    if (Buffer.byteLength(body) > (deps.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)) { // refuse, never truncate: a half answer misleads
      record({ outcome: 'error', reason: 'too_large' });
      return fail(TOO_LARGE_TEXT);
    }
    const reason = def.auditReason?.(out);
    record({ outcome: 'allowed', ...(reason === undefined ? {} : { reason }) });
    return { content: [{ type: 'text', text: body }], structuredContent: out };
  } catch (e) {
    if (e instanceof ToolInputError) {
      record({ outcome: 'error', reason: e.reason });
      return fail(e.message);
    }
    if (e instanceof StralforsError) {
      record({ outcome: 'error', reason: e.kind, ...(e.traceId === undefined ? {} : { traceId: e.traceId }) });
      return fail(KIND_TEXT(e.kind));
    }
    record({ outcome: 'error', reason: 'error' });
    return fail(ERROR_TEXT);
  }
}

/** A scoped or write tool without claims would be denied on every call; fail at construction instead. Names only in the message. */
export const needsScope = (spec: ToolSpec): boolean => spec.requiredScope !== undefined || spec.access === 'write';
export function assertClaimsWired(tools: ToolDef[], claims?: unknown): void {
  for (const { spec } of tools) if (!claims && needsScope(spec)) throw new ConfigError(`tool ${spec.name} needs a scope but claims are not wired`);
}

/** Registers every tool the policy allows in at least one served env, each wrapped by callTool. */
export function registerAll(server: McpServer, principal: Principal, tools: ToolDef[], deps: RegistryDeps): ToolSpec[] {
  assertClaimsWired(tools, deps.claims);
  const ctx = { principal, allowWrite: deps.allowWrite, prodValidateEnabled: deps.prodValidateEnabled, claims: deps.claims };
  const visible = tools.map((t) => t.spec).filter((tool) => reachableEnv(ctx, deps.envs ?? [deps.env], tool) !== undefined);
  const shown = tools.filter((t) => visible.includes(t.spec));
  for (const def of shown) {
    server.registerTool(def.spec.name, { title: def.title, description: def.description, inputSchema: auditInvalid(def, principal, deps), outputSchema: def.outputSchema, annotations: def.annotations }, (args, extra) => callTool(def, args, principal, deps, visible, extra.mcpReq.signal));
  }
  return visible;
}

/**
 * The SDK validates input before the handler, so a schema failure never reaches callTool. This wraps the schema's own
 * Standard Schema `validate` (a public interface) and audits a failure as error/invalid_input; the issues and the
 * arguments are not looked at, and the SDK still produces the same rejection.
 */
function auditInvalid(def: ToolDef, principal: Principal, deps: RegistryDeps): ToolDef['inputSchema'] {
  return onInvalid(def.inputSchema, (v) => {
    // the env of a known named profile, else the default; the value itself is only compared, never recorded
    const known = deps.profiles?.find((p) => p.id === (Object(v) as { profile?: unknown }).profile);
    const env = known?.env ?? deps.env;
    deps.audit.record({ principal, tool: def.spec.name, env, ...(known ? { profile: known.id } : {}), outcome: 'error', reason: 'invalid_input', durationMs: 0 });
    deps.telemetry?.instruments.toolCalls.add(1, { tool: def.spec.name, outcome: 'error', env });
  });
}

/** Calls `failed` with the rejected value whenever the schema rejects it; the issues are never passed on. Shared with the prompt schemas. */
export function onInvalid<S extends { '~standard': { validate: (v: unknown) => unknown } }>(schema: S, failed: (value: unknown) => void): S {
  const std = schema['~standard'];
  const wrapped = new Proxy(std, { get: (t, k) => (k === 'validate' ? (v: unknown) => {
    const check = <R extends { issues?: unknown }>(r: R): R => {
      if (r.issues) failed(v);
      return r;
    };
    const r = t.validate(v) as { issues?: unknown } | Promise<{ issues?: unknown }>;
    return r instanceof Promise ? r.then(check) : check(r);
  } : Reflect.get(t, k)) });
  return new Proxy(schema, { get: (t, k) => (k === '~standard' ? wrapped : Reflect.get(t, k)) });
}
