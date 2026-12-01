/**
 * YooKassa payments (scenario 2b of the course-paper review) through the real HTTP API on a real
 * PostgreSQL + Redis. The real YooKassaPaymentProvider (src/modules/economy/payment.yookassa.ts) is
 * used; only the outbound HTTP calls to api.yookassa.ru are answered by an in-memory fake, so no
 * real money / network is involved. Webhook handling re-fetches the payment from "YooKassa"
 * (never trusts the body) and must credit WX exactly once per payment.
 */
jest.mock('../../src/modules/economy/payment.provider', () => {
  const actual = jest.requireActual('../../src/modules/economy/payment.provider');
  const { YooKassaPaymentProvider } = jest.requireActual('../../src/modules/economy/payment.yookassa');
  return { ...actual, paymentProvider: new YooKassaPaymentProvider() };
});

import { config } from '../../src/config';
import { logger } from '../../src/common/logger';
import { db } from '../../src/database/connection';
import { balanceOf, createUser } from '../helpers/db';
import { API, bearer, createTestApp } from '../helpers/app';

type FakePayment = { id: string; status: string; paid: boolean; amount: { value: string; currency: string }; metadata: Record<string, string> };

/** Minimal fake of the YooKassa REST API v3 (POST /payments, GET /payments/:id). */
const yoo = {
  payments: new Map<string, FakePayment>(),
  calls: [] as Array<{ method: string; url: string }>,
  seq: 0,
};
const realFetch = global.fetch;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeAll(() => {
  Object.assign(config as any, {
    PAYMENT_PROVIDER: 'yookassa',
    YOOKASSA_SHOP_ID: 'test-shop-id',
    YOOKASSA_SECRET_KEY: 'test_fake_secret_key',
  });
  // negative cases log expected errors (amount mismatch, 404 from YooKassa) - keep the run log readable
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
  jest.spyOn(global, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = String(input);
    if (!url.startsWith('https://api.yookassa.ru/v3')) return realFetch(input, init);
    const method = init?.method ?? 'GET';
    yoo.calls.push({ method, url });
    if (method === 'POST' && url.endsWith('/payments')) {
      const body = JSON.parse(init.body);
      const id = `yk_test_${++yoo.seq}`;
      const p: FakePayment = { id, status: 'pending', paid: false, amount: body.amount, metadata: body.metadata };
      yoo.payments.set(id, p);
      return json(200, { ...p, confirmation: { type: 'redirect', confirmation_url: `https://yoomoney.test/checkout/${id}` } });
    }
    const m = url.match(/\/payments\/([^/?]+)$/);
    if (method === 'GET' && m) {
      const p = yoo.payments.get(decodeURIComponent(m[1]));
      return p ? json(200, p) : json(404, { type: 'error', code: 'not_found', description: 'Payment not found' });
    }
    return json(400, { type: 'error', code: 'invalid_request' });
  });
});

afterAll(() => {
  jest.restoreAllMocks();
});

