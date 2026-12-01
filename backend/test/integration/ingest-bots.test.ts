/**
 * FR-13 market import (ingest + market-maker bots).
 *
 * No acceptance criterion for FR-13 is stated in the repo docs. The checks below
 * follow the rules implemented in IngestService.importOne / importActiveMarkets
 * and MarketMakerService.seedMarket / requoteMarket:
 *   - only binary Yes/No markets that are not closed or archived;
 *   - closes at least 1 hour in the future (same floor as manual market creation);
 *   - skipped if already imported (external_source + external_id);
 *   - title / description / resolution criteria padded to schema minima;
 *   - image kept only when it is an http(s) URL;
 *   - category mapped from Polymarket tags (fallback world-events);
 *   - featured when the event 24h volume is greater than 100_000;
 *   - at most POLYMARKET_INGEST_LIMIT markets, highest 24h volume first;
 *   - bot_ingest must exist, otherwise the run imports nothing;
 *   - newly imported books are seeded by bot_mm_1..3;
 *   - live price sync updates when |Δyes| >= 0.01 and requotes the MM;
 *   - a resolved Polymarket outcome auto-resolves the local market.
 *
 * The Gamma client is stubbed: tests never call polymarket.com or wellex.fun.
 */
import { PolymarketClient, type GammaEvent, type GammaMarket } from '../../src/modules/ingest/polymarket.client';
import { IngestService } from '../../src/modules/ingest/ingest.service';
import { createTestApp } from '../helpers/app';
import {
  createCategory,
  createExchange,
  createMarket,
  createUser,
  db,
  giveShares,
} from '../helpers/db';

function futureIso(msFromNow: number): string {
  return new Date(Date.now() + msFromNow).toISOString();
}

function gammaMarket(overrides: Partial<GammaMarket> = {}): GammaMarket {
  return {
    id: 'pm-1',
    question: 'Will Bitcoin close above one hundred thousand this year?',
    description: 'Resolves to the official Polymarket market outcome for this event.',
    resolutionSource: 'Official resolution follows Polymarket.',
    endDate: futureIso(7 * 24 * 3600_000),
    closed: false,
    archived: false,
    outcomes: JSON.stringify(['Yes', 'No']),
    outcomePrices: JSON.stringify(['0.62', '0.38']),
    volume24hr: 50_000,
    image: 'https://example.com/market.png',
    ...overrides,
  };
}

function gammaEvent(overrides: Partial<GammaEvent> = {}, markets?: GammaMarket[]): GammaEvent {
  return {
    id: 'ev-1',
    title: 'Bitcoin 2026',
    slug: 'btc-2026',
    volume24hr: 50_000,
    tags: [{ slug: 'crypto' }],
    markets: markets ?? [gammaMarket()],
    ...overrides,
  };
}

