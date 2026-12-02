/**
 * Seeds the LOCAL stand for the matching load scenario:
 *   - taker users (cash from INITIAL_USER_BALANCE) and seller users
 *   - one open market (the built-in market-maker also places a small ladder on create)
 *   - sellers receive a large YES inventory via SQL (same idea as the test helper giveShares)
 *   - a deep resting YES ask ladder is posted through the public API
 *
 * Writes load/.state.json for run-matching.js. Refuses non-local targets.
 */
const fs = require('fs');
const path = require('path');
const { giveYesShares, snapshot } = require('./matching-db');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) throw new Error(`refusing non-local target ${BASE}`);
const API = `${BASE}/api/v1`;

// Auth limiter is hardcoded at 20 req / 15 min / IP (src/app.ts) and has no env override.
// Stay at 1 login + 10 takers + 8 sellers = 19 auth calls so the seed is not 429'd.
const TAKERS = Number(process.env.LOAD_TAKERS || 10);
const SELLERS = Number(process.env.LOAD_SELLERS || 8);
const ASK_LEVELS = Number(process.env.LOAD_ASK_LEVELS || 20);       // 0.40 .. 0.59
const ASK_QTY = Number(process.env.LOAD_ASK_QTY || 100000);         // shares per level
const ASK_START = Number(process.env.LOAD_ASK_START || 0.4);

async function call(method, url, body, token) {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(json)}`);
  return json.data;
}

async function register(prefix, i) {
  const tag = `${prefix}_${Date.now().toString(36)}${i}`;
  const r = await call('POST', '/auth/register', {
    email: `${tag}@load.local`,
    username: tag.slice(0, 30),
    password: 'LoadTest123',
    displayName: `${prefix} ${i}`,
    legalConsent: true,
  });
  return { id: r.user.id, token: r.accessToken, username: r.user.username };
}

(async () => {
  const admin = await call('POST', '/auth/login', { email: 'admin@example.com', password: 'Password123' });

  const takers = [];
  for (let i = 0; i < TAKERS; i++) takers.push(await register('taker', i));
  const sellers = [];
  for (let i = 0; i < SELLERS; i++) sellers.push(await register('seller', i));

  const closesAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  const market = await call('POST', '/markets', {
    title: 'Matching load market: deep pre-seeded YES asks',
    description: 'Synthetic market for the local matching load scenario. Never resolved.',
    resolutionCriteria: 'Synthetic market for load testing, never resolved.',
    closesAt,
    tags: ['load', 'matching'],
  }, admin.accessToken);

  // Each seller must cover the levels they will post (levels are assigned round-robin).
  const levelsPerSeller = Math.ceil(ASK_LEVELS / sellers.length);
  const inventory = levelsPerSeller * ASK_QTY;
  for (const s of sellers) {
    giveYesShares(s.id, market.id, inventory, 0.5);
  }

  const asks = [];
  for (let l = 0; l < ASK_LEVELS; l++) {
    const price = Number((ASK_START + l * 0.01).toFixed(2));
    const s = sellers[l % sellers.length];
    const order = await call(
      'POST',
      `/orders/${market.id}`,
      { side: 'yes', action: 'sell', price, quantity: ASK_QTY },
      s.token
    );
    asks.push({ id: order.id, price, quantity: ASK_QTY, sellerId: s.id, status: order.status });
  }

  const before = snapshot();
  const state = {
    scenario: 'matching',
    base: BASE,
    createdAt: new Date().toISOString(),
    marketId: market.id,
    takers,
    sellers,
    askLevels: ASK_LEVELS,
    askQtyPerLevel: ASK_QTY,
    askStart: ASK_START,
    inventoryPerSeller: inventory,
    asks: asks.map((a) => ({ id: a.id, price: a.price, quantity: a.quantity })),
    wxBefore: before,
  };
  fs.writeFileSync(path.join(__dirname, '.state.json'), JSON.stringify(state, null, 2));
  console.log(
    `seeded ${takers.length} takers, ${sellers.length} sellers, 1 market, ` +
    `${ASK_LEVELS} YES ask levels x ${ASK_QTY} shares (total ${ASK_LEVELS * ASK_QTY}); ` +
    `WX_total after seed = ${before.wx_total}, trades so far = ${before.trades}`
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
