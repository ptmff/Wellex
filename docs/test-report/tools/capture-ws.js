/**
 * Captures the real WebSocket traffic of the LOCAL stand while a trade happens:
 * client A (trader) authenticates and subscribes to a market + his portfolio, client B (observer)
 * subscribes to the same market; then A places a crossing BUY through the REST API.
 * Every frame is printed with a timestamp.   BASE_URL=http://127.0.0.1:3100 node capture-ws.js
 */
const path = require('path');
const WebSocket = require(require.resolve('ws', { paths: [path.join(__dirname, '../../../backend')] }));
const state = require(path.join(__dirname, '../../../load/.state.json'));

const BASE = process.env.BASE_URL || state.base;
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) throw new Error('local stand only');
const WS = BASE.replace(/^http/, 'ws') + '/ws';
const marketId = state.markets[0];
const trader = state.users[0];
const ts = () => `[${new Date().toISOString().slice(11, 23)}]`;
const short = (s) => (s.length > 135 ? s.slice(0, 135) + ` …(+${s.length - 135})` : s);

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS);
    ws.on('message', (d) => console.log(`${ts()} ${name} <- ${short(d.toString())}`));
    ws.on('open', () => resolve(ws));
  });
}
const send = (ws, name, msg) => {
  const shown = msg.token ? { ...msg, token: '<JWT of test user>' } : msg;
  console.log(`${ts()} ${name} -> ${JSON.stringify(shown)}`);
  ws.send(JSON.stringify(msg));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log(`$ node capture-ws.js   # ${WS}, market ${marketId}`);
  const a = await client('A(trader)');
  const b = await client('B(observer)');
  send(a, 'A(trader)', { type: 'auth', token: trader.token });
  send(a, 'A(trader)', { type: 'subscribe_market', marketId });
  send(a, 'A(trader)', { type: 'subscribe_portfolio' });
  send(b, 'B(observer)', { type: 'subscribe_market', marketId });
  await sleep(500);
  const body = { side: 'yes', action: 'buy', price: 0.55, quantity: 2 };
  console.log(`${ts()} REST -> POST /api/v1/orders/${marketId} ${JSON.stringify(body)}`);
  const res = await fetch(`${BASE}/api/v1/orders/${marketId}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${trader.token}` }, body: JSON.stringify(body),
  });
  const json = await res.json();
  const o = json.data;
  console.log(`${ts()} REST <- ${res.status} ${JSON.stringify({ id: o.id, status: o.status, filledQuantity: o.filledQuantity, remainingQuantity: o.remainingQuantity, price: o.price })}`);
  await sleep(2500);
  a.close();
  b.close();
})();
