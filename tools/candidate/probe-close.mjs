#!/usr/bin/env node
// Probe (site.yml input `probe`, v0.9.3): the WebKit live audit hung while the workspace closed in the 3D look at 375 px
// ('overlaps: fit walk 3d 375 · closing', live data, about 290 pools). On the big made-up case (300 pools, each with a year
// of history) this times, page-side, a tap on Close (the pool panel, the workspace after Compare) to the panel gone, the
// first frame after it, and the main thread's busy time in the 3 s after the tap: Chromium at CPU ×1, ×4 and ×6 (a proxy
// for an iPhone), WebKit as it runs. In WebKit (or with --audit) it then runs the live audit's phone walk on the big case.
// Prints timings and counts only.
//   node tools/candidate/probe-close.mjs --browser chromium --device "iPhone 15" --page tools/candidate/index.html [--audit]
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const require = createRequire(import.meta.url), pw = require('playwright');
const BROWSER = opt('browser', 'webkit'), DEVICE = opt('device', 'iPhone 15'), PAGE = opt('page', 'tools/candidate/index.html');
const MODE = opt('mode', '3d') === '2d' ? '2d' : '3d', ONLY_IDLE = args.includes('--idle'), CASE = opt('case', 'big'), RATES = BROWSER === 'chromium' ? (opt('rates', '1,4,6')).split(',').map(Number) : [1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (pr, ms) => { pr.catch(() => {}); return Promise.race([pr, sleep(ms).then(() => '__timeout')]); };
const srv = spawn('node', [path.join(ROOT, 'tools/serve-fixtures.mjs'), '--page', PAGE, '--port', '8742', '--case', CASE], { cwd: ROOT });
const URL0 = await new Promise((r) => srv.stdout.once('data', (d) => r(String(d).trim())));

// page side: from the press (pointerdown or keydown) to the panel hidden, to the first frame after, and the main thread's
// busy time over the 3 s after the press (a 16 ms timer's lateness, summed), with the longest single hold
const ARM = (sel) => {
  const M = window.__cm = { t0: 0, gone: 0, frame: 0, busy: 0, longest: 0, done: false };
  const start = () => {
    if (M.t0) return;
    M.t0 = performance.now();
    let last = M.t0;
    const iv = setInterval(() => { const t = performance.now(), late = t - last - 16; last = t; if (late > 0) { M.busy += late; M.longest = Math.max(M.longest, late); } if (t - M.t0 > 3000) { clearInterval(iv); M.done = true; } }, 16);
    const el = document.querySelector(sel);
    const look = () => { if (!el || el.hidden || !el.isConnected) { if (!M.gone) { M.gone = performance.now(); requestAnimationFrame(() => setTimeout(() => { M.frame = performance.now(); }, 0)); } return true; } return false; };
    if (!look()) new MutationObserver((ms, mo) => { if (look()) mo.disconnect(); }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  };
  addEventListener('pointerdown', start, { capture: true, once: true });
  addEventListener('keydown', start, { capture: true, once: true });
};
const READ = () => window.__cm;
const f0 = (x) => Math.round(x);

const browser = await pw[BROWSER].launch();
const measureAll = async () => { for (const rate of RATES) {
  const dev = { ...pw.devices[DEVICE] }; delete dev.defaultBrowserType;
  const ctx = await browser.newContext(dev);
  await ctx.addInitScript((m) => { localStorage.setItem('lps.view', m); localStorage.setItem('lps.hint', '1'); localStorage.setItem('lps.hxtip', '1'); localStorage.setItem('lps.stable', '1'); window.__lpsNoFlash = true; window.__lpsHooks = {}; }, MODE); // stables shown: the made-up best find is a stable pair
  const p = await ctx.newPage();
  let errs = 0; p.on('pageerror', () => errs++);
  const out = [];
  try {
    await p.goto(URL0);
    await p.waitForSelector('#lockscreen:not([hidden])'); await p.fill('#pass', 'made-up fixture passphrase'); await p.click('#unlock-btn');
    await p.waitForSelector('#app:not([hidden])', { timeout: 60000 }); await p.waitForFunction(() => document.querySelector('#best').children.length > 0, null, { timeout: 60000 }); await sleep(1500);
    await p.setViewportSize({ width: 375, height: 812 }); await sleep(800);
    const n = await p.evaluate(() => ({ rows: document.querySelectorAll('#all-tbl tbody tr.row').length, charts: document.querySelectorAll('.pz.liq, .pz.pz-bars').length, d3c: document.querySelectorAll('canvas.d3c').length, m3d: document.documentElement.classList.contains('m3d') }));
    out.push(`3D ${n.m3d ? 'on' : 'off'}: ${n.rows} rows, ${n.charts} charts, ${n.d3c} depth canvases`);
    if (BROWSER === 'chromium' && rate > 1) { const c = await ctx.newCDPSession(p); await c.send('Emulation.setCPUThrottlingRate', { rate }); }
    const measure = async (what, sel, how) => {
      await p.evaluate(ARM, sel);
      const t = Date.now();
      const r0 = await within(how(), 60000);
      await within(p.waitForFunction(() => window.__cm && window.__cm.done, null, { timeout: 30000 }), 35000);
      const m = await within(p.evaluate(READ), 10000);
      if (r0 === '__timeout' || m === '__timeout' || !m) { out.push(`${what}: no answer (${Date.now() - t} ms)`); return; }
      out.push(`${what}: gone ${m.gone ? f0(m.gone - m.t0) : '—'} ms, first frame ${m.frame ? f0(m.frame - m.t0) : '—'} ms, main thread busy ${f0(m.busy)} ms of 3 s (longest hold ${f0(m.longest)} ms)`);
    };
    // idle: nothing pressed, the page at rest (what the 3D look costs on its own)
    await measure('idle, nothing pressed', '#nothing-here', () => p.evaluate(() => dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))));
    for (let k = 0; k < (ONLY_IDLE ? 0 : 3); k++) {
      // the pool panel
      await p.evaluate(() => { const b = document.querySelector('#best [data-act="detail"]'); b.scrollIntoView({ block: 'center' }); b.click(); });
      await p.waitForSelector('#sheet:not([hidden])', { timeout: 15000 }).catch(() => {}); await sleep(1200);
      await measure(`pool panel, Close tapped (#${k + 1})`, '#sheet', () => p.tap('#sheet-close').catch(() => p.click('#sheet-close')));
      await sleep(600);
      // the workspace, on Compare with a pool picked (the fit walk's last steps), closed with Esc, then with Close
      await p.evaluate(() => { const b = document.querySelector('#best [data-act="ws-hist"]'); b.scrollIntoView({ block: 'center' }); b.click(); });
      await p.waitForFunction(() => { const w = document.querySelector('#ws'); return w && !w.hidden && !!document.querySelector('#ws-body > .ws-in'); }, null, { timeout: 15000 }).catch(() => {}); await sleep(800);
      for (const v of ['history', 'compare']) { await p.evaluate((v) => { const b = document.querySelector(`#ws-tabs [data-v="${v}"]`); if (b) b.click(); }, v); await sleep(900); }
      if (await p.evaluate(() => { const b = document.querySelector('#ws [data-act="ws-cmp-add"]'); if (!b) return false; b.click(); return true; })) {
        await sleep(500); await p.evaluate(() => { const f = document.querySelector('#ws-q'); if (f) f.focus(); });
        const q = await p.evaluate(() => (document.querySelector('#best h2') || { textContent: '' }).textContent.trim().slice(0, 2));
        await p.keyboard.type(q, { delay: 40 }); await sleep(500);
        await p.evaluate(() => { const b = document.querySelector('#ws .ws-sug [data-act="ws-cmp-pick"]'); if (b) b.click(); }); await sleep(900);
      }
      if (k === 1) await measure(`workspace on Compare, Esc twice (#${k + 1})`, '#ws', async () => { await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); });
      else await measure(`workspace on Compare, Close tapped (#${k + 1})`, '#ws', () => p.tap('#ws-close').catch(() => p.click('#ws-close')));
      await sleep(400);
      const t = Date.now(); const r = await within(p.setViewportSize({ width: k % 2 ? 375 : 430, height: 812 }), 60000);
      out.push(`  then a new width: ${r === '__timeout' ? 'NO ANSWER in 60 s' : (Date.now() - t) + ' ms'}`);
      await sleep(600);
    }
  } catch (e) { out.push('stopped: ' + String(e.name || 'Error').replace(/[^A-Za-z]/g, '')); if (process.env.PROBE_DEBUG === '1') console.error(e); }
  console.log(`${BROWSER} ${MODE} CPU ×${rate}:`); for (const l of out) console.log('   ' + l); console.log(`   page errors ${errs}`);
  await within(ctx.close(), 10000);
} };
// the timings above never hold the probe: 12 minutes at most, then the audit runs regardless
if ((await within(measureAll(), 720000)) === '__timeout') console.log(`${BROWSER}: the close timings did not finish in 12 minutes`);
await within(browser.close(), 10000);

// --audit: the live audit's phone walk (WebKit as an iPhone 15) on the big case, with its call tracker and main-thread watch
if (args.includes('--audit') || BROWSER === 'webkit') {
  const la = spawn('node', [path.join(ROOT, 'tools/live-audit.mjs'), '--profile', 'phone', '--url', URL0, '--wait', '5'], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, LOCK_PASSPHRASE: 'made-up fixture passphrase', LA_PAGE_FILE: PAGE, ...(BROWSER === 'chromium' ? { LA_PHONE_BROWSER: 'chromium' } : {}) } });
  const code = await new Promise((r) => la.on('exit', r));
  console.log(`live audit on the ${CASE} case (${BROWSER}): exit ${code}`);
}
srv.kill('SIGTERM');
process.exit(0);
