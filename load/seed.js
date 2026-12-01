/**
 * Seeds the LOCAL load stand through the public API: logs in the seeded admin, registers load users
 * (INITIAL_USER_BALANCE=1000000 WX each), creates markets and puts resting orders into every book.
 * Writes load/.state.json (tokens + market ids) for run-load.js. Refuses non-local targets.
 */
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) throw new Error(`refusing non-local target ${BASE}`);
const API = `${BASE}/api/v1`;
const USERS = Number(process.env.LOAD_USERS || 8);
const MARKETS = Number(process.env.LOAD_MARKETS || 20);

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

(async () => {
  const admin = await call('POST', '/auth/login', { email: 'admin@example.com', password: 'Password123' });
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const tag = `${Date.now().toString(36)}${i}`;
    const r = await call('POST', '/auth/register', {
      email: `load_${tag}@load.local`, username: `load_${tag}`, password: 'LoadTest123', displayName: `Load ${i}`, legalConsent: true,
    });
    users.push({ id: r.user.id, token: r.accessToken });
  }
  const markets = [];
  const closesAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  for (let i = 0; i < MARKETS; i++) {
    const m = await call('POST', '/markets', {
      title: `Load test market #${i + 1}: will the stand survive?`,
      description: 'Market created by load/seed.js on the local load-test stand.',
      resolutionCriteria: 'Synthetic market for load testing, never resolved.',
      closesAt, tags: ['load'],
    }, admin.accessToken);
    markets.push(m.id);
  }
  // resting orders: 5 YES bids (0.30..0.34) and 5 NO bids (0.30..0.34) per market.
  // YES price + NO price < 1, so nothing matches and the book keeps 10 levels.
  for (const marketId of markets) {
    for (let l = 0; l < 5; l++) {
      const u = users[l % users.length];
      await call('POST', `/orders/${marketId}`, { side: 'yes', action: 'buy', price: 0.3 + l * 0.01, quantity: 10 }, u.token);
      await call('POST', `/orders/${marketId}`, { side: 'no', action: 'buy', price: 0.3 + l * 0.01, quantity: 10 }, users[(l + 1) % users.length].token);
    }
  }
  const state = { base: BASE, createdAt: new Date().toISOString(), users, markets };
  fs.writeFileSync(path.join(__dirname, '.state.json'), JSON.stringify(state, null, 2));
  console.log(`seeded ${users.length} users, ${markets.length} markets, ${markets.length * 10} resting orders`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