describe('FR-13 market import (ingest + bots)', () => {
  let t: ReturnType<typeof createTestApp>;
  let listSpy: jest.SpyInstance;
  let getSpy: jest.SpyInstance;

  beforeAll(() => {
    t = createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  afterEach(() => {
    listSpy?.mockRestore();
    getSpy?.mockRestore();
  });

  async function seedBots(opts: { ingest?: boolean; makers?: boolean; makerBalance?: number } = {}) {
    await createExchange(0);
    if (opts.ingest !== false) await createUser({ username: 'bot_ingest', role: 'moderator', balance: 0 });
    if (opts.makers !== false) {
      const bal = opts.makerBalance ?? 10_000;
      await createUser({ username: 'bot_mm_1', balance: bal });
      await createUser({ username: 'bot_mm_2', balance: bal });
      await createUser({ username: 'bot_mm_3', balance: bal });
    }
    await createCategory({ name: 'Crypto', slug: 'crypto' });
    await createCategory({ name: 'World Events', slug: 'world-events' });
    await createCategory({ name: 'Politics', slug: 'politics' });
  }

  function stubClient(events: GammaEvent[], remote: GammaMarket[] = []) {
    listSpy = jest.spyOn(PolymarketClient.prototype, 'listActiveEvents').mockResolvedValue(events);
    getSpy = jest.spyOn(PolymarketClient.prototype, 'getMarketsByIds').mockResolvedValue(remote);
  }

  function ingest(): IngestService {
    return t.ctx.ingestService;
  }

  it('imports a binary Yes/No market that closes more than 1 hour from now, with category, image and padded text', async () => {
    await seedBots();
    stubClient([
      gammaEvent({ tags: [{ slug: 'crypto' }], volume24hr: 50_000 }, [
        gammaMarket({
          id: 'pm-ok',
          question: 'Will Bitcoin close above one hundred thousand this year?',
          description: 'Short', // shorter than 20 — padded with the ingest fallback
          resolutionSource: '',
          image: 'https://example.com/ok.png',
        }),
      ]),
    ]);

    const result = await ingest().runDailySync();
    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.ordersPlaced).toBeGreaterThan(0);

    const row = await db('markets').where({ external_source: 'polymarket', external_id: 'pm-ok' }).first();
    expect(row).toBeTruthy();
    expect(row.status).toBe('active');
    expect(row.title.length).toBeGreaterThanOrEqual(10);
    expect(row.description.length).toBeGreaterThanOrEqual(20);
    expect(row.resolution_criteria.length).toBeGreaterThanOrEqual(20);
    expect(row.image_url).toBe('https://example.com/ok.png');
    expect(Number(row.current_yes_price)).toBeCloseTo(0.62, 6);
    expect(row.is_featured).toBe(false);
    const cat = await db('market_categories').where('id', row.category_id).first();
    expect(cat.slug).toBe('crypto');
  });

  it('skips non-binary, closed, archived, closing-soon and non-http image; features high-volume events', async () => {
    await seedBots();
    const soon = futureIso(10 * 60_000);
    const later = futureIso(3 * 24 * 3600_000);
    stubClient([
      gammaEvent({ id: 'e-skip', volume24hr: 1 }, [
        gammaMarket({ id: 'pm-multi', outcomes: JSON.stringify(['A', 'B', 'C']), endDate: later }),
        gammaMarket({ id: 'pm-closed', closed: true, endDate: later }),
        gammaMarket({ id: 'pm-arch', archived: true, endDate: later }),
        gammaMarket({ id: 'pm-soon', endDate: soon }),
        gammaMarket({ id: 'pm-no-date', endDate: null }),
      ]),
      gammaEvent({ id: 'e-hot', tags: [{ slug: 'elections' }], volume24hr: 150_000 }, [
        gammaMarket({
          id: 'pm-hot',
          question: 'Will the featured election finish this quarter?',
          volume24hr: 150_000,
          image: 'javascript:alert(1)',
          endDate: later,
        }),
      ]),
    ]);

    const result = await ingest().runDailySync();
    expect(result.imported).toBe(1);
    // Non-binary / closed / archived are dropped before importOne, so they
    // do not increment `skipped`. Only closing-soon and missing endDate do.
    expect(result.skipped).toBe(2);

    const rows = await db('markets').where({ external_source: 'polymarket' });
    expect(rows).toHaveLength(1);
    expect(rows[0].external_id).toBe('pm-hot');
    expect(rows[0].is_featured).toBe(true);
    expect(rows[0].image_url).toBeNull();
    const cat = await db('market_categories').where('id', rows[0].category_id).first();
    expect(cat.slug).toBe('politics'); // elections -> politics
  });

  it('a second daily sync is idempotent: the same external market is not imported twice', async () => {
    await seedBots();
    const ev = gammaEvent({}, [gammaMarket({ id: 'pm-once' })]);
    stubClient([ev]);
    expect((await ingest().runDailySync()).imported).toBe(1);
    expect((await ingest().runDailySync()).imported).toBe(0);
    const rows = await db('markets').where({ external_source: 'polymarket', external_id: 'pm-once' });
    expect(rows).toHaveLength(1);
  });

  it('without bot_ingest the run imports nothing and does not call Polymarket', async () => {
    await seedBots({ ingest: false });
    stubClient([gammaEvent()]);
    const result = await ingest().runDailySync();
    expect(result).toMatchObject({ imported: 0, skipped: 0, resolved: 0, ordersPlaced: 0 });
    expect(listSpy).not.toHaveBeenCalled();
    expect(await db('markets').count('* as n').first()).toEqual(expect.objectContaining({ n: expect.anything() }));
    expect(Number((await db('markets').count('* as n').first())!.n)).toBe(0);
  });

  it('seedMarket posts a bid/ask ladder for each MM bot; requote cancels and replaces quotes when the price moves', async () => {
    await seedBots();
    const creator = await createUser();
    const marketId = await createMarket(creator.id, { yesPrice: 0.5 });

    const placed = await t.ctx.marketMakerService.seedMarket(marketId, 0.5);
    expect(placed).toBe(12); // 3 bots × 4 orders
    const open = await db('orders').where({ market_id: marketId }).whereIn('status', ['open', 'partially_filled']);
    expect(open).toHaveLength(12);
    const bots = await db('users').whereIn('username', ['bot_mm_1', 'bot_mm_2', 'bot_mm_3']).select('id');
    expect(new Set(open.map((o: { user_id: string }) => o.user_id)).size).toBe(3);
    const yesAsks = open.filter((o: { side: string; action: string }) => o.side === 'yes' && o.action === 'sell');
    expect(yesAsks.length).toBe(3);
    expect(yesAsks.every((o: { price: string }) => Number(o.price) > 0.5)).toBe(true);

    const firstIds = open.map((o: { id: string }) => o.id).sort();
    const requoted = await t.ctx.marketMakerService.requoteMarket(marketId, 0.7);
    expect(requoted).toBe(12);
    const after = await db('orders').where({ market_id: marketId }).whereIn('status', ['open', 'partially_filled']);
    expect(after).toHaveLength(12);
    expect(after.map((o: { id: string }) => o.id).sort()).not.toEqual(firstIds);
    const newYesAsks = after.filter((o: { side: string; action: string }) => o.side === 'yes' && o.action === 'sell');
    expect(newYesAsks.every((o: { price: string }) => Number(o.price) > 0.7)).toBe(true);
    expect(bots.length).toBe(3); // silence unused if filter used
  });

  it('syncLivePrices updates the market when |Δyes| >= 0.01, skips smaller ticks, and requotes the book', async () => {
    await seedBots();
    const creator = await createUser({ username: 'bot_ingest_creator' });
    // Reuse bot_ingest as creator to keep the row consistent with ingest.
    const ingestUser = await db('users').where('username', 'bot_ingest').first();
    const marketId = await createMarket(ingestUser.id, { yesPrice: 0.5 });
    await db('markets').where('id', marketId).update({
      external_source: 'polymarket',
      external_id: 'pm-live',
      creator_id: ingestUser.id,
    });
    await t.ctx.marketMakerService.seedMarket(marketId, 0.5);

    stubClient([], [
      gammaMarket({ id: 'pm-live', outcomePrices: JSON.stringify(['0.505', '0.495']) }),
    ]);
    const tiny = await ingest().syncLivePrices();
    expect(tiny.updated).toBe(0);
    const still = await db('markets').where('id', marketId).first();
    expect(Number(still.current_yes_price)).toBeCloseTo(0.5, 6);

    getSpy.mockResolvedValue([
      gammaMarket({ id: 'pm-live', outcomePrices: JSON.stringify(['0.71', '0.29']) }),
    ]);
    const moved = await ingest().syncLivePrices();
    expect(moved.updated).toBe(1);
    expect(moved.requoted).toBeGreaterThan(0);
    const after = await db('markets').where('id', marketId).first();
    expect(Number(after.current_yes_price)).toBeCloseTo(0.71, 6);
    const history = await db('price_history').where({ market_id: marketId }).orderBy('recorded_at', 'desc');
    expect(Number(history[0].yes_price)).toBeCloseTo(0.71, 6);
    void creator;
  });

  it('syncs a resolved Polymarket outcome onto the local market (yes wins, traders are paid)', async () => {
    await seedBots();
    const ingestUser = await db('users').where('username', 'bot_ingest').first();
    const holder = await createUser({ username: 'holder', balance: 0 });
    const marketId = await createMarket(ingestUser.id, { yesPrice: 0.5, liquidity: 10 });
    await db('markets').where('id', marketId).update({
      external_source: 'polymarket',
      external_id: 'pm-res',
    });
    await giveShares(holder.id, marketId, 'yes', 10, 0.5);

    stubClient([], [
      gammaMarket({
        id: 'pm-res',
        closed: true,
        winner: 'Yes',
        outcomes: JSON.stringify(['Yes', 'No']),
        outcomePrices: JSON.stringify(['1', '0']),
      }),
    ]);
    const resolved = await ingest().runIntradaySync();
    expect(resolved.resolved).toBe(1);
    const row = await db('markets').where('id', marketId).first();
    expect(row.status).toBe('resolved');
    expect(row.outcome).toBe('yes');
    const bal = await db('balances').where('user_id', holder.id).first();
    expect(Number(bal.available_cash)).toBeGreaterThanOrEqual(10);
  });

  it.failing('[BUG-14] a too-short Polymarket title is padded to at least 10 characters', async () => {
    await seedBots();
    stubClient([
      gammaEvent({}, [
        gammaMarket({
          id: 'pm-short',
          question: 'Hi',
          description: 'Resolves to the official Polymarket market outcome for this event.',
        }),
      ]),
    ]);
    const result = await ingest().runDailySync();
    expect(result.imported).toBe(1);
    const row = await db('markets').where({ external_id: 'pm-short' }).first();
    // padText("Hi", 10, "event") yields "Hi event" (8 chars) and still inserts:
    // ingest bypasses CreateMarketDto, so the catalog can expose a title shorter
    // than the documented 10-character minimum.
    expect(row.title.length).toBeGreaterThanOrEqual(10);
  });

  it('seedMarket is a no-op when MM bots are missing', async () => {
    await createExchange(0);
    const creator = await createUser();
    const marketId = await createMarket(creator.id);
    expect(await t.ctx.marketMakerService.seedMarket(marketId, 0.5)).toBe(0);
    expect(await db('orders').where({ market_id: marketId })).toHaveLength(0);
  });
});
