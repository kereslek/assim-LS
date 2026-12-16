#!/usr/bin/env node
// Probe (site.yml input `probe`, v0.9.3): the WebKit live audit on the big made-up case (300 pools, a year of history each) sat
// 2 minutes in its numbers walk with the page's script not answering; earlier jobs sat in the fit walk. In WebKit this
//   1. walks every pool's History as the numbers walk does (open it, All, the default range, the audit's readers), twice (3D,
//      then 2D), timing each step: the slowest per step and the pool's place in the list, the web process's memory every 50
//      pools, and any step that sits (named, with whether the script answers, and how long until it answers again);
//   2. runs the live audit's phone walk on the big case (its call tracker and main-thread watch);
//   3. repeats the fit walk's close and resize (probe-resize.mjs) with the time left.
// In Chromium only step 3 runs. Prints timings, counts and MB only.
//   node tools/candidate/probe-walks.mjs --browser webkit --device "iPhone 15" --page tools/candidate/index.html
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { BAD_NUMBERS, MARK_LINES } from '../overlap.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const require = createRequire(import.meta.url), pw = require('playwright');
const BROWSER = opt('browser', 'webkit'), DEVICE = opt('device', 'iPhone 15'), PAGE = opt('page', 'tools/candidate/index.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (pr, ms) => { pr.catch(() => {}); return Promise.race([pr, sleep(ms).then(() => '__timeout')]); };
const webMB = () => { try { const kb = execFileSync('ps', ['-C', 'WPEWebProcess,WebKitWebProcess', '-o', 'rss='], { encoding: 'utf8', timeout: 5000 }).split(/\s+/).filter(Boolean).map(Number); return kb.length ? Math.round(Math.max(...kb) / 1024) : null; } catch (e) { return null; } };
const T0 = Date.now();
const run = (script, extra = [], env = {}) => new Promise((res) => { const c = spawn('node', [path.join(ROOT, script), ...extra], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...env } }); c.on('exit', res); });

