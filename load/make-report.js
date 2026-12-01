/** Builds load/results/RESULTS.md from the JSON files written by run-load.js (no numbers are typed by hand). */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, 'results');
const order = ['GET /api/v1/markets', 'GET /api/v1/markets/:id', 'GET /api/v1/orders/book/:marketId', 'POST /api/v1/orders/:marketId'];
const f = (x, d = 1) => (x == null ? '—' : Number(x).toFixed(d).replace('.', ','));
let md = '# Результаты нагрузочного теста (локальный стенд)\n\nСгенерировано `load/make-report.js` из `load/results/<mode>/*.json`.\n';
for (const mode of ['nolimit', 'limit']) {
  const dir = path.join(root, mode);
  if (!fs.existsSync(dir)) continue;
  const rows = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
  rows.sort((a, b) => order.indexOf(a.endpoint) - order.indexOf(b.endpoint) || a.connections - b.connections);
  md += `\n## Режим \`${mode}\` (${mode === 'nolimit' ? 'RATE_LIMIT_MAX_REQUESTS=1000000000 — общий лимитер фактически выключен' : 'лимитер по умолчанию: 300 запросов / 60 с на ключ (по факту на IP, см. BUG-10)'})\n\n`;
  md += '| Эндпоинт | Соед. | Запросов | RPS | p50, мс | p95, мс | p99, мс | max, мс | 2xx | 429 | Доля ошибок (не 2xx + сокет/таймаут), % | Доля 429, % | CPU бэкенда, % | RSS пик, МБ |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
  for (const r of rows) {
    md += `| \`${r.endpoint}\` | ${r.connections} | ${r.requests} | ${f(r.rps)} | ${f(r.latencyMs.p50, 2)} | ${f(r.latencyMs.p95, 2)} | ${f(r.latencyMs.p99, 2)} | ${f(r.latencyMs.max, 1)} | ${r.status2xx} | ${r.status429} | ${f(r.errorRatePct, 2)} | ${f(r.share429Pct, 2)} | ${r.backend ? f(r.backend.avgCpuPct) : '—'} | ${r.backend ? f(r.backend.peakRssMb) : '—'} |\n`;
  }
  const machine = path.join(dir, 'machine.txt');
  if (fs.existsSync(machine)) md += `\nМашина и окружение (вывод \`load/machine-info.sh\` перед прогоном):\n\n\`\`\`\n${fs.readFileSync(machine, 'utf8').trim()}\n\`\`\`\n`;
}
fs.writeFileSync(path.join(root, 'RESULTS.md'), md);
console.log(md);
