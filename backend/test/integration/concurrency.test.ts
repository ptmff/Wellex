/**
 * Concurrency of the order book on a real PostgreSQL + Redis (scenarios 2a and 2c of the
 * course-paper review). Many users hit one market at the same time; afterwards the whole
 * ledger is checked against invariants that must hold no matter how requests interleave:
 *   - no negative available/reserved cash, no negative shares or reserved shares;
 *   - balances.total == available_cash + reserved_cash for every user;
 *   - reserved cash/shares equal exactly what open orders still need;
 *   - conservation: sum of all cash + market collateral is unchanged, fees all went to "exchange";
 *   - shares are conserved (transfers) or minted in YES+NO pairs backed by 1.0 collateral.
 */
import { db } from '../../src/database/connection';
import { ErrorCode } from '../../src/common/errors';
import { balanceOf, createExchange, createMarket, createUser, giveShares, positionOf, settle } from '../helpers/db';
import { makeOrderBook } from '../helpers/services';

const FEE = 0.005;
const D = 6; // decimal places for toBeCloseTo (amounts are stored with 8)

type Settled = PromiseSettledResult<unknown>;
const rejected = (rs: Settled[]) => rs.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

async function cashInSystem(marketIds: string[]) {
  const b = await db('balances').sum({ avail: 'available_cash', res: 'reserved_cash' }).first();
  const m = await db('markets').whereIn('id', marketIds).sum({ coll: 'liquidity_total' }).first();
  return Number(b!.avail) + Number(b!.res) + Number(m!.coll ?? 0);
}

async function sharesInSystem(marketId: string, side: 'yes' | 'no') {
  const r = await db('positions').where({ market_id: marketId, side }).sum({ q: 'quantity' }).first();
  return Number(r!.q ?? 0);
}

/** Ledger invariants that must hold after any interleaving. */
async function assertLedgerInvariants(marketId: string) {
  const balances = await db('balances').select('*');
  for (const b of balances) {
    expect(Number(b.available_cash)).toBeGreaterThanOrEqual(-1e-8);
    expect(Number(b.reserved_cash)).toBeGreaterThanOrEqual(-1e-8);
    expect(Number(b.total)).toBeCloseTo(Number(b.available_cash) + Number(b.reserved_cash), D);

    const openBuys = await db('orders')
      .where({ user_id: b.user_id, action: 'buy' })
      .whereIn('status', ['open', 'partially_filled']);
    const needed = openBuys.reduce((s, o) => s + Number(o.remaining_quantity) * Number(o.price) * (1 + FEE), 0);
    expect(Number(b.reserved_cash)).toBeCloseTo(needed, D);
  }

  const positions = await db('positions').where({ market_id: marketId });
  for (const p of positions) {
    expect(Number(p.quantity)).toBeGreaterThanOrEqual(-1e-8);
    expect(Number(p.reserved_quantity)).toBeGreaterThanOrEqual(-1e-8);
    expect(Number(p.reserved_quantity)).toBeLessThanOrEqual(Number(p.quantity) + 1e-8);
    const openSells = await db('orders')
      .where({ user_id: p.user_id, market_id: marketId, side: p.side, action: 'sell' })
      .whereIn('status', ['open', 'partially_filled']);
    const needed = openSells.reduce((s, o) => s + Number(o.remaining_quantity), 0);
    expect(Number(p.reserved_quantity)).toBeCloseTo(needed, D);
  }

  // every order: filled + remaining == quantity, status consistent
  const orders = await db('orders').where({ market_id: marketId });
  for (const o of orders) {
    expect(Number(o.filled_quantity) + Number(o.remaining_quantity)).toBeCloseTo(Number(o.quantity), D);
    if (o.status === 'filled') expect(Number(o.remaining_quantity)).toBeCloseTo(0, D);
  }
}

