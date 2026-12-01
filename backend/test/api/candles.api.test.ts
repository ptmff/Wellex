/**
 * FR-15 candles (OHLC): data for each interval after trades, plus aggregation
 * from raw price_history for every supported resolution.
 */
import { AnalyticsService, Resolution } from '../../src/modules/analytics/analytics.service';
import { redisClient } from '../../src/infrastructure/redis/cache.service';
import { API, bearer, createTestApp } from '../helpers/app';
import { createExchange, createMarket, createUser, db, giveShares } from '../helpers/db';

const RESOLUTIONS: Resolution[] = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];

function candleTimes(...hoursAgo: number[]): Date[] {
  // Anchor inside a stable 1h bucket so 1m/5m/15m/1h stay in one or two known buckets.
  const origin = new Date();
  origin.setMinutes(0, 0, 0);
  return hoursAgo.map((h) => new Date(origin.getTime() - h * 3600_000));
}

async function insertTicks(
  marketId: string,
  ticks: Array<{ at: Date; yes: number; volume?: number; trades?: number }>
) {
  for (const tick of ticks) {
    await db('price_history').insert({
      market_id: marketId,
      yes_price: tick.yes.toFixed(8),
      no_price: (1 - tick.yes).toFixed(8),
      volume: (tick.volume ?? 10).toFixed(8),
      trade_count: tick.trades ?? 1,
      recorded_at: tick.at,
    });
  }
}

