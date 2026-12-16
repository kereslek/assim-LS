#!/usr/bin/env node
// Probe (site.yml input `probe`, v0.9.3): every WebKit live-audit hang sat in the fit walk (v0.9.2 candidate on made-up data:
// 'fit walk 2d 393'; v0.9.2 live: 'fit walk 3d 375 · closing'), the only part of the walk that resizes the page. This repeats the
// walk's last steps many times on the big made-up case: the workspace opened from the best find, History's ranges, Compare with
// a search and the keyboard up (the page made 420 px tall and back), a pool picked, Esc twice, the wait for it to close, then the
// next width. Each call is timed (60 s at most); a call that sits is named, with whether the page's script answers and draws
// frames. Prints timings and counts only.
//   node tools/candidate/probe-resize.mjs --browser webkit --device "iPhone 15" --page tools/candidate/index.html [--rounds 40]
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const require = createRequire(import.meta.url), pw = require('playwright');
const BROWSER = opt('browser', 'webkit'), DEVICE = opt('device', 'iPhone 15'), PAGE = opt('page', 'tools/candidate/index.html');
const ROUNDS = +opt('rounds', BROWSER === 'webkit' ? '48' : '12'), BUDGET = +opt('minutes', '40') * 60e3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (pr, ms) => { pr.catch(() => {}); return Promise.race([pr, sleep(ms).then(() => '__timeout')]); };
const srv = spawn('node', [path.join(ROOT, 'tools/serve-fixtures.mjs'), '--page', PAGE, '--port', '8743', '--case', opt('case', 'big')], { cwd: ROOT });
const URL0 = await new Promise((r) => srv.stdout.once('data', (d) => r(String(d).trim())));
const T0 = Date.now();

const stats = {}; // call → [n, total ms, max ms]
const stalls = [];
let page = null, stuck = false;
async function diag() {
  const js = await within(page.evaluate(() => ({ hidden: document.hidden, ws: !!document.querySelector('#ws') && !document.querySelector('#ws').hidden, w: innerWidth })), 5000);
  if (js === '__timeout') return 'the script is stuck';
  const fr = await within(page.evaluate(() => new Promise((res) => { let n = 0; const t = performance.now(); const f = () => { n++; if (performance.now() - t < 1000) requestAnimationFrame(f); else res(n); }; requestAnimationFrame(f); setTimeout(() => res(n), 3000); })), 8000);
  return `the script answers (workspace ${js.ws ? 'open' : 'closed'}, ${js.w} px${js.hidden ? ', hidden' : ''}), ${fr === '__timeout' ? 'the frame probe got no answer' : fr ? fr + ' frames in 1 s' : 'no frame in 3 s'}`;
}
async function call(name, fn) {
  if (stuck) throw new Error('stuck');
  const t = Date.now(), pr = fn(); pr.catch(() => {});
  let r = await within(pr, 15000);
  if (r === '__timeout') {
    const d = await diag();
    r = await within(pr, 45000);
    if (r === '__timeout') { stuck = true; stalls.push(`${name}: no answer in 60 s; at 15 s ${d}; now ${await diag()}`); throw new Error('stuck'); }
    stalls.push(`${name}: answered after ${Math.round((Date.now() - t) / 1000)} s (at 15 s ${d})`);
  }
  const ms = Date.now() - t, s = stats[name] || (stats[name] = [0, 0, 0]);
  s[0]++; s[1] += ms; s[2] = Math.max(s[2], ms);
  return r;
}
const ev = (name, fn, arg) => call(name, () => page.evaluate(fn, arg));