describe('Concurrency (2a): many users trade one market in parallel', () => {
  let ob: ReturnType<typeof makeOrderBook>;
  beforeEach(() => {
    ob = makeOrderBook();
  });
  afterEach(async () => {
    await settle(100);
  });

  it('40 parallel limit orders (buy/sell YES, buy NO) from 15 users: no errors, ledger consistent, WX and shares conserved, fees == exchange income', async () => {
    const exchange = await createExchange(0);
    const creator = await createUser({ balance: 0 });
    const marketId = await createMarket(creator.id);
    const buyers = await Promise.all(Array.from({ length: 10 }, () => createUser({ balance: 100 })));
    const sellers = await Promise.all(Array.from({ length: 5 }, () => createUser({ balance: 100 })));
    for (const s of sellers) await giveShares(s.id, marketId, 'yes', 40);

    const cashBefore = await cashInSystem([marketId]);
    const yesBefore = await sharesInSystem(marketId, 'yes');
    const noBefore = await sharesInSystem(marketId, 'no');

    // deterministic mix of crossing and non-crossing orders
    const jobs: Array<() => Promise<unknown>> = [];
    for (let i = 0; i < 40; i++) {
      const kind = i % 4;
      if (kind === 0 || kind === 1) {
        const u = buyers[i % buyers.length];
        const price = [0.5, 0.55, 0.6, 0.45][i % 4 === 0 ? (i / 4) % 4 : ((i - 1) / 4) % 4];
        jobs.push(() => ob.service.placeOrder(u.id, marketId, { side: 'yes', action: 'buy', price, quantity: 5 + (i % 3) }));
      } else if (kind === 2) {
        const s = sellers[i % sellers.length];
        const price = [0.5, 0.52, 0.55, 0.6][((i - 2) / 4) % 4];
        jobs.push(() => ob.service.placeOrder(s.id, marketId, { side: 'yes', action: 'sell', price, quantity: 6 }));
      } else {
        const u = buyers[(i + 3) % buyers.length];
        jobs.push(() => ob.service.placeOrder(u.id, marketId, { side: 'no', action: 'buy', price: 0.5, quantity: 4 }));
      }
    }
    const results = await Promise.allSettled(jobs.map((j) => j()));

    // all orders are affordable -> none may fail (deadlock / serialization error would show up here)
    expect(rejected(results).map((r) => String(r.reason?.message ?? r.reason))).toEqual([]);
    expect(Number((await db('trades').count('* as c').first())!.c)).toBeGreaterThan(0);

    await assertLedgerInvariants(marketId);

    // cash conservation (fees stay inside: they move to the exchange account)
    expect(await cashInSystem([marketId])).toBeCloseTo(cashBefore, D);
    // exchange income = all trade fees + the spread of complementary mints (by design, see
    // executeComplementaryBuyFill: YES price + NO price - 1.0 collateral goes to the platform)
    const market = await db('markets').where('id', marketId).first();
    const minted = Number(market.liquidity_total);
    const feeSum = Number((await db('trades').where({ market_id: marketId }).sum({ f: 'fee' }).first())!.f);
    const mintPrincipal = Number(
      (await db('trades').where({ market_id: marketId }).whereRaw(`metadata->>'complementaryMint' = 'true'`).sum({ v: 'total_value' }).first())!.v ?? 0
    );
    expect((await balanceOf(exchange.id)).total).toBeCloseTo(feeSum + (mintPrincipal - minted), D);

    // shares: transfers keep the sum, each complementary mint adds 1 YES + 1 NO per 1.0 collateral
    expect(await sharesInSystem(marketId, 'yes')).toBeCloseTo(yesBefore + minted, D);
    expect(await sharesInSystem(marketId, 'no')).toBeCloseTo(noBefore + minted, D);
  });

  it('double spend: one user fires 6 parallel BUY orders, each needs ~60% of his cash -> exactly one is accepted', async () => {
    const u = await createUser({ balance: 10 });
    const marketId = await createMarket(u.id);
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => ob.service.placeOrder(u.id, marketId, { side: 'yes', action: 'buy', price: 0.6, quantity: 10 }))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of rejected(results)) expect(r.reason).toMatchObject({ code: ErrorCode.INSUFFICIENT_BALANCE });
    const bal = await balanceOf(u.id);
    expect(bal.reserved).toBeCloseTo(6.03, D);
    expect(bal.available).toBeCloseTo(10 - 6.03, D);
    await assertLedgerInvariants(marketId);
  });

  it('double sell: a holder of 10 YES fires 5 parallel SELL 10 -> exactly one is accepted, shares are never over-reserved', async () => {
    const u = await createUser();
    const marketId = await createMarket(u.id);
    await giveShares(u.id, marketId, 'yes', 10);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => ob.service.placeOrder(u.id, marketId, { side: 'yes', action: 'sell', price: 0.7, quantity: 10 }))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of rejected(results)) expect(r.reason).toMatchObject({ code: ErrorCode.INSUFFICIENT_SHARES });
    expect(await positionOf(u.id, marketId, 'yes')).toMatchObject({ quantity: 10, reserved: 10 });
  });

  it('8 parallel market BUYs sweep a book of 4 sellers: liquidity is never sold twice, ledger consistent, WX conserved', async () => {
    const exchange = await createExchange(0);
    const marketId = await createMarket((await createUser()).id);
    const sellers = await Promise.all(Array.from({ length: 4 }, () => createUser({ balance: 50 })));
    for (const [i, s] of sellers.entries()) {
      await giveShares(s.id, marketId, 'yes', 10);
      await ob.service.placeOrder(s.id, marketId, { side: 'yes', action: 'sell', price: 0.5 + i * 0.05, quantity: 10 });
    }
    const buyers = await Promise.all(Array.from({ length: 8 }, () => createUser({ balance: 100 })));
    const cashBefore = await cashInSystem([marketId]);

    const results = await Promise.allSettled(
      buyers.map((b) => ob.service.executeMarketTrade({ userId: b.id, marketId, side: 'yes', action: 'buy', amount: 6 }))
    );
    // book holds 40 shares worth ~22 WX; 8 x 6 WX = 48 WX of demand -> some buyers must be refused, none may oversell
    for (const r of rejected(results)) {
      expect(r.reason?.statusCode).toBeGreaterThanOrEqual(400);
      expect(r.reason?.statusCode).toBeLessThan(500);
    }
    const bought = await Promise.all(buyers.map(async (b) => (await positionOf(b.id, marketId, 'yes'))?.quantity ?? 0));
    const totalBought = bought.reduce((s, q) => s + q, 0);
    expect(totalBought).toBeGreaterThan(0);
    expect(totalBought).toBeLessThanOrEqual(40 + 1e-6);
    for (const s of sellers) {
      const p = await positionOf(s.id, marketId, 'yes');
      expect(p!.quantity).toBeGreaterThanOrEqual(-1e-8);
    }
    await assertLedgerInvariants(marketId);
    expect(await cashInSystem([marketId])).toBeCloseTo(cashBefore, D);
    const feeSum = Number((await db('trades').where({ market_id: marketId }).sum({ f: 'fee' }).first())!.f);
    expect((await balanceOf(exchange.id)).total).toBeCloseTo(feeSum, D);
  });
});

