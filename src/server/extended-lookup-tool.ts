import * as z from 'zod/v4';
import { currentSignal, withSignal } from '../stralfors/abort.ts';
import { BadRequestError, CancelledError } from '../stralfors/errors.ts';
import { mapExtended } from '../stralfors/extended-lookup.ts';
import type { StralforsClient } from '../stralfors/index.ts';
import { extendedLookupRequest } from '../stralfors/operations.ts';
import { STILL_RUNNING } from './lookup-tool.ts';
import { resolveProfile } from './profile.ts';
import { ToolInputError, type ToolDef } from './tools.ts';

const POLL_MS = 1000;
const MAX_WAIT_MS = 20_000;
const DIGIT_RUN = /\d{6,}/; // a reference id comes back in the output: it must be a label, never a personal or organisation number

// Recipient data is personal data (ADR 0033): bounded by the client schema, never logged, audited, spanned, echoed or put in an error.
export const extendedLookupInput = extendedLookupRequest.extend({ profile: z.string().min(1).optional() }).superRefine((v, ctx) => {
  v.candidates.forEach((c, i) => {
    if (DIGIT_RUN.test(c.referenceId)) ctx.addIssue({ code: 'custom', path: ['candidates', i, 'referenceId'], message: 'a reference id is a label: no run of 6 or more digits' });
  });
});
const channelList = z.array(z.string());
export const extendedLookupOutput = z.object({
  profile: z.string(),
  results: z.array(z.object({ referenceId: z.string(), available: channelList, notAvailable: channelList, missing: z.literal(true).optional() })),
  failedChannels: z.array(z.object({ channel: z.string(), reason: z.enum(['not_configured', 'error']) })),
  unknownChannels: z.number(),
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
      'PROD only. For each candidate, give a referenceId (your own label: never a personal or organisation number) and recipient data per lookup channel (kivraRecipient, billoRecipient, einvoiceB2CRecipient, einvoiceB2BRecipient). Returns, per referenceId, the lookup channels where the recipient is available and where it is not; missing: true when the vendor gave no answer for it. A channel that failed is listed in failedChannels with a reason: not_configured (not set up for this client) or error. Recipient data is never stored, logged or returned by this server. A lookup takes seconds; the call waits about 20 s.',
    inputSchema: extendedLookupInput,
    outputSchema: extendedLookupOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args) {
      const { profile, client } = resolveProfile(deps.clients, args.profile);
      const deadline = now() + MAX_WAIT_MS; // one budget for the whole call, the POST included
      const budget = new AbortController(); // aborts whatever upstream request is in flight when the budget runs out
      const caller = currentSignal();
      const stop = timer(() => budget.abort(), MAX_WAIT_MS);
      try {
        return await withSignal(caller ? AbortSignal.any([caller, budget.signal]) : budget.signal, () => poll(args, profile, client, deadline));
      } catch (e) {
        if (e instanceof CancelledError && budget.signal.aborted && !caller?.aborted) throw new ToolInputError(STILL_RUNNING, 'timeout');
        throw e;
      } finally {
        stop();
      }
    },
  };

  async function poll(args: z.infer<typeof extendedLookupInput>, profile: string, client: Client, deadline: number): Promise<z.infer<typeof extendedLookupOutput>> {
    const { profile: _, ...request } = args;
    const { correlationId } = await client.extendedLookup(request);
    for (;;) {
      if (now() >= deadline) throw new ToolInputError(STILL_RUNNING, 'timeout');
      let answer;
      try {
        answer = await client.extendedLookupResult(correlationId);
      } catch (e) {
        if (!(e instanceof BadRequestError)) throw e; // 400 "invalid lookup" means not ready (or unknown, SD-041): keep polling, never POST again
        await sleep(Math.min(POLL_MS, Math.max(0, deadline - now()))); // never sleep past the budget
        continue;
      }
      const mapped = mapExtended(request.candidates.map((c) => c.referenceId), answer);
      return { profile, ...mapped, checkedAt: new Date(now()).toISOString() };
    }
  }
}
