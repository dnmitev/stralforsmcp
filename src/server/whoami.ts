import * as z from 'zod/v4';
import type { Env } from '../auth/index.ts';
import { decide } from '../policy/index.ts';
import type { ToolDef } from './tools.ts';

export const whoamiOutput = z.object({
  name: z.string(),
  role: z.enum(['dev', 'qa', 'pm']),
  envs: z.array(z.enum(['test', 'prod'])),
  env: z.enum(['test', 'prod']),
  tools: z.array(z.string()),
  profiles: z.array(z.strictObject({ id: z.string(), country: z.string(), env: z.enum(['test', 'prod']) })),
});

const SPEC = { name: 'whoami', access: 'read' } as const;

export interface ProfileInfo { id: string; country: string; env: Env }

/** Lists only the profiles the caller may use (env and role, 12-01); `defaultEnv` is reported as `env`, else the env of the call. */
export const createWhoami = (profiles: ProfileInfo[], defaultEnv?: Env): ToolDef<z.ZodObject<{}>, typeof whoamiOutput> => ({
  spec: { ...SPEC },
  title: 'Who am I',
  description: 'Returns the caller name, role, allowed environments, the deployment environment, the tools visible to the caller and the configured profiles.',
  inputSchema: z.object({}),
  outputSchema: whoamiOutput,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(_, ctx) {
    const reachable = profiles.filter((p) => decide({ ...ctx, env: p.env, tool: SPEC }).allow);
    return { name: ctx.principal.name, role: ctx.principal.role, envs: [...ctx.principal.envs], env: defaultEnv ?? ctx.env, tools: ctx.visible.map((t) => t.name), profiles: reachable.map((p) => ({ id: p.id, country: p.country, env: p.env })) };
  },
});
export const whoami = createWhoami([]);
