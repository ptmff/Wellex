/**
 * FR-13 helpers and Gamma client (no network: fetch is stubbed).
 */
import {
  impliedYesPrice,
  isBinaryYesNo,
  parseOutcomePrices,
  parseOutcomes,
  PolymarketClient,
  resolvedOutcome,
  type GammaMarket,
} from '../../src/modules/ingest/polymarket.client';

function market(overrides: Partial<GammaMarket> = {}): GammaMarket {
  return {
    id: '1',
    outcomes: JSON.stringify(['Yes', 'No']),
    outcomePrices: JSON.stringify(['0.62', '0.38']),
    ...overrides,
  };
}

describe('Polymarket client helpers (FR-13)', () => {
  it('isBinaryYesNo accepts only a Yes/No pair, case-insensitive', () => {
    expect(isBinaryYesNo(market())).toBe(true);
    expect(isBinaryYesNo(market({ outcomes: JSON.stringify(['yes', 'NO']) }))).toBe(true);
    expect(isBinaryYesNo(market({ outcomes: JSON.stringify(['Yes', 'No', 'Maybe']) }))).toBe(false);
    expect(isBinaryYesNo(market({ outcomes: JSON.stringify(['A', 'B']) }))).toBe(false);
    expect(isBinaryYesNo(market({ outcomes: 'not-json' }))).toBe(false);
    expect(isBinaryYesNo(market({ outcomes: undefined }))).toBe(false);
  });

  it('impliedYesPrice reads the Yes slot and clamps to [0.01, 0.99]', () => {
    expect(impliedYesPrice(market())).toBeCloseTo(0.62);
    expect(impliedYesPrice(market({ outcomes: JSON.stringify(['No', 'Yes']), outcomePrices: JSON.stringify(['0.2', '0.8']) }))).toBeCloseTo(0.8);
    expect(impliedYesPrice(market({ outcomePrices: JSON.stringify(['0', '1']) }))).toBe(0.01);
    expect(impliedYesPrice(market({ outcomePrices: JSON.stringify(['1', '0']) }))).toBe(0.99);
    expect(impliedYesPrice(market({ outcomePrices: 'nope' }))).toBe(0.5);
    expect(parseOutcomes(market())).toEqual(['Yes', 'No']);
    expect(parseOutcomePrices(market({ outcomePrices: JSON.stringify(['0.1', 'x']) }))).toEqual([0.1, 0.5]);
  });

  it('resolvedOutcome uses winner/outcome, or closed prices near 0/1', () => {
    expect(resolvedOutcome(market({ winner: 'Yes' }))).toBe('yes');
    expect(resolvedOutcome(market({ outcome: 'No' }))).toBe('no');
    expect(resolvedOutcome(market({ closed: false }))).toBeNull();
    expect(resolvedOutcome(market({ closed: true, outcomePrices: JSON.stringify(['0.96', '0.04']) }))).toBe('yes');
    expect(resolvedOutcome(market({ closed: true, outcomePrices: JSON.stringify(['0.03', '0.97']) }))).toBe('no');
    expect(resolvedOutcome(market({ closed: true, outcomePrices: JSON.stringify(['0.6', '0.4']) }))).toBeNull();
  });

  it('listActiveEvents and getMarketsByIds call Gamma with the expected query and never throw on an empty id list', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => [{ id: 'e1', markets: [] }] })
      .mockResolvedValueOnce({ ok: true, json: async () => [{ id: 'm1' }, { id: 'm2' }] })
      .mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Boom', json: async () => ({}) });
    const original = globalThis.fetch;
    (globalThis as any).fetch = fetchMock;
    try {
      const client = new PolymarketClient();
      const events = await client.listActiveEvents(7);
      expect(events).toEqual([{ id: 'e1', markets: [] }]);
      const listUrl = fetchMock.mock.calls[0][0] as URL;
      expect(String(listUrl)).toContain('/events');
      expect(listUrl.searchParams.get('active')).toBe('true');
      expect(listUrl.searchParams.get('closed')).toBe('false');
      expect(listUrl.searchParams.get('limit')).toBe('7');
      expect(listUrl.searchParams.get('order')).toBe('volume24hr');

      expect(await client.getMarketsByIds([])).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const markets = await client.getMarketsByIds(['m1', 'm2', 'm1']);
      expect(markets.map((m) => m.id)).toEqual(['m1', 'm2']);
      const marketUrl = fetchMock.mock.calls[1][0] as URL;
      expect(String(marketUrl)).toContain('/markets');
      expect(marketUrl.searchParams.getAll('id')).toEqual(['m1', 'm2']);

      await expect(client.listActiveEvents(1)).rejects.toThrow(/Gamma API 500/);
    } finally {
      (globalThis as any).fetch = original;
    }
  });
});