describe('Cancellation (2c): reserve is returned exactly once, also under races', () => {
  let ob: ReturnType<typeof makeOrderBook>;
  beforeEach(() => {
    ob = makeOrderBook();
  });
  afterEach(async () => {
    await settle(100);
  });

  it('cancelling a partially filled SELL releases only the unfilled shares; sold shares are gone, proceeds credited', async () => {
    await createExchange(0);
    const seller = await createUser();
    const buyer = await createUser();
    const marketId = await createMarket(seller.id);
    await giveShares(seller.id, marketId, 'yes', 10);
    const sell = await ob.service.placeOrder(seller.id, marketId, { side: 'yes', action: 'sell', price: 0.6, quantity: 10 });
    await ob.service.placeOrder(buyer.id, marketId, { side: 'yes', action: 'buy', price: 0.6, quantity: 4 });

    await ob.service.cancelOrder(seller.id, sell.id);
    expect(await positionOf(seller.id, marketId, 'yes')).toMatchObject({ quantity: 6, reserved: 0 });
    expect((await balanceOf(seller.id)).available).toBeCloseTo(1000 + 4 * 0.6 * (1 - FEE), D);
    expect((await db('orders').where('id', sell.id).first()).status).toBe('cancelled');
    await assertLedgerInvariants(marketId);
  });

  it('5 parallel cancels of the same BUY order: exactly one succeeds, the reserve is refunded once', async () => {
    const u = await createUser();
    const marketId = await createMarket(u.id);
    const order = await ob.service.placeOrder(u.id, marketId, { side: 'yes', action: 'buy', price: 0.6, quantity: 10 });

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => ob.service.cancelOrder(u.id, order.id)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of rejected(results)) expect(r.reason).toMatchObject({ code: ErrorCode.ORDER_ALREADY_CANCELLED });
    expect(await balanceOf(u.id)).toMatchObject({ available: 1000, reserved: 0 });
    expect(await db('balance_transactions').where({ user_id: u.id, type: 'refund' })).toHaveLength(1);
  });

  it('race cancel vs fill (20 rounds): maker BUY 10 is cancelled while a taker SELL 4 hits it -> reserve fully released, maker pays only for what was filled', async () => {
    await createExchange(0);
    const outcomes = { cancelledFirst: 0, filledFirst: 0 };
    for (let round = 0; round < 20; round++) {
      const maker = await createUser();
      const taker = await createUser();
      const marketId = await createMarket(maker.id);
      await giveShares(taker.id, marketId, 'yes', 4);
      const buy = await ob.service.placeOrder(maker.id, marketId, { side: 'yes', action: 'buy', price: 0.5, quantity: 10 });

      // alternate which request is issued first so both interleavings are exercised
      const doCancel = () => ob.service.cancelOrder(maker.id, buy.id);
      const doSell = () => ob.service.placeOrder(taker.id, marketId, { side: 'yes', action: 'sell', price: 0.5, quantity: 4 });
      let cancel: Settled, sell: Settled;
      if (round % 2 === 0) [cancel, sell] = await Promise.allSettled([doCancel(), doSell()]);
      else {
        // sell first, cancel after a small jitter (0..9 ms) so it lands inside the matching transaction
        const p = doSell();
        await settle(round % 10);
        [sell, cancel] = await Promise.allSettled([p, doCancel()]);
      }
      expect(cancel.status).toBe('fulfilled'); // remaining > 0 in every interleaving
      expect(sell.status).toBe('fulfilled');

      const filled = (await positionOf(maker.id, marketId, 'yes'))?.quantity ?? 0;
      expect([0, 4]).toContain(Number(filled.toFixed(6)));
      filled > 0 ? outcomes.filledFirst++ : outcomes.cancelledFirst++;

      const bal = await balanceOf(maker.id);
      expect(bal.reserved).toBeCloseTo(0, D);
      expect(bal.available).toBeCloseTo(1000 - filled * 0.5 * (1 + FEE), D);
      const takerPos = await positionOf(taker.id, marketId, 'yes');
      expect(takerPos!.quantity + filled).toBeCloseTo(4, D); // shares conserved
      await assertLedgerInvariants(marketId);
    }
    // eslint-disable-next-line no-console
    console.log(`cancel-vs-fill interleavings: ${JSON.stringify(outcomes)}`);
  });

  it('race cancel vs full fill (20 rounds): maker BUY 4 cancelled while taker SELL 4 hits it -> either "cancelled + nothing traded" or "filled + ORDER_ALREADY_FILLED", never both', async () => {
    await createExchange(0);
    const outcomes = { cancelledFirst: 0, filledFirst: 0 };
    for (let round = 0; round < 20; round++) {
      const maker = await createUser();
      const taker = await createUser();
      const marketId = await createMarket(maker.id);
      await giveShares(taker.id, marketId, 'yes', 4);
      const buy = await ob.service.placeOrder(maker.id, marketId, { side: 'yes', action: 'buy', price: 0.5, quantity: 4 });

      const doCancel = () => ob.service.cancelOrder(maker.id, buy.id);
      const doSell = () => ob.service.placeOrder(taker.id, marketId, { side: 'yes', action: 'sell', price: 0.5, quantity: 4 });
      let cancel: Settled;
      if (round % 2 === 0) [cancel] = await Promise.allSettled([doCancel(), doSell()]);
      else {
        const p = doSell();
        await settle(round % 10);
        [, cancel] = await Promise.allSettled([p, doCancel()]);
      }
      cancel.status === 'fulfilled' ? outcomes.cancelledFirst++ : outcomes.filledFirst++;
      const row = await db('orders').where('id', buy.id).first();
      const trades = Number((await db('trades').where({ market_id: marketId }).count('* as c').first())!.c);
      if (cancel.status === 'fulfilled') {
        expect(row.status).toBe('cancelled');
        expect(trades).toBe(0);
        expect(await balanceOf(maker.id)).toMatchObject({ available: 1000, reserved: 0 });
      } else {
        expect(cancel.reason).toMatchObject({ code: ErrorCode.ORDER_ALREADY_FILLED });
        expect(row.status).toBe('filled');
        expect(trades).toBe(1);
        expect((await balanceOf(maker.id)).available).toBeCloseTo(1000 - 2 * (1 + FEE), D);
      }
      await assertLedgerInvariants(marketId);
    }
    // eslint-disable-next-line no-console
    console.log(`cancel-vs-full-fill interleavings: ${JSON.stringify(outcomes)}`);
  });

  // BUG-12: known defect, see docs/test-report/README.md. Lock-order inversion: placeOrder locks
  // balances -> orders (matching), cancelOrder locks orders -> balances. The test widens the race
  // window deterministically by delaying the complementary-matching step of placeOrder (src is
  // unchanged, only the timing is controlled). it.failing passes while the bug exists.
  it.failing('[BUG-12] same user cancels his resting BUY YES while placing a complementary BUY NO -> both succeed, no deadlock', async () => {
    const u = await createUser();
    const marketId = await createMarket(u.id);
    const yes = await ob.service.placeOrder(u.id, marketId, { side: 'yes', action: 'buy', price: 0.4, quantity: 5 });

    const svc = ob.service as any;
    const original = svc.matchComplementaryBuyOrders.bind(svc);
    jest.spyOn(svc, 'matchComplementaryBuyOrders').mockImplementation(async (...args: any[]) => {
      await settle(300); // placeOrder already holds the user's balance row lock here
      return original(...args);
    });

    const place = ob.service.placeOrder(u.id, marketId, { side: 'no', action: 'buy', price: 0.65, quantity: 5 });
    await settle(100);
    const cancel = ob.service.cancelOrder(u.id, yes.id); // locks the YES order, then waits for the balance
    const rs = await Promise.allSettled([place, cancel]);
    jest.restoreAllMocks();

    // whatever happened, the ledger must stay consistent (the loser is rolled back)
    await assertLedgerInvariants(marketId);
    expect(rejected(rs).map((r) => String(r.reason?.message ?? r.reason))).toEqual([]);
  });
});
