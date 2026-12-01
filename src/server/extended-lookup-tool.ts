import * as z from 'zod/v4';
import { currentSignal, withSignal } from '../stralfors/abort.ts';
import { BadRequestError, CancelledError } from '../stralfors/errors.ts';
import { DIGIT_RUN, mapExtended } from '../stralfors/extended-lookup.ts';
import type { StralforsClient } from '../stralfors/index.ts';
import { correlationIdSchema, extendedLookupRequest } from '../stralfors/operations.ts';
import { STILL_RUNNING } from './lookup-tool.ts';
import { resolveProfile } from './profile.ts';
import { ToolInputError, type ToolDef } from './tools.ts';

const POLL_MS = 1000;
const MAX_WAIT_MS = 20_000;

// Recipient data is personal data (ADR 0033): bounded by the client schema, never logged, audited, spanned, echoed or put in an error.
// Two modes (ADR 0033 amendment): candidates start a lookup, correlationId reads one. Exactly one of them.
export const extendedLookupInput = extendedLookupRequest.partial().extend({ correlationId: correlationIdSchema.optional(), profile: z.string().min(1).optional() }).superRefine((v, ctx) => {
  if ((v.candidates === undefined) === (v.correlationId === undefined)) ctx.addIssue({ code: 'custom', path: ['candidates'], message: 'give either candidates (start a lookup) or correlationId (read one)' });
  if (v.subCustomers !== undefined && v.candidates === undefined) ctx.addIssue({ code: 'custom', path: ['subCustomers'], message: 'subCustomers only with candidates' });
  v.candidates?.forEach((c, i) => {
    if (DIGIT_RUN.test(c.referenceId)) ctx.addIssue({ code: 'custom', path: ['candidates', i, 'referenceId'], message: 'a reference id is a label: no run of 6 or more digits' });
  });
});
const channelList = z.array(z.string());
export const extendedLookupOutput = z.object({
  profile: z.string(),
  status: z.enum(['ready', 'running']),
  correlationId: correlationIdSchema,
  results: z.array(z.object({ referenceId: z.string(), available: channelList, notAvailable: channelList, missing: z.literal(true).optional() })),
  failedChannels: z.array(z.object({ channel: z.string(), reason: z.enum(['not_configured', 'error']) })),
  unknownChannels: z.number(),
  hiddenResults: z.number(),
  checkedAt: z.string(),
});

type Client = Pick<StralforsClient, 'extendedLookup' | 'extendedLookupResult'>;
export interface ExtendedLookupDeps {
  clients: ReadonlyMap<string, Client>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Starts the budget timer; returns its cancel. Default setTimeout (unref'd). */
  timer?: (fire: () => void, ms: number) => () => void;
}

export function createExtendedChannelLookup(deps: ExtendedLookupDeps): ToolDef<typeof extendedLookupInput, typeof extendedLookupOutput> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timer = deps.timer ?? ((fire: () => void, ms: number) => { const h = setTimeout(fire, ms); h.unref(); return () => clearTimeout(h); });
  return {
    spec: { name: 'extended_channel_lookup', access: 'extendedLookup' },
    title: 'Extended channel lookup',
    description:
      'PROD only. Two modes, give exactly one. Start: candidates, each with a referenceId (your own label: never a personal or organisation number) and recipient data per lookup channel (kivraRecipient, billoRecipient, einvoiceB2CRecipient, einvoiceB2BRecipient). Read: correlationId from an earlier answer, to read that lookup again without starting a new one. Every answer has status and correlationId. status ready: per referenceId, the lookup channels where the recipient is available and where it is not; missing: true when the vendor gave no answer for a referenceId you sent; in read mode referenceIds with 6 or more digits in a row are not shown (hiddenResults counts them). A channel that failed is listed in failedChannels with a reason: not_configured (not set up for this client) or error. status running: not finished within about 20 s; call again with the correlationId. running can also mean the correlationId is unknown or expired (the vendor answers both the same): if it is still running after about a minute, start a new lookup. Recipient data is never stored, logged or returned by this server.',
    inputSchema: extendedLookupInput,
    outputSchema: extendedLookupOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args) {
      const { profile, client } = resolveProfile(deps.clients, args.profile);
      const lookup: { id?: string } = { id: args.correlationId };
      const running = (id: string) => ({ profile, status: 'running' as const, correlationId: id, results: [], failedChannels: [], unknownChannels: 0, hiddenResults: 0, checkedAt: new Date(now()).toISOString() });
      const deadline = now() + MAX_WAIT_MS; // one budget for the whole call, the POST included
      const budget = new AbortController(); // aborts whatever upstream request is in flight when the budget runs out
      const caller = currentSignal();
      const stop = timer(() => budget.abort(), MAX_WAIT_MS);
      try {
        return (await withSignal(caller ? AbortSignal.any([caller, budget.signal]) : budget.signal, () => poll(args, profile, lookup, client, deadline))) ?? running(lookup.id!);
      } catch (e) {
        if (e instanceof CancelledError && budget.signal.aborted && !caller?.aborted) {
          if (lookup.id !== undefined) return running(lookup.id);
          throw new ToolInputError(STILL_RUNNING, 'timeout'); // the POST itself did not finish: there is no id to give back
        }
        throw e;
      } finally {
        stop();
      }
    },
  };

  /** Returns the ready answer, or undefined when the budget ran out with the lookup still pending. Never POSTs more than once; read mode never POSTs. */
  async function poll(args: z.infer<typeof extendedLookupInput>, profile: string, lookup: { id?: string }, client: Client, deadline: number) {
    const { candidates, subCustomers } = args;
    if (candidates !== undefined) lookup.id = (await client.extendedLookup(subCustomers === undefined ? { candidates } : { candidates, subCustomers })).correlationId;
    const correlationId = lookup.id!;
    for (;;) {
      if (now() >= deadline) return undefined;
      let answer;
      try {
        answer = await client.extendedLookupResult(correlationId);
      } catch (e) {
        if (!(e instanceof BadRequestError)) throw e; // 400 "invalid lookup" means not ready (or unknown, SD-041): keep polling, never POST again
        await sleep(Math.min(POLL_MS, Math.max(0, deadline - now()))); // never sleep past the budget
        continue;
      }
      const mapped = mapExtended(candidates?.map((c) => c.referenceId), answer);
      return { profile, status: 'ready' as const, correlationId, ...mapped, checkedAt: new Date(now()).toISOString() };
    }
  }
}
