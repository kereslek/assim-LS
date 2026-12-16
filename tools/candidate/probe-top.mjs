#!/usr/bin/env node
// Probe (site.yml input `probe`, v0.9.3): site-test's `top` check "…and hides again" failed 4 times in 39 on the v0.9.3 candidate in
// WebKit's Classic 2D (0 in 27 on v0.9.2). This replays the check's steps (a screen and a half down, a tap on ↑, the smooth scroll
// to the top, the button fading out) 20 times on each page, side by side, and reads page-side what happened after the tap: the
// scroll's time, the button's state 3 s on, whether the chart note showed and how many changes it went through, the frames drawn.
// Made-up data; counts and timings only.
//   node tools/candidate/probe-top.mjs --browser webkit --device "iPhone 15" --page tools/candidate/index.html
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const require = createRequire(import.meta.url), pw = require('playwright');
const BROWSER = opt('browser', 'webkit'), DEVICE = opt('device', 'iPhone 15'), PAGE = opt('page', 'tools/candidate/index.html'), N = +opt('n', '20');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serve = (page, port) => new Promise((res) => { const s = spawn('node', [path.join(ROOT, 'tools/serve-fixtures.mjs'), '--page', page, '--port', String(port)], { cwd: ROOT }); s.stdout.once('data', (d) => res([s, String(d).trim()])); });
const browser = await pw[BROWSER].launch();
for (const [name, file, port] of [['v0.9.2 (site/app)', 'site/app/index.html', 8751], ['candidate', PAGE, 8752]]) {
  const [srv, url] = await serve(file, port);
  const dev = { ...pw.devices[DEVICE] }; delete dev.defaultBrowserType;
  const ctx = await browser.newContext(dev);
  await ctx.addInitScript(() => { localStorage.setItem('lps.view', '2d'); localStorage.setItem('lps.stable', '1'); localStorage.setItem('lps.hxtip', '1'); window.__lpsNoFlash = true; window.__lpsHooks = {}; });
  await ctx.addInitScript(() => { // the note's changes and the frames, counted from inside
    const M = window.__tp = { tip: 0, shown: 0, frames: 0 };
    const f = () => { M.frames++; requestAnimationFrame(f); }; requestAnimationFrame(f);
    addEventListener('DOMContentLoaded', () => { const t = document.querySelector('#ctip'); if (t) new MutationObserver((ms) => { M.tip += ms.length; if (!t.hidden) M.shown++; }).observe(t, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] }); });
  });
  const p = await ctx.newPage();
  const res = { fail: 0, slowScroll: 0, tipShown: 0, tipChanges: [], frames: [], scrollMs: [] };
  try {
    await p.goto(url);
    await p.waitForSelector('#lockscreen:not([hidden])'); await p.fill('#pass', 'made-up fixture passphrase'); await p.click('#unlock-btn');
    await p.waitForSelector('#app:not([hidden])', { timeout: 60000 }); await p.waitForFunction(() => document.querySelector('#best').children.length > 0, null, { timeout: 60000 }); await sleep(1200);
    for (let i = 0; i < N; i++) {
      await p.evaluate(() => scrollTo(0, innerHeight * 1.6)); await sleep(700);
      await p.waitForFunction(() => document.querySelector('#totop').classList.contains('on'), null, { timeout: 3000 }).catch(() => {});
      await p.evaluate(() => { const M = window.__tp; M.tip = 0; M.shown = 0; M.f0 = M.frames; });
      const t = Date.now();
      await p.click('#totop');
      const ok0 = await p.waitForFunction(() => scrollY === 0, null, { timeout: 4000 }).then(() => true).catch(() => false);
      res.scrollMs.push(Date.now() - t); if (!ok0) res.slowScroll++;
      await sleep(3000);
      const s = await p.evaluate(() => { const b = document.querySelector('#totop'), cs = getComputedStyle(b), M = window.__tp, c = document.querySelector('#ctip'); return { on: cs.visibility === 'visible' && +cs.opacity > 0, cls: b.classList.contains('on'), y: scrollY, tip: M.tip, shown: M.shown, frames: M.frames - M.f0, tipNow: !!c && !c.hidden }; });
      if (s.on) res.fail++;
      if (s.shown) res.tipShown++;
      res.tipChanges.push(s.tip); res.frames.push(s.frames);
      if (s.on || s.tip > 50) console.log(`   ${name} #${i + 1}: button ${s.on ? 'STILL SHOWN' : 'hidden'} (class on ${s.cls}, scrollY ${Math.round(s.y)}), the note changed ${s.tip} times (${s.tipNow ? 'showing' : 'hidden'} at the end), ${s.frames} frames in the ~3.5 s`);
      await p.mouse.move(1, 1); await sleep(200);
    }
  } catch (e) { console.log(`   ${name}: stopped ${String(e.name || 'Error').replace(/[^A-Za-z]/g, '')}`); }
  const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null), mx = (a) => (a.length ? Math.max(...a) : null);
  console.log(`${BROWSER} 2D ${name}: button still shown 3 s after the scroll ${res.fail} of ${N}; the scroll took median ${med(res.scrollMs)} ms (over 4 s ${res.slowScroll}); the note showed in ${res.tipShown} runs, changes median ${med(res.tipChanges)}, most ${mx(res.tipChanges)}; frames median ${med(res.frames)}, fewest ${res.frames.length ? Math.min(...res.frames) : null}`);
  await ctx.close().catch(() => {});
  srv.kill('SIGTERM');
}
await browser.close().catch(() => {});
process.exit(0);
