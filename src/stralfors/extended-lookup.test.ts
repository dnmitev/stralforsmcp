import { describe, expect, it } from 'vitest';
import { mapExtended } from './extended-lookup.ts';

const ans = (candidates: { referenceId: string; availableInChannels?: string[]; notAvailableInChannels?: string[] }[], channelErrors: { channel: string; error: string }[] = []) =>
  ({ candidates: candidates.map((c) => ({ availableInChannels: [], notAvailableInChannels: [], ...c })), channelErrors });

describe('mapExtended', () => {
  it('one result per input reference id, in input order, canonical channel names', () => {
    const out = mapExtended(['b', 'a'], ans([{ referenceId: 'a', availableInChannels: ['kivra'], notAvailableInChannels: ['BILLO'] }, { referenceId: 'b', availableInChannels: ['eInvoiceB2C', 'einvoiceb2b'] }]));
    expect(out).toEqual({
      results: [{ referenceId: 'b', available: ['eInvoiceB2C', 'eInvoiceB2B'], notAvailable: [] }, { referenceId: 'a', available: ['Kivra'], notAvailable: ['Billo'] }],
      failedChannels: [],
      unknownChannels: 0,
    });
  });
  it('a reference id the vendor did not answer is missing, not "available nowhere"', () => {
    expect(mapExtended(['a', 'b'], ans([{ referenceId: 'a' }])).results).toEqual([{ referenceId: 'a', available: [], notAvailable: [] }, { referenceId: 'b', available: [], notAvailable: [], missing: true }]);
  });
  it('reference ids the caller did not send are never returned; the first answer for a repeated id wins', () => {
    const out = mapExtended(['a'], ans([{ referenceId: 'CANARY-extra', availableInChannels: ['Kivra'] }, { referenceId: 'a', availableInChannels: ['Billo'] }, { referenceId: 'a', availableInChannels: ['Kivra'] }]));
    expect(out.results).toEqual([{ referenceId: 'a', available: ['Billo'], notAvailable: [] }]);
    expect(JSON.stringify(out)).not.toContain('CANARY');
  });
  it('unknown channel names are dropped and counted, never returned', () => {
    const out = mapExtended(['a'], ans([{ referenceId: 'a', availableInChannels: ['Kivra', 'CANARY-New'], notAvailableInChannels: ['CANARY-Other', 'Billo'] }], [{ channel: 'CANARY-Third', error: 'x' }]));
    expect(out.results).toEqual([{ referenceId: 'a', available: ['Kivra'], notAvailable: ['Billo'] }]);
    expect(out.unknownChannels).toBe(3);
    expect(out.failedChannels).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('CANARY');
  });
  it('duplicate channel names in one list collapse', () => {
    expect(mapExtended(['a'], ans([{ referenceId: 'a', availableInChannels: ['Kivra', 'kivra'] }])).results[0]!.available).toEqual(['Kivra']);
  });
  it('channel errors become fixed reasons; the vendor text never leaves', () => {
    const out = mapExtended(['a'], ans([], [{ channel: 'Billo', error: 'User configuration is missing for this channel. CANARY' }, { channel: 'eInvoiceB2B', error: 'CANARY boom' }, { channel: 'Kivra', error: '' }]));
    expect(out.failedChannels).toEqual([{ channel: 'Billo', reason: 'not_configured' }, { channel: 'eInvoiceB2B', reason: 'error' }, { channel: 'Kivra', reason: 'error' }]);
    expect(JSON.stringify(out)).not.toContain('CANARY');
  });
});
