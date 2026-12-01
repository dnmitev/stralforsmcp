/** Pure: turns the vendor's extended lookup answer into one entry per input reference id. No I/O; vendor text and unknown names never leave. */
import { failReason, type FailReason } from './lookup.ts';

export const LOOKUP_CHANNELS = ['Kivra', 'Billo', 'eInvoiceB2C', 'eInvoiceB2B'] as const;
export interface ExtendedAnswer {
  candidates: readonly { referenceId: string; availableInChannels: readonly string[]; notAvailableInChannels: readonly string[] }[];
  channelErrors: readonly { channel: string; error: string }[];
}
export type ExtendedResult = { referenceId: string; available: string[]; notAvailable: string[]; missing?: true };

export function mapExtended(referenceIds: readonly string[], answer: ExtendedAnswer): { results: ExtendedResult[]; failedChannels: { channel: string; reason: FailReason }[]; unknownChannels: number } {
  let unknownChannels = 0;
  const canon = (name: string): string[] => {
    const known = LOOKUP_CHANNELS.find((c) => c.toLowerCase() === name.toLowerCase());
    if (known === undefined) unknownChannels++;
    return known === undefined ? [] : [known];
  };
  const names = (list: readonly string[]) => [...new Set(list.flatMap(canon))];
  const byRef = new Map<string, ExtendedAnswer['candidates'][number]>();
  for (const c of answer.candidates) if (!byRef.has(c.referenceId)) byRef.set(c.referenceId, c);
  const results = referenceIds.map((referenceId): ExtendedResult => {
    const c = byRef.get(referenceId);
    return c ? { referenceId, available: names(c.availableInChannels), notAvailable: names(c.notAvailableInChannels) } : { referenceId, available: [], notAvailable: [], missing: true };
  });
  const failedChannels = answer.channelErrors.flatMap((e) => canon(e.channel).map((channel) => ({ channel, reason: failReason(e.error) })));
  return { results, failedChannels, unknownChannels };
}