describe('FR-15 candles (OHLC) for each interval', () => {
  let t: ReturnType<typeof createTestApp>;
  let analytics: AnalyticsService;

  beforeAll(() => {
    t = createTestApp();
    analytics = new AnalyticsService();
  });
  afterAll(async () => {
    await t.close();
  });

  it('after real trades, GET /analytics/markets/:id/candles returns OHLC for every interval', async () => {
    await createExchange(0);
    const seller = await createUser({ username: 'candle_seller' });
    const buyer = await createUser({ username: 'candle_buyer', balance: 5000 });
    const marketId = await createMarket(seller.id);
    await giveShares(seller.id, marketId, 'yes', 30);

    // Three fills at 0.40, 0.70, 0.55 — all in the current minute, so every
    // resolution should produce at least one candle covering these prices.
    for (const price of [0.4, 0.7, 0.55]) {
      await t.api().post(`${API}/orders/${marketId}`).set(bearer(seller.token)).send({
        side: 'yes', action: 'sell', price, quantity: 10,
      }).expect(201);
      await t.api().post(`${API}/orders/${marketId}`).set(bearer(buyer.token)).send({
        side: 'yes', action: 'buy', price, quantity: 10,
      }).expect(201);
    }

    for (const resolution of RESOLUTIONS) {
      const res = await t.api().get(`${API}/analytics/markets/${marketId}/candles?resolution=${resolution}`);
      expect({ resolution, status: res.status }).toEqual({ resolution, status: 200 });
      expect(res.body.success).toBe(true);
      const candles = res.body.data as Array<{
        time: number; open: number; high: number; low: number; close: number; volume: number; tradeCount: number;
      }>;
      expect(candles.length).toBeGreaterThanOrEqual(1);
      const highs = candles.map((c) => c.high);
      const lows = candles.map((c) => c.low);
      const volumes = candles.map((c) => c.volume);
      const trades = candles.map((c) => c.tradeCount);
      expect(Math.max(...highs)).toBeGreaterThanOrEqual(0.7);
      expect(Math.min(...lows)).toBeLessThanOrEqual(0.4);
      expect(volumes.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
      expect(trades.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
      for (const c of candles) {
        expect(c.high).toBeGreaterThanOrEqual(c.low);
        expect(c.high).toBeGreaterThanOrEqual(c.open);
        expect(c.high).toBeGreaterThanOrEqual(c.close);
        expect(c.low).toBeLessThanOrEqual(c.open);
        expect(c.low).toBeLessThanOrEqual(c.close);
        expect(c.time).toBeGreaterThan(0);
      }
    }
  });

  it('raw price_history is aggregated into correct OHLC buckets per interval', async () => {
    const creator = await createUser();
    const marketId = await createMarket(creator.id);
    const [t0, t1] = candleTimes(2, 1);
    // Hour H-2: 0.30 then 0.80 then 0.50  -> O 0.30 H 0.80 L 0.30 C 0.50, vol 30, trades 6
    // Hour H-1: 0.55 then 0.60            -> O 0.55 H 0.60 L 0.55 C 0.60, vol 20, trades 3
    await insertTicks(marketId, [
      { at: t0, yes: 0.3, volume: 10, trades: 2 },
      { at: new Date(t0.getTime() + 10 * 60_000), yes: 0.8, volume: 10, trades: 3 },
      { at: new Date(t0.getTime() + 40 * 60_000), yes: 0.5, volume: 10, trades: 1 },
      { at: t1, yes: 0.55, volume: 10, trades: 1 },
      { at: new Date(t1.getTime() + 20 * 60_000), yes: 0.6, volume: 10, trades: 2 },
    ]);

    const hourly = await analytics.getCandles(marketId, { resolution: '1h', limit: 200 });
    expect(hourly.length).toBeGreaterThanOrEqual(2);
    const first = hourly.find((c) => c.time === Math.floor(t0.getTime() / 1000));
    const second = hourly.find((c) => c.time === Math.floor(t1.getTime() / 1000));
    expect(first).toMatchObject({ open: 0.3, high: 0.8, low: 0.3, close: 0.5, volume: 30, tradeCount: 6 });
    expect(second).toMatchObject({ open: 0.55, high: 0.6, low: 0.55, close: 0.6, volume: 20, tradeCount: 3 });

    // Same ticks sit inside a single 4h/1d/1w bucket — high/low must still span 0.30–0.80.
    for (const resolution of ['4h', '1d', '1w'] as Resolution[]) {
      const candles = await analytics.getCandles(marketId, { resolution, limit: 200 });
      expect(candles.length).toBeGreaterThanOrEqual(1);
      const highs = candles.map((c) => c.high);
      const lows = candles.map((c) => c.low);
      expect(Math.max(...highs)).toBeCloseTo(0.8, 8);
      expect(Math.min(...lows)).toBeCloseTo(0.3, 8);
    }

    // 1m should produce five distinct minute buckets, one per tick.
    const minute = await analytics.getCandles(marketId, { resolution: '1m', limit: 200 });
    expect(minute.length).toBe(5);
    expect(minute.map((c) => c.close)).toEqual([0.3, 0.8, 0.5, 0.55, 0.6]);
  });

  it('from/to trims the window; aggregateCandles serves the same OHLC from price_candles', async () => {
    const creator = await createUser();
    const marketId = await createMarket(creator.id);
    const [t0, t1] = candleTimes(2, 1);
    await insertTicks(marketId, [
      { at: t0, yes: 0.3, volume: 10, trades: 1 },
      { at: t1, yes: 0.9, volume: 4, trades: 2 },
    ]);

    const from = Math.floor(t1.getTime() / 1000) - 60;
    const to = Math.floor(t1.getTime() / 1000) + 3500;
    const windowed = await analytics.getCandles(marketId, { resolution: '1h', from, to, limit: 200 });
    expect(windowed).toHaveLength(1);
    expect(windowed[0]).toMatchObject({ open: 0.9, close: 0.9, high: 0.9, low: 0.9, volume: 4, tradeCount: 2 });

    await analytics.aggregateCandles('1h');
    await redisClient.flushdb();
    const stored = await db('price_candles').where({ market_id: marketId, resolution: '1h' }).orderBy('open_time', 'asc');
    expect(stored.length).toBeGreaterThanOrEqual(2);
    const pre = await analytics.getCandles(marketId, { resolution: '1h', limit: 200 });
    const h0 = pre.find((c) => c.time === Math.floor(t0.getTime() / 1000));
    const h1 = pre.find((c) => c.time === Math.floor(t1.getTime() / 1000));
    expect(h0).toMatchObject({ open: 0.3, close: 0.3, high: 0.3, low: 0.3, volume: 10, tradeCount: 1 });
    expect(h1).toMatchObject({ open: 0.9, close: 0.9, high: 0.9, low: 0.9, volume: 4, tradeCount: 2 });
  });

  it('unknown market returns an empty list; invalid resolution is 422', async () => {
    const empty = await t.api().get(`${API}/analytics/markets/00000000-0000-4000-8000-000000000000/candles?resolution=1h`);
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);

    const bad = await t.api().get(`${API}/analytics/markets/00000000-0000-4000-8000-000000000000/candles?resolution=2h`);
    expect(bad.status).toBe(422);
  });
});
