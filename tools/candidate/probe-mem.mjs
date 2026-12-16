#!/usr/bin/env node
// Probe (site.yml input `probe`, v0.9.3): the WebKit content process held about 0.9 GB after a walk through every pool's History
// and 1.8-1.9 GB at the end of the live audit's phone walk (big made-up case), and the one stall the audit caught came late in such
// a walk (the page's script silent for 2 minutes). This repeats one kind of action at a time and reads, after each kind, the WebKit
// content process's memory (Linux, by process name) or, in Chromium, the JS heap after a forced GC and the DOM nodes: an action
// whose repeats keep adding memory is the leak. Prints MB, counts and timings only.
//   node tools/candidate/probe-mem.mjs --browser webkit --device "iPhone 15" --page tools/candidate/index.html
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const require = createRequire(import.meta.url), pw = require('playwright');
const BROWSER = opt('browser', 'webkit'), DEVICE = opt('device', 'iPhone 15'), PAGE = opt('page', 'tools/candidate/index.html'), K = +opt('times', '1');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (pr, ms) => { pr.catch(() => {}); return Promise.race([pr, sleep(ms).then(() => '__timeout')]); };
const webMB = () => { try { const kb = execFileSync('ps', ['-C', 'WPEWebProcess,WebKitWebProcess', '-o', 'rss='], { encoding: 'utf8', timeout: 5000 }).split(/\s+/).filter(Boolean).map(Number); return kb.length ? Math.round(Math.max(...kb) / 1024) : null; } catch (e) { return null; } };
const srv = spawn('node', [path.join(ROOT, 'tools/serve-fixtures.mjs'), '--page', PAGE, '--port', '8746', '--case', 'big'], { cwd: ROOT });
const URL0 = await new Promise((r) => srv.stdout.once('data', (d) => r(String(d).trim())));
const browser = await pw[BROWSER].launch();
const dev = { ...pw.devices[DEVICE] }; delete dev.defaultBrowserType;
const ctx = await browser.newContext(dev);
await ctx.addInitScript(() => { localStorage.setItem('lps.view', '3d'); localStorage.setItem('lps.hint', '1'); localStorage.setItem('lps.hxtip', '1'); localStorage.setItem('lps.stable', '1'); window.__lpsHooks = window.__lpsHooks || {}; });
const p = await ctx.newPage();
let errs = 0; p.on('pageerror', () => errs++);
const cdp = BROWSER === 'chromium' ? await ctx.newCDPSession(p) : null;
if (cdp) await cdp.send('Performance.enable');
const ev = async (fn, arg) => { const r = await within(p.evaluate(fn, arg), 60000); if (r === '__timeout') throw Object.assign(new Error('stuck'), { name: 'PageStuck' }); return r; };
async function reading() {
  await sleep(1500);
  const c = await ev(() => ({ el: document.getElementsByTagName('*').length, cv: document.querySelectorAll('canvas').length }));
  if (cdp) { await cdp.send('HeapProfiler.collectGarbage'); const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value])); return { mem: Math.round(m.JSHeapUsedSize / 1e6), unit: 'MB JS heap', nodes: m.Nodes, el: c.el, cv: c.cv }; }
  return { mem: webMB(), unit: 'MB web process', nodes: null, el: c.el, cv: c.cv };
}
const frames = () => ev(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 2000); }));
const PHASES = [
  ['idle 20 s', 1, async () => { await sleep(20000); }],
  ['the look 3D → 2D → 3D', 15, async () => { for (const v of ['2d', '3d']) { await ev((v) => { const b = document.querySelector(`footer [data-act="view"][data-v="${v}"]`); if (b) b.click(); }, v); await sleep(500); } }],
  ['the pool panel opened and closed', 30, async () => { await ev(() => { const b = document.querySelector('#best [data-act="detail"]'); window.dispatchEvent(new WheelEvent('wheel')); b.scrollIntoView({ block: 'center' }); b.click(); }); await sleep(700); await ev(() => { const c = document.querySelector('#sheet-close'); if (c) c.click(); }); await sleep(400); }],
  ['a pool of the table in the panel', 30, async (i) => { await ev((i) => { const r = document.querySelectorAll('#all-tbl tbody tr.row[data-act="detail"]')[i % 40]; if (r) { window.dispatchEvent(new WheelEvent('wheel')); r.click(); } }, i); await sleep(700); await ev(() => { const c = document.querySelector('#sheet-close'); if (c) c.click(); }); await sleep(400); }],
  ['the workspace at All opened and closed', 30, async (i) => { await ev((i) => { const ids = window.__lpsHooks.ids(); window.__lpsHooks.wsGo(ids[i % ids.length], 'history'); }, i); await frames(); await ev(() => { const b = document.querySelector('#ws [data-act="ws-range"][data-v="0"]'); if (b) b.click(); }); await frames(); await sleep(300); await p.keyboard.press('Escape'); await sleep(400); }],
  ['the window 24H → 7D → 30D', 10, async () => { for (const w of ['24h', '7d', '30d']) { await ev((w) => { const b = document.querySelector(`#winseg button[data-w="${w}"]`); if (b) b.click(); }, w); await sleep(600); } }],
  ['the page 360 → 430 → 393 wide', 15, async () => { for (const w of [360, 430, 393]) { await p.setViewportSize({ width: w, height: 659 }); await sleep(450); } }],
  ['a refresh', 5, async () => { await ev(() => { const b = document.querySelector('[data-act="refresh"]'); if (b) b.click(); }); await sleep(3000); }],
];
const out = [];
try {
  await p.goto(URL0);
  await p.waitForSelector('#lockscreen:not([hidden])'); await p.fill('#pass', 'made-up fixture passphrase'); await p.click('#unlock-btn');
  await p.waitForSelector('#app:not([hidden])', { timeout: 60000 }); await p.waitForFunction(() => document.querySelector('#best').children.length > 0, null, { timeout: 60000 }); await sleep(2000);
  let a = await reading();
  out.push(`unlocked: ${a.mem} ${a.unit}${a.nodes != null ? `, ${a.nodes} nodes` : ''}, ${a.el} elements, ${a.cv} canvases`);
  for (let round = 1; round <= K; round++) for (const [name, n, fn] of PHASES) {
    const t = Date.now();
    for (let i = 0; i < n; i++) await fn(i);
    const b = await reading();
    out.push(`${name} ×${n}${K > 1 ? ` (round ${round})` : ''}: ${b.mem} ${b.unit} (${b.mem - a.mem >= 0 ? '+' : ''}${b.mem - a.mem})${b.nodes != null ? `, ${b.nodes} nodes (${b.nodes - a.nodes >= 0 ? '+' : ''}${b.nodes - a.nodes})` : ''}, ${b.el} elements, ${b.cv} canvases, ${Math.round((Date.now() - t) / 1000)} s`);
    a = b;
  }
} catch (e) { out.push('stopped: ' + String(e.name || 'Error').replace(/[^A-Za-z]/g, '')); }
console.log(`${BROWSER} memory by action (big case, 3D, ${DEVICE}), page errors ${errs}:`);
for (const l of out) console.log('   ' + l);
await within(browser.close(), 15000);
srv.kill('SIGTERM');
process.exit(0);
