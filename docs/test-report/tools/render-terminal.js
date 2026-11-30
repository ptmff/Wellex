/**
 * Renders a captured terminal transcript (plain text) into a terminal-styled HTML page and takes a
 * headless-Chromium screenshot of it. The text is the real, unedited output of the command.
 *   node render-terminal.js <input.txt> <output.png> "<window title>"
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [input, output, title = 'terminal'] = process.argv.slice(2);
const text = fs.readFileSync(input, 'utf8').replace(/\s+$/, '');
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function colorize(line) {
  if (line.startsWith('$ ')) return `<span class="prompt">$</span> <span class="cmd">${esc(line.slice(2))}</span>`;
  let h = esc(line);
  h = h.replace(/(&quot;|")([^"]*?)\1(\s*:)/g, '<span class="key">"$2"</span>$3');
  h = h.replace(/:\s*"([^"]*)"/g, ': <span class="str">"$1"</span>');
  h = h.replace(/(:\s*)(-?\d+(?:\.\d+)?)(?=[,\s}\]]|$)/g, '$1<span class="num">$2</span>');
  h = h.replace(/(:\s*)(true|false|null)\b/g, '$1<span class="kw">$2</span>');
  h = h.replace(/^(\[[0-9:.TZ-]+\])/, '<span class="ts">$1</span>');
  h = h.replace(/(&lt;-|-&gt;)/g, '<span class="arrow">$1</span>');
  return h;
}

const lines = text.split('\n');
const width = Math.min(1600, Math.max(900, Math.max(...lines.map((l) => l.length)) * 8.4 + 60));
const height = lines.length * 19 + 90;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#1e1f29;font:13.5px/19px "DejaVu Sans Mono","Liberation Mono",monospace;color:#e6e6e6}
.bar{height:34px;background:#2b2d3a;display:flex;align-items:center;padding:0 14px;gap:8px}
.dot{width:12px;height:12px;border-radius:50%}.t{margin-left:14px;color:#aab;font:13px sans-serif}
pre{margin:0;padding:14px 20px;white-space:pre}
.prompt{color:#50fa7b}.cmd{color:#f1fa8c}.key{color:#8be9fd}.str{color:#f1fa8c}.num{color:#bd93f9}.kw{color:#ff79c6}.ts{color:#6272a4}.arrow{color:#ffb86c}
</style></head><body><div class="bar"><span class="dot" style="background:#ff5555"></span><span class="dot" style="background:#f1fa8c"></span><span class="dot" style="background:#50fa7b"></span><span class="t">${esc(title)}</span></div><pre>${lines.map(colorize).join('\n')}</pre></body></html>`;

const htmlPath = output.replace(/\.png$/, '.html');
fs.writeFileSync(htmlPath, html);
execFileSync('google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  `--window-size=${Math.round(width)},${height}`, `--screenshot=${path.resolve(output)}`, `file://${path.resolve(htmlPath)}`,
], { stdio: 'ignore' });
console.log(`${output} (${Math.round(width)}x${height})`);