describe('YooKassa webhook — WX are credited exactly once per payment', () => {
  const t = createTestApp();
  afterAll(() => t.close());
  beforeEach(() => {
    yoo.payments.clear();
    yoo.calls = [];
  });

  /** Create a purchase through the API -> pending payment in fake YooKassa. */
  async function startPurchase(token: string, packageSlug = 'starter') {
    const res = await t.api().post(`${API}/economy/purchase`).set(bearer(token)).send({ packageSlug });
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ status: 'pending', provider: 'yookassa' });
    expect(res.body.data.confirmationUrl).toMatch(/^https:\/\/yoomoney\.test\/checkout\//);
    const row = await db('coin_purchases').where('id', res.body.data.purchaseId).first();
    return { purchaseId: row.id as string, paymentId: row.provider_ref as string };
  }

  const webhook = (paymentId: string, purchaseId: string, event = 'payment.succeeded') =>
    t.api().post(`${API}/economy/webhooks/yookassa`).send({
      type: 'notification',
      event,
      object: { id: paymentId, status: event.split('.')[1], metadata: { purchaseId } },
    });

  async function purchaseLedger(userId: string) {
    return db('balance_transactions').where({ user_id: userId, type: 'purchase' });
  }

  it('purchase creates a pending payment, no WX before payment; webhook while still pending credits nothing', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    expect(yoo.calls).toEqual([{ method: 'POST', url: 'https://api.yookassa.ru/v3/payments' }]);
    expect((await balanceOf(u.id)).available).toBe(1000);

    const res = await webhook(paymentId, purchaseId, 'payment.waiting_for_capture');
    expect(res.status).toBe(200);
    expect((await balanceOf(u.id)).available).toBe(1000);
    expect((await db('coin_purchases').where('id', purchaseId).first()).status).toBe('pending');
  });

  it('the same payment.succeeded webhook delivered 3 times in a row credits +500 WX once', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    Object.assign(yoo.payments.get(paymentId)!, { status: 'succeeded', paid: true });

    for (let i = 0; i < 3; i++) {
      const res = await webhook(paymentId, purchaseId);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ purchaseId, status: 'succeeded' });
    }
    expect((await balanceOf(u.id)).available).toBe(1500);
    expect(await purchaseLedger(u.id)).toHaveLength(1);
    expect((await db('coin_purchases').where('id', purchaseId).first()).status).toBe('succeeded');
  });

  it('10 identical webhooks delivered in parallel credit +500 WX once', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    Object.assign(yoo.payments.get(paymentId)!, { status: 'succeeded', paid: true });

    const results = await Promise.all(Array.from({ length: 10 }, () => webhook(paymentId, purchaseId)));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect((await balanceOf(u.id)).available).toBe(1500);
    expect(await purchaseLedger(u.id)).toHaveLength(1);
  });

  it('webhooks racing with client status polling (GET /economy/purchases/:id syncs with YooKassa) credit once', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    Object.assign(yoo.payments.get(paymentId)!, { status: 'succeeded', paid: true });

    const reqs = Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0 ? webhook(paymentId, purchaseId) : t.api().get(`${API}/economy/purchases/${purchaseId}`).set(bearer(u.token))
    );
    const results = await Promise.all(reqs);
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect((await balanceOf(u.id)).available).toBe(1500);
    expect(await purchaseLedger(u.id)).toHaveLength(1);
  });

  it('two different payments of one user, webhooks for both in parallel x5: each credited once (+500 and +2000)', async () => {
    const u = await createUser({ balance: 1000 });
    const a = await startPurchase(u.token, 'starter');
    const b = await startPurchase(u.token, 'pack');
    for (const p of [a, b]) Object.assign(yoo.payments.get(p.paymentId)!, { status: 'succeeded', paid: true });

    const reqs = Array.from({ length: 10 }, (_, i) => (i % 2 ? webhook(a.paymentId, a.purchaseId) : webhook(b.paymentId, b.purchaseId)));
    await Promise.all(reqs);
    expect((await balanceOf(u.id)).available).toBe(3500);
    expect(await purchaseLedger(u.id)).toHaveLength(2);
  });

  it('forged webhook: body says "succeeded" but YooKassa API still reports pending -> no WX', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    const res = await webhook(paymentId, purchaseId, 'payment.succeeded');
    expect(res.status).toBe(200);
    expect(yoo.calls.some((c) => c.method === 'GET' && c.url.endsWith(`/payments/${paymentId}`))).toBe(true);
    expect((await balanceOf(u.id)).available).toBe(1000);
  });

  it('amount mismatch (paid 1.00 RUB for a 49.00 RUB package) -> purchase failed, no WX', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    Object.assign(yoo.payments.get(paymentId)!, { status: 'succeeded', paid: true, amount: { value: '1.00', currency: 'RUB' } });
    const res = await webhook(paymentId, purchaseId);
    expect(res.body.data).toEqual({ purchaseId, status: 'failed' });
    expect((await balanceOf(u.id)).available).toBe(1000);
    expect((await db('coin_purchases').where('id', purchaseId).first()).status).toBe('failed');
  });

  it('payment.canceled -> purchase failed, no WX; unknown payment id -> 400, invalid body -> 400', async () => {
    const u = await createUser({ balance: 1000 });
    const { purchaseId, paymentId } = await startPurchase(u.token);
    Object.assign(yoo.payments.get(paymentId)!, { status: 'canceled', paid: false });
    const res = await webhook(paymentId, purchaseId, 'payment.canceled');
    expect(res.body.data).toEqual({ purchaseId, status: 'failed' });
    expect((await balanceOf(u.id)).available).toBe(1000);

    const unknown = await webhook('yk_does_not_exist', '00000000-0000-0000-0000-000000000000');
    expect(unknown.status).toBe(400); // fake YooKassa answers 404 -> provider throws -> router replies 400
    const invalid = await t.api().post(`${API}/economy/webhooks/yookassa`).send({ foo: 'bar' });
    expect(invalid.status).toBe(400);
  });
});
