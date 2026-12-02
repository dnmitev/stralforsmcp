import { McpServer, type AuthInfo, type McpServerFactory } from '@modelcontextprotocol/server';
import type { Audit } from '../audit/index.ts';
import type { Env, Principal } from '../auth/index.ts';
import { serverInfo as defaultInfo } from '../server-info.ts';
import type { ScopeHolder, ToolSpec } from '../policy/index.ts';
import type { Telemetry } from '../telemetry/index.ts';
import type { KnowledgeDoc } from '../knowledge/index.ts';
import { registerPrompts } from './prompts.ts';
import { registerKnowledgeResources } from './resources.ts';
import { assertClaimsWired, needsScope, reachableEnv, registerAll, type ProfileEnv, type ToolDef } from './tools.ts';

export interface McpDeps {
  /** the default env (STRALFORS_ENV) */
  env: Env;
  /** the envs the server serves, default first; default [env] (12-01) */
  envs?: Env[];
  /** every profile with its env; the env of a call follows its profile (12-01) */
  profiles?: readonly ProfileEnv[];
  allowWrite: boolean;
  prodValidateEnabled: boolean;
  /** Where claims come from: called once per request with that caller's AuthInfo. No source, or no claims for a caller, hides every scoped and write tool (fail closed). */
  claimsFor?: (authInfo: AuthInfo | undefined) => ScopeHolder | undefined;
  audit: Audit;
  tools: ToolDef[];
  serverInfo?: { name: string; version: string };
  now?: () => number;
  telemetry?: Telemetry;
  maxOutputBytes?: number;
  /** Docs loaded once at start; with a principal they become resources. Prompts need no knowledge. */
  knowledge?: { docs: KnowledgeDoc[] };
}

/** Resources and prompts stand in for a read tool: they are offered only to a principal for whom a plain read tool passes the policy (env, role). */
const KNOWLEDGE_ACCESS: ToolSpec = { name: 'knowledge', access: 'read' };

/** The per-request factory: cheap, no I/O, a fresh McpServer per call, only the caller's visible tools. No principal, no tools (fail closed). */
export function buildMcp(deps: McpDeps): McpServerFactory {
  assertClaimsWired(deps.tools, deps.claimsFor);
  return (ctx) => {
    const principal = ctx.authInfo?.extra?.principal as Principal | undefined;
    const server = new McpServer(deps.serverInfo ?? defaultInfo);
    const claims = deps.claimsFor?.(ctx.authInfo);
    const tools = claims ? deps.tools : deps.tools.filter((t) => !needsScope(t.spec));
    if (!principal) return server;
    registerAll(server, principal, tools, { env: deps.env, envs: deps.envs, profiles: deps.profiles, allowWrite: deps.allowWrite, prodValidateEnabled: deps.prodValidateEnabled, claims, audit: deps.audit, now: deps.now, telemetry: deps.telemetry, maxOutputBytes: deps.maxOutputBytes });
    // offered when a plain read passes in a served env; audited with the first such env (12-01)
    const env = reachableEnv({ principal, allowWrite: deps.allowWrite, prodValidateEnabled: deps.prodValidateEnabled, claims }, deps.envs ?? [deps.env], KNOWLEDGE_ACCESS);
    if (env) {
      if (deps.knowledge) registerKnowledgeResources(server, deps.knowledge.docs, principal, { env, audit: deps.audit });
      registerPrompts(server, principal, { env, audit: deps.audit });
    }
    return server;
  };
}
