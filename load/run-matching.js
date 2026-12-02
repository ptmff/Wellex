/**
 * Matching load on the LOCAL stand (autocannon on the same machine as the backend).
 * Crossing taker BUY YES against the deep pre-seeded YES ask book from seed-matching.js.
 *   MODE=nolimit  levels 10/50/100 connections x 30 s (backend started with RATE_LIMIT=off)
 * Latency percentiles are computed from every single response time (exact p50/p95/p99).
 * After each level, trade counts are read from the database. After the last level the
 * WX-conservation and no-negative-balance invariants are checked against the post-seed snapshot.
 * Results: load/results/matching/post-orders-matching-c<N>.json, invariants.json, SUMMARY.md
 */
const fs = require('fs');
const path = require('path');
const autocannon = require('autocannon');
const { snapshot } = require('./matching-db');

const state = JSON.parse(fs.readFileSync(path.join(__dirname, '.state.json'), 'utf8'));
const BASE = process.env.BASE_URL || state.base;
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) throw new Error(`refusing non-local target ${BASE}`);
if (state.scenario !== 'matching' || !state.marketId || !state.takers?.length) {
  throw new Error('load/.state.json is not a matching seed; run seed-matching.js first');
}

const MODE = 'nolimit';
const LEVELS = (process.env.LEVELS || '10,50,100').split(',').map(Number);
const DURATION = Number(process.env.DURATION || 30);
const TAKER_PRICE = Number(process.env.TAKER_PRICE || 0.8); // crosses every seeded ask (0.40–0.59)
const TAKER_QTY = Number(process.env.TAKER_QTY || 1);
const BACKEND_PID = process.env.BACKEND_PID ? Number(process.env.BACKEND_PID) : null;
const EPS = 1e-6;
const outDir = path.join(__dirname, 'results', 'matching');
fs.mkdirSync(outDir, { recursive: true });

const takers = state.takers;
const marketId = state.marketId;
let seq = 0;