async function numbersProbe() {
  const srv = spawn('node', [path.join(ROOT, 'tools/serve-fixtures.mjs'), '--page', PAGE, '--port', '8744', '--case', 'big'], { cwd: ROOT });
  const URL0 = await new Promise((r) => srv.stdout.once('data', (d) => r(String(d).trim())));
  const browser = await pw[BROWSER].launch();
  for (const look of args.includes('--one') ? ['3d'] : ['3d', '2d']) {
    const dev = { ...pw.devices[DEVICE] }; delete dev.defaultBrowserType;
    const ctx = await browser.newContext(dev);
    await ctx.addInitScript((m) => { localStorage.setItem('lps.view', m); localStorage.setItem('lps.hint', '1'); localStorage.setItem('lps.hxtip', '1'); localStorage.setItem('lps.stable', '1'); window.__lpsHooks = window.__lpsHooks || {}; }, look);
    const p = await ctx.newPage();
    let errs = 0; p.on('pageerror', () => errs++);
    const st = {}, out = [];
    let stuck = null;
    const step = async (name, i, fn, arg) => {
      const t = Date.now(), pr = p.evaluate(fn, arg); pr.catch(() => {});
      let r = await within(pr, 15000);
      if (r === '__timeout') {
        const js = await within(p.evaluate(() => 1), 5000);
        const at15 = js === 1 ? 'the script answers' : 'the script is stuck';
        r = await within(pr, 45000);
        if (r === '__timeout') {
          let back = null; const t1 = Date.now();
          while (Date.now() - t1 < 240000) { if ((await within(p.evaluate(() => 1), 10000)) === 1) { back = Date.now(); break; } await sleep(5000); }
          stuck = `${name} at pool ${i + 1}: no answer in 60 s (at 15 s ${at15}; web process ${webMB()} MB); ${back ? `the script answered again ${Math.round((back - t) / 1000)} s after the step began` : 'the script did not answer again within 5 minutes'}`;
          throw new Error('stuck');
        }
        out.push(`${name} at pool ${i + 1}: answered after ${Math.round((Date.now() - t) / 1000)} s (at 15 s ${at15})`);
      }
      const ms = Date.now() - t, s = st[name] || (st[name] = { n: 0, sum: 0, max: 0, at: 0 });
      s.n++; s.sum += ms; if (ms > s.max) { s.max = ms; s.at = i + 1; }
      return r;
    };
    const LA_GO = async ({ i, R }) => {
      const H = window.__lpsHooks, id = window.__laIds && window.__laIds[i];
      const frames = () => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 3000); });
      if (!H || !H.wsGo || !id) return 'none';
      if (R == null) { H.wsGo(id, 'history'); await frames(); await new Promise((r) => setTimeout(r, 40)); }
      else { const b = document.querySelector(`#ws [data-act="ws-range"][data-v="${R}"]`); if (!b) return 'norange'; if (b.getAttribute('aria-pressed') !== 'true') { b.click(); await frames(); await new Promise((r) => setTimeout(r, 40)); } }
      return document.querySelector('#ws .hs-stack svg[data-k]') ? 'ok' : 'other';
    };
    let n = 0, walked = 0;
    try {
      await p.goto(URL0);
      await p.waitForSelector('#lockscreen:not([hidden])'); await p.fill('#pass', 'made-up fixture passphrase'); await p.click('#unlock-btn');
      await p.waitForSelector('#app:not([hidden])', { timeout: 60000 }); await p.waitForFunction(() => document.querySelector('#best').children.length > 0, null, { timeout: 60000 }); await sleep(1500);
      n = await p.evaluate(() => { window.__laIds = window.__lpsHooks.ids ? window.__lpsHooks.ids() : []; return window.__laIds.length; });
      const tb = Date.now();
      for (let i = 0; i < n; i++) {
        await step('open History', i, LA_GO, { i, R: null });
        for (const R of ['0', '90']) {
          const s = await step(R === '0' ? 'History at All' : 'History at 90 days', i, LA_GO, { i, R });
          await step('the numbers check', i, BAD_NUMBERS, { root: '#ws', safe: true });
          if (s === 'ok') await step('the day-marker check', i, MARK_LINES);
        }
        walked++;
        if ((i + 1) % 50 === 0) { const c = await within(p.evaluate(() => ({ el: document.getElementsByTagName('*').length, cv: document.querySelectorAll('canvas').length })), 10000); out.push(`pool ${i + 1}: ${Math.round((Date.now() - tb) / 1000)} s, web process ${webMB()} MB, ${c.el} elements, ${c.cv} canvases`); }
      }
    } catch (e) { if (!stuck) out.push('stopped: ' + String(e.name || 'Error').replace(/[^A-Za-z]/g, '')); }
    console.log(`${BROWSER} numbers walk, ${look}: ${walked} of ${n} pools, page errors ${errs}`);
    for (const l of out) console.log('   ' + l);
    for (const [k, s] of Object.entries(st)) console.log(`   ${k}: ${s.n} steps, mean ${Math.round(s.sum / s.n)} ms, longest ${s.max} ms (pool ${s.at})`);
    console.log(`   ${stuck ? 'STUCK: ' + stuck : 'no step sat'}`);
    await within(ctx.close(), 15000);
  }
  await within(browser.close(), 15000);
  srv.kill('SIGTERM');
}

if (BROWSER === 'webkit' || args.includes('--numbers')) {
  await within(numbersProbe(), 25 * 60e3).then((r) => { if (r === '__timeout') console.log(`${BROWSER} numbers walk: not done in 25 minutes`); });
  const srv = spawn('node', [path.join(ROOT, 'tools/serve-fixtures.mjs'), '--page', PAGE, '--port', '8745', '--case', 'big'], { cwd: ROOT });
  const URL1 = await new Promise((r) => srv.stdout.once('data', (d) => r(String(d).trim())));
  const code = args.includes('--one') ? 0 : await run('tools/live-audit.mjs', ['--profile', 'phone', '--url', URL1, '--wait', '5'], { LOCK_PASSPHRASE: 'made-up fixture passphrase', LA_PAGE_FILE: PAGE, LA_STUCK_WAIT: '300' });
  console.log(`live audit on the big case (${BROWSER}): exit ${code}`);
  srv.kill('SIGTERM');
}
const left = Math.max(4, Math.floor((62 * 60e3 - (Date.now() - T0)) / 60e3));
await run('tools/candidate/probe-resize.mjs', ['--browser', BROWSER, '--device', DEVICE, '--page', PAGE, '--minutes', String(BROWSER === 'webkit' ? left : 4)]);
process.exit(0);