const browser = await pw[BROWSER].launch();
const dev = { ...pw.devices[DEVICE] }; delete dev.defaultBrowserType;
const ctx = await browser.newContext(dev);
await ctx.addInitScript(() => { localStorage.setItem('lps.hint', '1'); localStorage.setItem('lps.hxtip', '1'); localStorage.setItem('lps.stable', '1'); window.__lpsHooks = {}; });
page = await ctx.newPage();
let errs = 0; page.on('pageerror', () => errs++);
let done = 0;
try {
  await page.goto(URL0);
  await page.waitForSelector('#lockscreen:not([hidden])'); await page.fill('#pass', 'made-up fixture passphrase'); await page.click('#unlock-btn');
  await page.waitForSelector('#app:not([hidden])', { timeout: 60000 }); await page.waitForFunction(() => document.querySelector('#best').children.length > 0, null, { timeout: 60000 }); await sleep(1500);
  const vp0 = page.viewportSize(), widths = [vp0.width, 360, 375, 430];
  for (let k = 0; k < ROUNDS && Date.now() - T0 < BUDGET; k++) {
    const look = Math.floor(k / 8) % 2 ? '2d' : '3d', w = widths[k % widths.length], next = widths[(k + 1) % widths.length];
    await ev('look switch', (v) => { const b = document.querySelector(`footer [data-act="view"][data-v="${v}"]`); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); }, look); await sleep(250);
    if (!(await ev('open the workspace', () => { const b = document.querySelector('#best [data-act="ws-hist"]'); if (!b) return false; window.dispatchEvent(new WheelEvent('wheel')); b.scrollIntoView({ block: 'center' }); b.click(); return true; }))) { stalls.push('no History button on the best find'); break; }
    await call('wait for the workspace', () => page.waitForFunction(() => { const x = document.querySelector('#ws'); return x && !x.hidden && !!document.querySelector('#ws-body > .ws-in'); }, null, { timeout: 8000 }).catch(() => {})); await sleep(400);
    for (const v of ['overview', 'history']) { await ev('a tab', (v) => { const b = document.querySelector(`#ws-tabs [data-v="${v}"]`); if (b) b.click(); }, v); await sleep(500); }
    for (const d of ['365', '90']) { await ev('a range', (d) => { const b = document.querySelector(`#ws [data-act="ws-range"][data-v="${d}"]`); if (b) b.click(); }, d); await sleep(400); }
    await ev('the day table', () => { const b = document.querySelector('#ws-body'); if (b) b.scrollTop = b.scrollHeight; }); await sleep(300);
    await ev('a tab', () => { const b = document.querySelector('#ws-tabs [data-v="compare"]'); if (b) b.click(); }); await sleep(500);
    if (await ev('Compare add', () => { const b = document.querySelector('#ws [data-act="ws-cmp-add"]'); if (!b) return false; b.click(); return true; })) {
      await sleep(400); await ev('focus the search', () => { const f = document.querySelector('#ws-q'); if (f) f.focus(); });
      await call('keyboard.type', () => page.keyboard.type('VE', { delay: 40 })); await sleep(400);
      if (w < 700) { await call('setViewportSize (keyboard up)', () => page.setViewportSize({ width: w, height: 420 })); await sleep(350); await call('setViewportSize (keyboard down)', () => page.setViewportSize({ width: w, height: vp0.height })); await sleep(300); }
      await ev('pick', () => { const b = document.querySelector('#ws .ws-sug [data-act="ws-cmp-pick"]'); if (b) b.click(); }); await sleep(600);
    }
    // closing, as the fit walk: Esc twice, the wait, then the next width
    await call('keyboard.press Escape', () => page.keyboard.press('Escape')); await sleep(150);
    await call('keyboard.press Escape', () => page.keyboard.press('Escape')); await sleep(150);
    await call('waitForFunction closed (4 s)', () => page.waitForFunction(() => { const x = document.querySelector('#ws'); return !x || x.hidden; }, null, { timeout: 4000 }).catch(() => {}));
    if (await call('isVisible', () => page.isVisible('#ws'))) { await call('keyboard.press Escape', () => page.keyboard.press('Escape')); await sleep(150); }
    await call('setViewportSize (next width)', () => page.setViewportSize({ width: next, height: vp0.height })); await sleep(350);
    done++;
  }
} catch (e) { if (!stuck) stalls.push('stopped: ' + String(e.name || 'Error').replace(/[^A-Za-z]/g, '')); }
console.log(`${BROWSER}: ${done} rounds of the fit walk's close and resize in ${Math.round((Date.now() - T0) / 1000)} s, page errors ${errs}`);
for (const [k, [n, t, mx]] of Object.entries(stats)) console.log(`   ${k}: ${n} calls, mean ${Math.round(t / n)} ms, longest ${mx} ms`);
console.log(stalls.length ? `   stalls: ${stalls.join(' | ')}` : '   stalls: none');
await within(browser.close(), 10000);
srv.kill('SIGTERM');
process.exit(0);
