/**
 * Load test of the LOCAL stand with autocannon (generator runs on the same machine as the backend).
 *   MODE=nolimit  levels 10/50/100 connections x 30 s for 4 endpoints (backend started with RATE_LIMIT=off)
 *   MODE=limit    same endpoints with the default rate limit (backend started with RATE_LIMIT=on)
 * Latency percentiles are computed from every single response time (exact p50/p95/p99), status codes
 * come from autocannon. Results: load/results/<mode>/<endpoint>-c<N>.json and load/results/RESULTS.md.
 */
const fs = require('fs');
const path = require('path');
const autocannon = require('autocannon');

const state = JSON.parse(fs.readFileSync(path.join(__dirname, '.state.json'), 'utf8'));
const BASE = process.env.BASE_URL || state.base;
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) throw new Error(`refusing non-local target ${BASE}`);
const MODE = process.env.MODE || 'nolimit';
const LEVELS = (process.env.LEVELS || '10,50,100').split(',').map(Number);
const DURATION = Number(process.env.DURATION || 30);
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const BACKEND_PID = process.env.BACKEND_PID ? Number(process.env.BACKEND_PID) : null;
const outDir = path.join(__dirname, 'results', MODE);
fs.mkdirSync(outDir, { recursive: true });

const pick = (arr, i) => arr[i % arr.length];
let seq = 0;

const endpoints = {
  'GET /api/v1/markets': () => ({ method: 'GET', path: '/api/v1/markets?page=1&limit=20' }),
  'GET /api/v1/markets/:id': () => ({ method: 'GET', path: `/api/v1/markets/${pick(state.markets, seq++)}` }),
  'GET /api/v1/orders/book/:marketId': () => ({ method: 'GET', path: `/api/v1/orders/book/${pick(state.markets, seq++)}` }),
  'POST /api/v1/orders/:marketId': () => {
    const n = seq++;
    const u = pick(state.users, n);
    return {
      method: 'POST',
      path: `/api/v1/orders/${pick(state.markets, n * 7)}`,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${u.token}` },
      // resting BUY YES far below the best ask (0.53) and below 1 - best NO bid -> no matching
      body: JSON.stringify({ side: 'yes', action: 'buy', price: Number((0.05 + (n % 15) / 100).toFixed(2)), quantity: 1 }),
    };
  },
};
const slug = (name) => name.replace(/^(GET|POST) \/api\/v1\//, '$1-').replace(/[/:]+/g, '_').toLowerCase();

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

function runOne(name, connections, duration) {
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
        requests: [{ setupRequest: (req) => ({ ...req, ...endpoints[name]() }) }],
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
        const out = {
          endpoint: name, mode: MODE, connections, durationSec: duration, startedAt: new Date(t0).toISOString(),
          requests: total, rps: Number((total / res.duration).toFixed(1)),
          latencyMs: {
            p50: percentile(latencies, 50), p95: percentile(latencies, 95), p99: percentile(latencies, 99),
            max: latencies[total - 1] ?? null, mean: total ? Number((latencies.reduce((s, x) => s + x, 0) / total).toFixed(2)) : null,
          },
          statusCodes: statuses,
          status2xx: ok2xx, status429: r429, non2xx,
          errorRatePct: total ? Number(((non2xx + res.errors + res.timeouts) / (total + res.errors + res.timeouts) * 100).toFixed(3)) : null,
          share429Pct: total ? Number((r429 / total * 100).toFixed(3)) : null,
          socketErrors: res.errors, timeouts: res.timeouts,
          backend: cpu0 && cpu1 ? {
            pid: BACKEND_PID,
            avgCpuPct: Number((((cpu1.ticks - cpu0.ticks) / 100) / wall * 100).toFixed(1)),
            peakRssMb: Number(peakRss.toFixed(1)),
          } : null,
          autocannon: { latency: res.latency, requests: res.requests, throughput: res.throughput, non2xx: res.non2xx, duration: res.duration },
        };
        resolve(out);
      }
    );
    inst.on('response', (_client, statusCode, _bytes, responseTime) => {
      latencies.push(responseTime);
      statuses[statusCode] = (statuses[statusCode] || 0) + 1;
    });
  });
}

(async () => {
  for (const name of Object.keys(endpoints)) {
    if (ONLY && !ONLY.some((o) => name.includes(o))) continue;
    if (process.env.WARMUP !== '0') await runOne(name, 10, 5); // not recorded
    for (const c of LEVELS) {
      const r = await runOne(name, c, DURATION);
      fs.writeFileSync(path.join(outDir, `${slug(name)}-c${c}.json`), JSON.stringify(r, null, 2));
      console.log(`${MODE} ${name} c=${c}: ${r.requests} req, ${r.rps} rps, p50 ${r.latencyMs.p50} p95 ${r.latencyMs.p95} p99 ${r.latencyMs.p99} ms, non2xx ${r.non2xx} (429: ${r.status429}), errors ${r.socketErrors}, timeouts ${r.timeouts}`);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