function nextBuy() {
  const u = takers[seq++ % takers.length];
  return {
    method: 'POST',
    path: `/api/v1/orders/${marketId}`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${u.token}` },
    body: JSON.stringify({ side: 'yes', action: 'buy', price: TAKER_PRICE, quantity: TAKER_QTY }),
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function readCpuTicks(pid) {
  try {
    const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    const rss = Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024;
    return { ticks: Number(f[11]) + Number(f[12]), rssMb: rss };
  } catch {
    return null;
  }
}

function runOne(connections, duration) {
  return new Promise((resolve, reject) => {
    const latencies = [];
    const statuses = {};
    const t0 = Date.now();
    const cpu0 = BACKEND_PID && readCpuTicks(BACKEND_PID);
    let peakRss = cpu0 ? cpu0.rssMb : null;
    const sampler = BACKEND_PID && setInterval(() => {
      const s = readCpuTicks(BACKEND_PID);
      if (s && s.rssMb > peakRss) peakRss = s.rssMb;
    }, 1000);
    const inst = autocannon(
      {
        url: BASE,
        connections,
        duration,
        timeout: 10,
        requests: [{ setupRequest: (req) => ({ ...req, ...nextBuy() }) }],
      },
      (err, res) => {
        if (sampler) clearInterval(sampler);
        if (err) return reject(err);
        const wall = (Date.now() - t0) / 1000;
        const cpu1 = BACKEND_PID && readCpuTicks(BACKEND_PID);
        latencies.sort((a, b) => a - b);
        const total = latencies.length;
        const ok2xx = Object.entries(statuses).filter(([c]) => c.startsWith('2')).reduce((s, [, n]) => s + n, 0);
        const r429 = statuses['429'] || 0;
        const non2xx = total - ok2xx;
        resolve({
          endpoint: 'POST /api/v1/orders/:marketId (crossing BUY YES)',
          mode: MODE,
          scenario: 'matching',
          marketId,
          takerPrice: TAKER_PRICE,
          takerQty: TAKER_QTY,
          connections,
          durationSec: duration,
          startedAt: new Date(t0).toISOString(),
          requests: total,
          rps: Number((total / res.duration).toFixed(1)),
          latencyMs: {
            p50: percentile(latencies, 50),
            p95: percentile(latencies, 95),
            p99: percentile(latencies, 99),
            max: latencies[total - 1] ?? null,
            mean: total ? Number((latencies.reduce((s, x) => s + x, 0) / total).toFixed(2)) : null,
          },
          statusCodes: statuses,
          status2xx: ok2xx,
          status429: r429,
          non2xx,
          errorRatePct: total
            ? Number((((non2xx + res.errors + res.timeouts) / (total + res.errors + res.timeouts)) * 100).toFixed(3))
            : null,
          socketErrors: res.errors,
          timeouts: res.timeouts,
          backend: cpu0 && cpu1
            ? {
                pid: BACKEND_PID,
                avgCpuPct: Number((((cpu1.ticks - cpu0.ticks) / 100) / wall * 100).toFixed(1)),
                peakRssMb: Number(peakRss.toFixed(1)),
              }
            : null,
          autocannon: {
            latency: res.latency,
            requests: res.requests,
            throughput: res.throughput,
            non2xx: res.non2xx,
            duration: res.duration,
          },
        });
      }
    );
    inst.on('response', (_client, statusCode, _bytes, responseTime) => {
      latencies.push(responseTime);
      statuses[statusCode] = (statuses[statusCode] || 0) + 1;
    });
  });
}

function fmt(n, d = 2) {
  if (n === null || n === undefined) return '—';
  const x = Number(n);
  return Number.isInteger(x) && d === 0 ? String(x) : x.toLocaleString('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d });
}

(async () => {
  const seedSnap = snapshot();
  const wxBefore = Number(state.wxBefore?.wx_total ?? seedSnap.wx_total);
  console.log(
    `matching seed snapshot: WX_total=${seedSnap.wx_total} (available=${seedSnap.wx_available} reserved=${seedSnap.wx_reserved} collateral=${seedSnap.wx_collateral}) trades=${seedSnap.trades}`
  );
  console.log(
    `formula: WX_total = Σ available_cash + Σ reserved_cash + Σ liquidity_total  (must stay equal to ${wxBefore} after the run)`
  );

  if (process.env.WARMUP !== '0') {
    console.log('warmup: 10 connections x 5 s (not recorded in the table)');
    await runOne(10, 5);
    await new Promise((ok) => setTimeout(ok, 2000));
  }

  const rows = [];
  for (const c of LEVELS) {
    const before = snapshot();
    const r = await runOne(c, DURATION);
    const after = snapshot();
    r.tradesBefore = Number(before.trades);
    r.tradesAfter = Number(after.trades);
    r.tradesExecuted = Number(after.trades) - Number(before.trades);
    r.tradeQty = Number(after.trade_qty) - Number(before.trade_qty);
    r.tradeValue = Number(after.trade_value) - Number(before.trade_value);
    r.wxAfterLevel = after.wx_total;
    fs.writeFileSync(path.join(outDir, `post-orders-matching-c${c}.json`), JSON.stringify(r, null, 2));
    console.log(
      `nolimit matching POST /orders BUY YES@${TAKER_PRICE} c=${c}: ${r.requests} req, ${r.rps} rps, ` +
      `p50 ${r.latencyMs.p50} p95 ${r.latencyMs.p95} p99 ${r.latencyMs.p99} ms, ` +
      `errors ${r.errorRatePct}% (non2xx ${r.non2xx}, socket ${r.socketErrors}, timeout ${r.timeouts}), ` +
      `trades executed ${r.tradesExecuted} (qty ${r.tradeQty})`
    );
    rows.push(r);
    await new Promise((ok) => setTimeout(ok, 5000));
  }

  const finalSnap = snapshot();
  const wxAfter = Number(finalSnap.wx_total);
  const wxDelta = wxAfter - wxBefore;
  const conserved = Math.abs(wxDelta) <= EPS;
  const noNegBalances = Number(finalSnap.neg_balances) === 0;
  const noNegPositions = Number(finalSnap.neg_positions) === 0;
  const invariants = {
    formula: 'WX_total = SUM(balances.available_cash) + SUM(balances.reserved_cash) + SUM(markets.liquidity_total)',
    explanation:
      'A BUY-vs-SELL fill only moves cash between buyer, seller and the exchange fee sink (all in balances). ' +
      'A complementary YES+NO mint, if any, moves 1.0 WX per pair into markets.liquidity_total (spread/fees to exchange). ' +
      'Fees never leave the ledger. WX_total after the seed must equal WX_total after the load.',
    epsilon: EPS,
    before: state.wxBefore || seedSnap,
    after: finalSnap,
    wxBefore,
    wxAfter,
    wxDelta,
    conserved,
    noNegativeBalances: noNegBalances,
    noNegativePositions: noNegPositions,
    passed: conserved && noNegBalances && noNegPositions,
  };
  fs.writeFileSync(path.join(outDir, 'invariants.json'), JSON.stringify(invariants, null, 2));

  const table = [
    '| Соед. | Запросов за 30 с | RPS | p50, мс | p95, мс | p99, мс | Ошибки, % | Сделок (из БД) | Объём сделок, шт. |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.connections} | ${r.requests} | ${fmt(r.rps, 1)} | ${fmt(r.latencyMs.p50, 2)} | ${fmt(r.latencyMs.p95, 2)} | ${fmt(r.latencyMs.p99, 2)} | ${fmt(r.errorRatePct, 3)} | ${r.tradesExecuted} | ${fmt(r.tradeQty, 4)} |`
    ),
  ].join('\n');

  const summary = [
    '# Matching load (локальный стенд, режим nolimit)',
    '',
    'Сценарий: глубокий заранее выставленный аск YES, пересекающие тейкерские BUY YES @ 0,80 × 1 шт.',
    `Рынок: \`${marketId}\`. Лимитер выключен (\`RATE_LIMIT_MAX_REQUESTS=1000000000\`).`,
    '',
    table,
    '',
    '## Инварианты после прогона',
    '',
    'Формула сохранения WX (как `cashInSystem` в `backend/test/integration/concurrency.test.ts`):',
    '',
    '    WX_total = Σ balances.available_cash + Σ balances.reserved_cash + Σ markets.liquidity_total',
    '',
    'Деньги не покидают леджер: комиссия за сделку уходит на счёт `exchange`, залог сминченных пар YES+NO — в `liquidity_total`.',
    '',
    `| | После сида | После нагрузки | Δ |`,
    `|---|---|---|---|`,
    `| WX_total | ${wxBefore} | ${wxAfter} | ${wxDelta} |`,
    `| available_cash | ${invariants.before.wx_available} | ${finalSnap.wx_available} | |`,
    `| reserved_cash | ${invariants.before.wx_reserved} | ${finalSnap.wx_reserved} | |`,
    `| liquidity_total | ${invariants.before.wx_collateral} | ${finalSnap.wx_collateral} | |`,
    `| Сделок накопительно | ${invariants.before.trades} | ${finalSnap.trades} | ${Number(finalSnap.trades) - Number(invariants.before.trades)} |`,
    '',
    `Сохранение WX (|Δ| ≤ ${EPS}): ${conserved ? 'ДА' : 'НЕТ'}`,
    `Нет отрицательных балансов (available/reserved/total): ${noNegBalances ? 'ДА' : 'НЕТ'} (строк с нарушением: ${finalSnap.neg_balances})`,
    `Нет отрицательных позиций (quantity / reserved_quantity): ${noNegPositions ? 'ДА' : 'НЕТ'} (строк с нарушением: ${finalSnap.neg_positions})`,
    '',
    `Итог инвариантов: ${invariants.passed ? 'ПРОЙДЕНЫ' : 'НЕ ПРОЙДЕНЫ'}`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'SUMMARY.md'), summary);
  console.log('\n' + summary);
  if (!invariants.passed) process.exit(2);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
