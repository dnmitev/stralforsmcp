/** Pure: turns the vendor's extended lookup answer into result entries. No I/O; vendor text and unknown names never leave. */
import { failReason, type FailReason } from './lookup.ts';

export const LOOKUP_CHANNELS = ['Kivra', 'Billo', 'eInvoiceB2C', 'eInvoiceB2B'] as const;
/** A reference id comes back in the output: it must be a label, never a personal or organisation number. */
export const DIGIT_RUN = /\d{6,}/;
export interface ExtendedAnswer {
  candidates: readonly { referenceId: string; availableInChannels: readonly string[]; notAvailableInChannels: readonly string[] }[];
  channelErrors: readonly { channel: string; error: string }[];
}
export type ExtendedResult = { referenceId: string; available: string[]; notAvailable: string[]; missing?: true };

/**
 * With the caller's reference ids (start mode): one entry per id, in that order, `missing` when unanswered.
 * Without (read mode, a lookup this call did not start): one entry per vendor candidate, in vendor order; ids with a long digit run are dropped and counted.
 */
export function mapExtended(referenceIds: readonly string[] | undefined, answer: ExtendedAnswer): { results: ExtendedResult[]; failedChannels: { channel: string; reason: FailReason }[]; unknownChannels: number; hiddenResults: number } {
  let unknownChannels = 0;
  const canon = (name: string): string[] => {
    const known = LOOKUP_CHANNELS.find((c) => c.toLowerCase() === name.toLowerCase());
    if (known === undefined) unknownChannels++;
    return known === undefined ? [] : [known];
  };
  const names = (list: readonly string[]) => [...new Set(list.flatMap(canon))];
  const byRef = new Map<string, ExtendedAnswer['candidates'][number]>();
  for (const c of answer.candidates) if (!byRef.has(c.referenceId)) byRef.set(c.referenceId, c);
  const ids = referenceIds ?? [...byRef.keys()];
  const shown = referenceIds ?? ids.filter((id) => !DIGIT_RUN.test(id));
  const results = shown.map((referenceId): ExtendedResult => {
    const c = byRef.get(referenceId);
    return c ? { referenceId, available: names(c.availableInChannels), notAvailable: names(c.notAvailableInChannels) } : { referenceId, available: [], notAvailable: [], missing: true };
  });
  const failedChannels = answer.channelErrors.flatMap((e) => canon(e.channel).map((channel) => ({ channel, reason: failReason(e.error) })));
  return { results, failedChannels, unknownChannels, hiddenResults: ids.length - shown.length };
}
