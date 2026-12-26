#!/usr/bin/env node
// Live-site audit: opens the deployed dashboard, unlocks it with the real passphrase and clicks every
// visible control, in two profiles (WebKit as an iPhone 15, Chromium at 1440×900).
//
//   LOCK_PASSPHRASE=… node tools/live-audit.mjs [--profile phone|laptop|all] [--url <page>] [--wait 300]
//   LOCK_PASSPHRASE=… node tools/live-audit.mjs --links …   v0.8.7: only the links (every link's shape; external ones fetched, counts per host)
//
// PRIVACY: the unlocked page shows the owner's sealed data. This script prints ONLY pass/fail, counts,
// control kinds and timings: never page text, numbers, names, error messages or screenshots, and it
// saves nothing to disk. Exception messages are reduced to their class name.
// Playwright comes from the environment (NODE_PATH); never npm install in the repo.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { TEXT_OVERLAP, DISC_FOOT, BAD_NUMBERS, MARK_LINES, STICKY_COVER, EDGES } from './overlap.mjs';
import { FINGERS, HOST_BOX, pinchPts } from './gestures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (k, d = null) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const PAGE_URL = opt('url', 'https://kereslek.github.io/assim-LS/442edd62612a5a84cc58/');
const WAIT_S = +opt('wait', '300');
const PROFILE = opt('profile', 'all');
const PASS = process.env.LOCK_PASSPHRASE || '';
const require = createRequire(import.meta.url);
const pw = require('playwright');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// v0.9.2: the phase a profile is in (fixed text, never the page's): a profile that sits in one phase for 5 minutes says which, every
// 5 minutes (a WebKit job sat in the walk without a word until its job's time ran out)
const PHASE = { now: 'start', at: Date.now(), log: [] };
const phase = (name) => { PHASE.now = name; PHASE.at = Date.now(); PHASE.log.push([PHASE.at, name]); if (PHASE.log.length > 4000) PHASE.log.splice(0, 1000); };
const phaseAt = (t) => { let n = 'start'; for (const [at, name] of PHASE.log) { if (at > t) break; n = name; } return n; };
// v0.9.3: every call the walk makes to the page is tracked (its method name, fixed text): one that sits 15 s gets a diagnosis
// (does the page's script answer, does it draw frames, when did its own timer last tick); one that sits CALL_MAX ends the
// profile with those words, instead of a job that sits until its time runs out (v0.9.2: 'fit walk 3d 375 · closing', 31 min).
// After that every call fails at once, so the walk unwinds to its report. Counts, method names and seconds only.
const CALL_MAX = +(process.env.LA_CALL_MAX || 120) * 1000;
const W = { calls: new Map(), n: 0, stuck: null, slow: [], raw: null, tag: '', freeze: { n1: 0, n5: 0, n10: 0, max: 0, maxIn: '', audit: 0, auditMax: 0, auditIn: '' }, evals: [] };
const stuckErr = () => Object.assign(new Error('stuck'), { name: 'PageStuck' });
function track(name, pr, limit = CALL_MAX, own = false) {
  if (W.stuck) { pr.catch(() => {}); return Promise.reject(stuckErr()); }
  const id = ++W.n, rec = { name, at: Date.now(), phase: PHASE.now, limit, diag: null, ev: own };
  let stop; const gate = new Promise((res, rej) => { stop = rej; }); gate.catch(() => {});
  rec.stop = () => stop(stuckErr());
  W.calls.set(id, rec); pr.catch(() => {});
  return Promise.race([pr, gate]).finally(() => { W.calls.delete(id); if (rec.ev) { W.evals.push([rec.at, Date.now()]); if (W.evals.length > 4000) W.evals.splice(0, 1000); } });
}
// a Playwright object whose promise-returning methods are tracked (the page, its keyboard, mouse and touchscreen, its locators)
const SUB = new Set(['keyboard', 'mouse', 'touchscreen']);
function watched(obj, label) {
  return new Proxy(obj, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (typeof k !== 'string') return v;
      if (SUB.has(k) && v && typeof v === 'object') return watched(v, k);
      if (typeof v !== 'function') return v;
      if (k === 'on' || k === 'once' || k === 'off' || k.startsWith('_')) return v.bind(t);
      // a reload or a new address starts a fresh page timer: what the old one saw is read first
      if (label === 'page' && (k === 'reload' || k === 'goto')) return (...a) => track(`${label}.${k}`, hbRead(t).then(() => v.apply(t, a)));
      return (...a) => {
        const out = v.apply(t, a);
        // the audit's own page-side readers (TEXT_OVERLAP, EDGES, ENUM…: named in capitals, not async) hold the main thread themselves
        const own = k === 'evaluate' && typeof a[0] === 'function' && a[0].constructor.name !== 'AsyncFunction' && /^[A-Z][A-Z_]{2,}$/.test(a[0].name);
        const fnName = k === 'evaluate' && typeof a[0] === 'function' && /^[A-Za-z_]\w{0,30}$/.test(a[0].name) ? `(${a[0].name})` : ''; // the audit's own function names (fixed text)
        if (out && typeof out.then === 'function') return track(`${label}.${k}${fnName}`, out, CALL_MAX, own);
        if (out && typeof out === 'object' && typeof out.first === 'function' && typeof out.boundingBox === 'function' && typeof out.scrollIntoViewIfNeeded === 'function') return watched(out, 'locator'); // a locator (its class is renamed in the bundle)
        return out;
      };
    },
  });
}
const within = (pr, ms) => { pr.catch(() => {}); return Promise.race([pr, sleep(ms).then(() => '__timeout')]); };
// v0.9.3: the WebKit content process's memory (Linux, by process name; MB only): a page that grows without end slows WebKit down
const webMB = () => { try { const o = execFileSync('ps', ['-C', 'WPEWebProcess,WebKitWebProcess', '-o', 'rss='], { encoding: 'utf8', timeout: 5000 }); const kb = o.split(/\s+/).filter(Boolean).map(Number); return kb.length ? Math.round(Math.max(...kb) / 1024) : null; } catch (e) { return null; } };
// v0.9.3: the WebKit content process seen from the OS (Linux): is a silent page busy (its main thread on the CPU: script, layout,
// a collection) or blocked (asleep, waiting on another process or a lock)? Each thread's CPU over 2 s, the main thread's state and
// the busiest thread's name (the engine's own thread names, never anything of the page)
async function procDiag(names = 'WPEWebProcess,WebKitWebProcess') {
  try {
    const rows = execFileSync('ps', ['-C', names, '-o', 'pid=,rss='], { encoding: 'utf8', timeout: 5000 }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter((r) => r.length === 2);
    if (!rows.length) return '';
    const pid = rows.sort((a, b) => b[1] - a[1])[0][0];
    const read = () => { const o = {}; for (const tid of fs.readdirSync(`/proc/${pid}/task`)) { try { const st = fs.readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8'), f = st.slice(st.lastIndexOf(')') + 2).split(' '); o[tid] = { state: f[0], cpu: +f[11] + +f[12], comm: fs.readFileSync(`/proc/${pid}/task/${tid}/comm`, 'utf8').trim().replace(/[^\w .:-]/g, '').slice(0, 24) }; } catch (e) { /* a thread that ended */ } } return o; };
    const a = read(); await sleep(2000); const b = read();
    const pct = (tid) => (a[tid] && b[tid] ? Math.round(b[tid].cpu - a[tid].cpu) : 0); // clock ticks of 10 ms over 2 s = %/2... ×0.5
    const all = Object.keys(b).map((t) => [t, pct(t) / 2]).sort((x, y) => y[1] - x[1]);
    let wchan = ''; try { wchan = fs.readFileSync(`/proc/${pid}/task/${pid}/wchan`, 'utf8').trim().replace(/[^\w]/g, '').slice(0, 30); } catch (e) { /* not readable */ }
    const main = b[String(pid)] || {};
    return `; its main thread ${main.state === 'R' ? 'running' : main.state === 'S' ? 'asleep' : main.state === 'D' ? 'in the disk' : main.state || '?'}${wchan && wchan !== '0' ? ` (${wchan})` : ''} at ${pct(String(pid)) / 2}% CPU, the process at ${Math.round(all.reduce((x, y) => x + y[1], 0))}% over 2 s, its busiest thread '${b[all[0][0]] ? b[all[0][0]].comm : '?'}' at ${all[0][1]}%`;
  } catch (e) { return ''; }
}
// what the page is doing while a call sits (the raw page, never tracked): fixed words and numbers only
async function diagnose(page) {
  const js = await within(page.evaluate(() => ({ tick: window.__laHB ? Math.round((performance.now() - window.__laHB.last) / 1000) : -1, hidden: document.hidden, anim: document.getAnimations().filter((a) => a.playState === 'running').length })), 5000);
  const mb = webMB(), mem = mb ? `; the web process holds ${mb} MB${await procDiag()}` : '';
  if (js === '__timeout' || !js) return `the script is stuck (no answer in 5 s)${mem}`;
  const fr = await within(page.evaluate(() => new Promise((res) => { let n = 0; const t = performance.now(); const f = () => { n++; if (performance.now() - t < 1000) requestAnimationFrame(f); else res(n); }; requestAnimationFrame(f); setTimeout(() => res(n), 3000); })), 8000);
  return `the script answers (its timer ticked ${js.tick} s ago${js.hidden ? ', the page is hidden' : ''}, ${js.anim} animations running), ${fr === '__timeout' ? 'the frame probe got no answer' : fr ? `${fr} frames in 1 s` : 'no frame drawn in 3 s'}${mem}`;
}
setInterval(async () => {
  if (!W.raw || W.stuck) return;
  const now = Date.now();
  if (LOCALDBG && process.env.LA_DEBUG_CALLS) console.error('in flight:', [...W.calls.values()].map((r) => `${r.name} ${Math.round((now - r.at) / 1000)}s ${r.diag || ''}`).join(' | ') || 'none', '· phase', PHASE.now);
  for (const rec of W.calls.values()) {
    const age = now - rec.at;
    if (age >= 15000 && !rec.diag) {
      rec.diag = 'reading';
      rec.diag = await diagnose(W.raw).catch(() => 'the diagnosis failed');
      if (W.slow.length < 12) W.slow.push(`'${rec.name}' sat ${Math.round((Date.now() - rec.at) / 1000)} s in '${rec.phase}': ${rec.diag}`);
      console.log(`[${W.tag}] slow call: '${rec.name}' unanswered for ${Math.round((Date.now() - rec.at) / 1000)} s in '${rec.phase}': ${rec.diag}`);
    }
    if (age >= rec.limit && !W.stuck) {
      const d = rec.diag && rec.diag !== 'reading' ? rec.diag : await diagnose(W.raw).catch(() => 'the diagnosis failed');
      W.stuck = `'${rec.name}' unanswered for ${Math.round(age / 1000)} s in '${rec.phase}': ${d}`;
      W.stuckAt = rec.at;
      console.log(`[${W.tag}] stuck: ${W.stuck}`);
      for (const r of W.calls.values()) r.stop();
      return;
    }
  }
}, 5000).unref();
// the page's own timer (an init script) ticks every 200 ms: a gap over 1 s is the main thread held that long. Read back at the
// end of each step, filed under the phase it began in, and set apart when the audit's own script (an evaluate) ran over it
const HB_INIT = () => {
  if (window.__laHB || window.top !== window) return;
  const H = window.__laHB = { last: performance.now(), gaps: [] };
  setInterval(() => { const t = performance.now(), g = t - H.last; H.last = t; if (g > 1000 && H.gaps.length < 400) H.gaps.push([Date.now(), Math.round(g)]); }, 200);
};
async function hbRead(page) {
  const g = await within(page.evaluate(() => { const H = window.__laHB; if (!H) return []; const x = H.gaps; H.gaps = []; return x; }), 5000);
  if (!Array.isArray(g)) return;
  const F = W.freeze;
  for (const [end, ms] of g) {
    const t0 = end - ms, ph = phaseAt(t0);
    // the audit's own evaluate held the main thread for most of the gap: its reading, not the page's
    const own = W.evals.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, end) - Math.max(a, t0)), 0) > ms * 0.5;
    if (own) { F.audit++; if (ms > F.auditMax) { F.auditMax = ms; F.auditIn = ph; } continue; }
    F.n1++; if (ms > 5000) F.n5++; if (ms > 10000) F.n10++;
    if (ms > F.max) { F.max = ms; F.maxIn = ph; }
  }
}
const LOCALDBG = process.env.LA_DEBUG === '1' && /^http:\/\/127\.0\.0\.1[:/]/.test(PAGE_URL); // local fixture runs only
const errName = (e) => (LOCALDBG && console.error(e), 0) || String((e && e.name) || 'Error').replace(/[^A-Za-z]/g, '').slice(0, 24) || 'Error';
// where a page error was thrown: the top stack frame's function name and line in the page's own code
// (public code positions, never the message, which can carry page text)
const whereIn = (e) => {
  const st = String((e && e.stack) || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of st) {
    const m = /^at (?:async )?([A-Za-z0-9_$.<>]*) ?\(?.*?:(\d+):\d+\)?$/.exec(l) || /^([A-Za-z0-9_$.<>]*)@.*?:(\d+):\d+$/.exec(l);
    if (m) return ` in ${(m[1] || 'anonymous').replace(/[^A-Za-z0-9_$.]/g, '').slice(0, 40) || 'anonymous'}:${m[2]}`;
  }
  return '';
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const buildOf = (html) => { const m = /const BUILD = '([^']*)'/.exec(html); return m ? m[1] : null; };
const bust = (u) => { const x = new URL(u); x.searchParams.set('la', String(Date.now())); return x.href; };
const secs = (t0) => ((Date.now() - t0) / 1000).toFixed(1) + ' s';

// ---------- results: fixed check names only ----------
function recorder(tag) {
  const checks = [];
  return {
    checks,
    ok(name, cond) { checks.push({ name, pass: !!cond }); return !!cond; },
    print() {
      const pass = checks.filter((c) => c.pass).length;
      console.log(`[${tag}] checks: ${pass} pass, ${checks.length - pass} fail`);
      for (const c of checks) if (!c.pass) console.log(`[${tag}]   FAIL ${c.name}`);
      return checks.length - pass;
    },
  };
}

// ---------- 1. wait for the latest deploy to be live ----------
async function waitDeploy(R) {
  // the target is the newest page on the deployed branch, re-read on every try: a push that lands while
  // we wait moves the target (PAGES_BRANCH set in Actions); without it, the checked-out page
  const latest = () => {
    if (process.env.PAGES_BRANCH) {
      try {
        execFileSync('git', ['fetch', '-q', '--depth=1', 'origin', process.env.PAGES_BRANCH], { cwd: ROOT, stdio: 'ignore', timeout: 60000 });
        return execFileSync('git', ['show', 'FETCH_HEAD:site/app/index.html'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
      } catch (e) { /* fall back to the checkout */ }
    }
    // LA_PAGE_FILE: a candidate page served from a local fixture server (tools/serve-fixtures.mjs), before it deploys
    return fs.readFileSync(process.env.LA_PAGE_FILE ? path.resolve(ROOT, process.env.LA_PAGE_FILE) : path.join(ROOT, 'site', 'app', 'index.html'), 'utf8');
  };
  const t0 = Date.now();
  let build = false, bytes = false, tries = 0, want = null, wantSha = null;
  while (true) {
    tries++;
    const local = latest(); want = buildOf(local); wantSha = sha(local);
    try {
      const r = await fetch(bust(PAGE_URL), { cache: 'no-store', headers: { 'cache-control': 'no-cache' } });
      if (r.ok) { const html = await r.text(); build = !!want && buildOf(html) === want; bytes = sha(html) === wantSha; }
    } catch (e) { /* network blip: retry */ }
    if ((build && bytes) || Date.now() - t0 > WAIT_S * 1000) break;
    await sleep(15000);
  }
  console.log(`deploy: ${tries} tries, waited ${secs(t0)}`);
  R.ok('deploy: live BUILD matches the latest site commit', build);
  R.ok('deploy: live page bytes match the latest site commit', bytes);
  return want;
}

// ---------- in-page helpers (run in the browser; they return counts and booleans only) ----------
const INIT = () => {
  window.__laOpen = 0;
  const sink = new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : k === 'closed' ? false : sink),
    set: () => true, apply: () => sink, construct: () => sink,
  });
  window.open = function () { window.__laOpen++; return sink; };
  // explorer links (a new tab) are counted like a window, never followed: the audit never leaves the dashboard
  document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('a[target="_blank"]'); if (a) { e.preventDefault(); window.__laOpen++; } }, true);
  // v0.5.1: a chart's ⧉ opens a full view in the page; it counts like a window, and the walk closes it like any overlay
  new MutationObserver(() => {
    const v = document.querySelector('#fullv'); if (v && !v.dataset.la) { v.dataset.la = '1'; window.__laOpen++; }
    // v0.6.0: a chart's ⧉ opens the pool workspace in the page; it counts as opened once each time it shows
    const w = document.querySelector('#ws'); if (w) { if (!w.hidden && !w.dataset.la) { w.dataset.la = '1'; window.__laOpen++; } else if (w.hidden && w.dataset.la) delete w.dataset.la; }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
};
const SNAP = () => {
  let h = 0; const s = document.body.innerHTML;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  let sc = 0;
  for (const el of document.querySelectorAll('body *')) if (el.scrollTop || el.scrollLeft) sc += el.scrollTop * 7 + el.scrollLeft;
  return [h, s.length, Math.round(scrollX), Math.round(scrollY), sc, window.__laOpen].join('|'); // focus alone is not a change
};
// enumerate the clickable controls of the top layer; mark each with data-la-i for the click
const ENUM = () => {
  const vis = (el) => {
    if (el.closest('[hidden]')) return false;
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) return false;
    return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : true;
  };
  const layers = [...document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], .sheet')].filter((el) => !el.hidden && !el.closest('#lockscreen') && vis(el));
  const layer = layers.length ? layers[layers.length - 1] : document.body;
  const layerId = layer === document.body ? 'page' : (layer.id || layer.className || 'layer');
  const SKIP_ACT = /^(unlock|lock|lock-retry|retry|pass|search|scrub|lens|chain|g-.+|rk-.+|pw-.+|bb)$/; // v0.7.0: guests, the recovery key, the passphrase; v0.8.0: the bottom bar (its own step)
  const sel = 'button, [role="button"], [role="tab"], [role="switch"], [role="menuitem"], [role="checkbox"], [data-act], a[href]';
  const out = [];
  document.querySelectorAll('[data-la-i]').forEach((el) => el.removeAttribute('data-la-i'));
  let i = 0;
  for (const el of layer.querySelectorAll(sel)) {
    if (el.matches('input, select, textarea, form, label, option') || el.closest('#lockscreen, #loaderr, header [hidden]')) continue;
    if (el.closest('svg')) continue; // a chart's invisible tap line: its legend button does the same and is pressed instead
    if (el.id === 'lockbtn' || el.id === 'unlock-btn') continue;
    const act = el.dataset.act || '';
    if (SKIP_ACT.test(act)) continue;
    if (el.matches('a[href]') && !el.matches('[target="_blank"]') && !/^#/.test(el.getAttribute('href') || '')) continue; // never navigate away
    if (el.disabled || el.getAttribute('aria-disabled') === 'true' || !vis(el)) continue;
    const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.title || '') + ' ' + (el.textContent || '')).trim().replace(/\s+/g, ' ').toLowerCase();
    const short = (el.textContent || '').trim();
    let kind;
    if (el.matches('a[target="_blank"]')) kind = 'explorer-link'; // its own kind: links don't use up the open-window presses
    else if (/zoom in|zoom-in/.test(label) || short === '+' || el.dataset.zoom === 'in') kind = 'zoom-in';
    else if (/zoom out|zoom-out/.test(label) || short === '−' || short === '-' || short === '–' || el.dataset.zoom === 'out') kind = 'zoom-out';
    else if (/reset zoom|zoom reset|reset the zoom|^reset$|fit all|^1:1$/.test(label) || el.dataset.zoom === 'reset') kind = 'zoom-reset';
    else if (act === 'openchart' || ((!act || act === 'open') && (/open in (a )?(new )?window|new window|pop ?out|open.*window|in a window/.test(label)))) kind = 'open-window';
    else if (act === 'win') kind = 'window-pill';
    else if (act === 'tab' || el.getAttribute('role') === 'tab') kind = 'best-find-tab';
    else if (act === 'pair') kind = 'pair';
    else if (act === 'pair-row') kind = 'pair-row';
    else if (act === 'detail') kind = /full breakdown/.test(label) ? 'full-breakdown' : el.matches('tr') ? 'table-row' : 'detail';
    else if (act === 'close-detail' || /^close\b|^×$|^✕$/.test(label)) kind = 'close';
    else if (act) kind = act.replace(/[^a-z-]/g, '');
    else if (el.getAttribute('role') === 'switch' || el.getAttribute('role') === 'checkbox') kind = 'switch';
    else kind = 'button';
    const key = ['w', 'id', 'key', 'k', 'to', 'zoom'].map((k) => el.dataset[k] || '').join(',');
    const sig = layerId + '|' + kind + '|' + act + '|' + key + '|' + (key.replace(/,/g, '') ? '' : (el.id || label.slice(0, 40)));
    const noop = el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'true'
      || ['refresh', 'jump', 'zoom-reset', 'open-window', 'explorer-link'].includes(kind);
    el.setAttribute('data-la-i', String(i));
    out.push({ i: i++, kind, sig, noop });
  }
  return { layer: layerId, overlay: layer !== document.body, controls: out };
};
const HSCROLL = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;
// what makes the page scroll sideways: the element sticking out furthest past the right edge (none inside a box that
// clips or scrolls it), as a structural selector of up to three levels: tags, ids and class names only, never text
const HS_WHO = () => {
  const cw = document.documentElement.clientWidth, ok = (x) => /^[a-z][a-z0-9_-]{0,40}$/i.test(x) && !/^0x|[0-9a-f]{8,}/i.test(x);
  const clips = (el) => { for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) { const cs = getComputedStyle(a); if (cs.overflowX !== 'visible' || cs.position === 'fixed') return true; } return false; };
  const name = (el) => el.tagName.toLowerCase() + (el.id && ok(el.id) ? '#' + el.id : '') + [...el.classList].filter(ok).slice(0, 3).map((c) => '.' + c).join('');
  let best = null, over = 0;
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.right - cw <= over + 0.5) continue;
    if (getComputedStyle(el).position === 'fixed' || clips(el)) continue;
    best = el; over = r.right - cw;
  }
  if (!best) return { px: 0, sel: 'none found' };
  const path3 = (el) => { const c = []; for (let e = el; e && e !== document.body && c.length < 3; e = e.parentElement) c.unshift(name(e)); return c.join(' > '); };
  // the deepest element that is itself wider than the screen: often the cause, where "best" is only the box it stretched
  let wide = null;
  for (const el of document.body.querySelectorAll('*')) { const r = el.getBoundingClientRect(); if (r.width > cw + 0.5 && getComputedStyle(el).position !== 'fixed' && !clips(el)) wide = el; }
  return { px: Math.round(over), sel: path3(best) + (wide && wide !== best ? ` · too wide: ${path3(wide)} (${Math.round(wide.getBoundingClientRect().width)}px)` : '') };
};
// wait until the page is at rest: every chart's view the same over 3 drawn frames and no animation running (a slow
// WebKit draws a frame every 100–260 ms, so a pan step or a fade can still be under way long after a fixed sleep).
// The wheel event first is what a user's own scroll does: it ends the page's re-aligning after a jump.
const REST = async (ms = 2500) => {
  window.dispatchEvent(new WheelEvent('wheel'));
  // a frame, or half a second when none comes (WebKit on a busy runner once drew no frame for minutes: the walk waited on)
  const frame = () => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); setTimeout(r, 500); });
  const views = () => [...document.querySelectorAll('[data-pz]')].map((h) => h.dataset.view).join('|');
  const busy = () => document.getAnimations().some((a) => (a.playState === 'running' || a.pending) && !(a.effect && a.effect.getComputedTiming().endTime > 10_000)); // a pulse that never ends doesn't count, nor the countdown to the next scan (hours at the economy pace: every wait ran its full 2.5 s, and the click walk ran out of time, 26 Dec 2026)
  let a = views(), same = 0;
  for (const t0 = performance.now(); performance.now() - t0 < ms && (same < 3 || busy());) { await frame(); const b = views(); if (b === a) same++; else { same = 0; a = b; } }
};
// a chart host's view ("<position>,<width>[,<y>]"): compared in memory, never printed
const VIEW = (id) => { const h = document.querySelector(`[data-pz="${id}"]`); return h ? h.dataset.view : null; };
const STUCK = () => { // the All pools header copy: right under the bar on top (at the top while the bar is away), columns over the real ones
  const box = document.querySelector('#all-box'), sh = box && box.parentElement.querySelector(':scope > .sh'), bar = document.querySelector('#top');
  if (!sh || !sh.classList.contains('on')) return { on: false };
  const real = [...box.querySelectorAll('thead th')], copy = [...sh.querySelectorAll('th')], vw = sh.firstElementChild.getBoundingClientRect();
  const dock = !bar || bar.classList.contains('hid') ? 0 : Math.max(0, bar.getBoundingClientRect().bottom);
  let mis = 0;
  real.forEach((th, i) => { const a = th.getBoundingClientRect(), b = copy[i] && copy[i].getBoundingClientRect(); if (!b) { mis++; return; } if (Math.min(a.right, vw.right) - Math.max(a.left, vw.left) > 4 && Math.abs(a.left - b.left) > 1) mis++; });
  return { on: true, top: Math.abs(vw.top - dock) <= 1, mis };
};

// ---------- 2b. gestures: zoom twice, drag, double-tap, swipe a sheet closed, sticky header, back to top ----------
// Each step is a check, or a skip when the live data doesn't have that part (a pool with no liquidity map, say).
async function gestures(page, R, tag, errTotal) {
  const n = { run: 0, skip: 0 }, e0 = errTotal();
  const run = (name, cond) => { n.run++; R.last = name; R.ok(name, cond); };
  const skip = () => { n.skip++; (n.after ||= new Map()).set(R.last || 'start', (n.after.get(R.last || 'start') || 0) + 1); }; // where skips fall: after which check (fixed text)
  const box = async (sel) => { await page.evaluate((sel) => { window.dispatchEvent(new WheelEvent('wheel')); document.querySelector(sel).scrollIntoView({ block: 'center' }); }, sel); await sleep(150); return page.locator(sel).first().boundingBox(); };
  const drag = async (sel, dx) => { const b = await box(sel), x = b.x + b.width / 2, y = b.y + Math.min(b.height / 2, 70); await page.mouse.move(x, y); await page.mouse.down(); for (let i = 1; i <= 10; i++) { await page.mouse.move(x + (dx * i) / 10, y); await sleep(20); } await sleep(150); await page.mouse.up(); await sleep(500); };
  const press = (sel) => page.evaluate((sel) => { const b = document.querySelector(sel); if (!b || b.disabled) return false; window.dispatchEvent(new WheelEvent('wheel')); b.scrollIntoView({ block: 'center' }); b.click(); return true; }, sel);
  // the depth chart: + twice, a drag, a double-tap back to the start
  const liq = await page.evaluate(() => { const h = document.querySelector('#best [data-pz^="liq"]'); return h ? h.dataset.pz : null; });
  if (liq) {
    const v0 = await page.evaluate(VIEW, liq), w = (v) => Number(String(v).split(',')[1]), c = (v) => Number(String(v).split(',')[0]);
    await press(`[data-act="zoom"][data-chart="${liq}"][data-dir="1"]`); await sleep(250);
    const v1 = await page.evaluate(VIEW, liq);
    await press(`[data-act="zoom"][data-chart="${liq}"][data-dir="1"]`); await sleep(250);
    const v2 = await page.evaluate(VIEW, liq);
    run('gestures: + pressed twice zooms the depth chart twice', w(v1) < w(v0) && w(v2) < w(v1));
    await drag(`[data-pz="${liq}"]`, -120);
    run('gestures: dragging the depth chart sideways moves its view', c(await page.evaluate(VIEW, liq)) !== c(v2));
    const b = await box(`[data-pz="${liq}"]`);
    await page.mouse.click(b.x + b.width / 2, b.y + Math.min(b.height / 2, 70)); await sleep(90); await page.mouse.click(b.x + b.width / 2, b.y + Math.min(b.height / 2, 70)); await sleep(400);
    run('gestures: a double-tap resets the depth chart', (await page.evaluate(VIEW, liq)) === v0);
  } else skip();
  // the daily fee strip: zoomed in, a drag to the right shows older days
  if (await page.evaluate(() => !!document.querySelector('#best [data-pz="daily-best"]'))) {
    await press('[data-act="zoom"][data-chart="daily-best"][data-dir="1"]'); await sleep(250);
    const d0 = await page.evaluate(VIEW, 'daily-best');
    await drag('[data-pz="daily-best"]', 140);
    run('gestures: dragging the daily strip shows older days', Number(String(await page.evaluate(VIEW, 'daily-best')).split(',')[0]) < Number(String(d0).split(',')[0]));
    await press('[data-act="zreset"][data-chart="daily-best"]'); await sleep(200);
  } else skip();
  // the detail sheet: on a phone, a swipe down on its handle closes it
  if (await press('#best [data-act="detail"]')) {
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {});
    await sleep(400);
    if (await page.isVisible('#sheet .grab')) {
      const how = await page.evaluate(async () => {
        const el = document.querySelector('#sheet .grab'), r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        let T;
        try { T = (yy) => new Touch({ identifier: 5, target: el, clientX: x, clientY: yy }); T(y); } catch (e) { return 'mouse'; }
        const fire = (type, yy) => el.dispatchEvent(new TouchEvent(type, { touches: type === 'touchend' ? [] : [T(yy)], changedTouches: [T(yy)], bubbles: true, cancelable: true }));
        fire('touchstart', y);
        for (let i = 1; i <= 10; i++) { await new Promise((r2) => setTimeout(r2, 16)); fire('touchmove', y + i * 32); }
        fire('touchend', y + 320);
        return 'touch';
      });
      if (how === 'mouse') { const g = await page.locator('#sheet .grab').boundingBox(); await page.mouse.move(g.x + g.width / 2, g.y + 8); await page.mouse.down(); for (let i = 1; i <= 10; i++) { await page.mouse.move(g.x + g.width / 2, g.y + 8 + i * 32); await sleep(16); } await page.mouse.up(); }
      await sleep(600);
      run('gestures: a swipe down closes the detail sheet', !(await page.isVisible('#sheet')));
      // v0.4.7: a pull down on the content (a chart at its top) never drags or closes the sheet: it scrolls or rubber-bands
      if (await press('#best [data-act="detail"]')) {
        await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(400);
        await page.evaluate(REST); // the panel has finished sliding in (its own slide is not a drag)
        const moved = await page.evaluate(async () => {
          document.querySelector('#sheet-body').scrollTop = 0;
          const el = document.querySelector('#sheet-body [data-pz]') || document.querySelector('#sheet-body'), r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + Math.min(40, r.height / 2), c = document.querySelector('#sheet .sheet-card');
          let mx = 0;
          const T = (yy) => { try { return new Touch({ identifier: 6, target: el, clientX: x, clientY: yy }); } catch (e) { return { identifier: 6, target: el, clientX: x, clientY: yy }; } };
          const ev = (type, t) => { try { return new TouchEvent(type, { touches: type === 'touchend' ? [] : [t], changedTouches: [t], bubbles: true, cancelable: true }); } catch (e) { const v = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(v, 'touches', { value: type === 'touchend' ? [] : [t] }); Object.defineProperty(v, 'changedTouches', { value: [t] }); return v; } };
          el.dispatchEvent(ev('touchstart', T(y)));
          for (let i = 1; i <= 10; i++) { await new Promise((r2) => setTimeout(r2, 16)); el.dispatchEvent(ev('touchmove', T(y + i * 30))); mx = Math.max(mx, Math.abs(new DOMMatrix(getComputedStyle(c).transform).m42)); }
          el.dispatchEvent(ev('touchend', T(y + 300)));
          await new Promise((r2) => setTimeout(r2, 500));
          return mx;
        });
        run('gestures: a pull down on the panel\'s content (its chart, at the top) never drags or closes it', moved === 0 && (await page.isVisible('#sheet')));
      } else skip();
    } else { skip(); skip(); }
    if (await page.isVisible('#sheet')) { await page.click('#sheet-close').catch(() => {}); await sleep(300); }
  } else skip();
  // the All pools header sticks while its rows scroll by, and leaves at the top
  if ((await page.$$('#all-tbl tbody tr.row')).length >= 12) {
    await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); const r = document.querySelector('#all-tbl tbody tr.row:nth-child(10)'); scrollTo(0, scrollY + r.getBoundingClientRect().top - 120); });
    await sleep(150); await page.evaluate(REST); // the header copy follows the scroll a frame later and slides .22 s
    const s = await page.evaluate(STUCK);
    run('gestures: the All pools header sticks right under the bar on top, columns aligned', s.on && s.top && s.mis === 0);
    await page.evaluate(() => scrollTo(0, 0)); await sleep(150); await page.evaluate(REST);
    run('gestures: …and is gone back at the top', !(await page.evaluate(STUCK)).on);
  } else skip();
  phase('part 2'); await part2(page, run, skip, box, press);
  phase('part 3'); await part3(page, run, skip);
  phase('part 4'); await part4(page, run, skip, press);
  phase('part 5'); await part5(page, run, skip, press);
  phase('part 6'); await part6(page, run, skip);
  phase('overlaps'); await overlaps(page, run, tag);
  phase('part 7'); await part7(page, run, skip);
  // back to top
  await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, innerHeight * 1.6); });
  await sleep(150); await page.evaluate(REST);
  const on = () => page.evaluate(() => { const b = document.querySelector('#totop'); if (!b) return false; const cs = getComputedStyle(b), r = b.getBoundingClientRect(); return cs.visibility === 'visible' && +cs.opacity > 0 && r.width >= 44 && r.height >= 44 && r.bottom <= innerHeight && r.right <= innerWidth; });
  run('gestures: a screen down, the ↑ back-to-top button shows (44 px, on screen)', await on());
  await page.click('#totop').catch(() => {});
  await page.waitForFunction(() => scrollY === 0, null, { timeout: 5000 }).catch(() => {});
  await sleep(150); await page.evaluate(REST);
  run('gestures: ↑ scrolls back to the top and hides', (await page.evaluate(() => scrollY)) === 0 && !(await on()));
  run('gestures: no page or console errors', errTotal() === e0);
  console.log(`[${tag}] gestures: ${n.run} checks run, ${n.skip} skipped (not in this data)`);
  if (n.skip > 5 && n.after) for (const [k, v] of [...n.after].slice(0, 6)) console.log(`[${tag}]   ${v} skipped after '${k}'`);
}
// ---------- 2d. v0.8.0: the phone's bottom tab bar (every item pressed) and hold to explain (three numbers held) ----------
// Prints pass/fail and counts only: which item lit up, never what a section or a card says (a card's value is the owner's data).
const BBA = () => { // the bar as drawn: its items, the lit one, whether it sits at the bottom (booleans and counts)
  const bar = document.querySelector('#bbar');
  if (!bar) return { el: false, vis: false, n: 0 };
  const cs = getComputedStyle(bar), r = bar.getBoundingClientRect();
  const items = [...bar.querySelectorAll('.bb')].filter((b) => b.getClientRects().length && getComputedStyle(b).display !== 'none');
  return { el: true, vis: cs.display !== 'none' && r.height > 0, n: items.length, small: items.filter((b) => { const q = b.getBoundingClientRect(); return q.width < 44 || q.height < 44; }).length,
    bottom: Math.abs(r.bottom - innerHeight) <= 1, lit: (items.find((b) => b.getAttribute('aria-current') === 'true') || { dataset: {} }).dataset.to || null, hs: document.documentElement.scrollWidth - document.documentElement.clientWidth };
};
// until the page stops scrolling (a jump and its settling), without a wheel event (that would end the jump's settling)
const STILL = async () => { const fr = () => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); setTimeout(r, 200); }); let y = scrollY, same = 0; for (const t0 = performance.now(); performance.now() - t0 < 4000 && same < 4;) { await fr(); if (Math.abs(scrollY - y) < 0.5) same++; else { same = 0; y = scrollY; } } await new Promise((r) => setTimeout(r, 150)); };
const BBA_TOP = (sel) => { const e = document.querySelector(sel); if (!e) return false; const r = e.getBoundingClientRect(), top = document.querySelector('#top'), tb = top.classList.contains('hid') ? 0 : Math.max(0, top.getBoundingClientRect().bottom); return r.top >= tb - 1 && r.top <= tb + 160; };
// a finger held on an element (pointer events with pointerType 'touch', then the click a release sends): did its card open,
// and did the element's own tap stay away (the panel, a note)? Booleans only.
const HOLDA = async ({ sel, ms }) => {
  const el = document.querySelector(sel);
  if (!el || !el.getClientRects().length) return { found: false };
  window.dispatchEvent(new WheelEvent('wheel')); el.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 200));
  const r = el.getBoundingClientRect(), x = r.left + Math.min(16, r.width / 2), y = r.top + r.height / 2, tg = document.elementFromPoint(x, y);
  if (!tg) return { found: false };
  const ev = (type) => tg.dispatchEvent(new PointerEvent(type, { pointerId: 61, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true, buttons: type === 'pointerup' ? 0 : 1 }));
  ev('pointerdown'); await new Promise((q) => setTimeout(q, ms)); ev('pointerup'); tg.click(); await new Promise((q) => setTimeout(q, 150));
  const hx = document.querySelector('#hx'), t = document.querySelector('#hx-t'), m = document.querySelector('#hx-m');
  return { found: true, card: !!hx && !hx.hidden, said: !!t && t.textContent.trim().length > 0 && !!m && m.textContent.trim().length > 10, sheet: !document.querySelector('#sheet').hidden, pop: !document.querySelector('#pop').hidden };
};
async function bottomBar(page, R, tag, errTotal) {
  const e0 = errTotal();
  let a = await page.evaluate(BBA);
  if (!a.vis) { R.ok('bar: no bottom bar on a laptop or a tablet', tag.includes('1440')); return; }
  R.ok('bar: the bottom bar shows at the bottom, every item 44×44 or more, nothing sideways', a.bottom && a.n >= 4 && a.small === 0 && a.hs <= 0);
  let pressed = 0, landed = 0;
  for (const [k, sel] of [['best', '#best'], ['pools', '#all'], ['tests', '#bt'], ['best', '#best']]) {
    const b = page.locator(`#bbar [data-to="${k}"]`);
    if (!(await b.isVisible().catch(() => false))) continue;
    await b.click({ timeout: 6000 }).catch(() => {}); pressed++;
    await sleep(300); await page.evaluate(STILL);
    a = await page.evaluate(BBA);
    if (a.lit === k && (await page.evaluate(BBA_TOP, sel))) landed++;
  }
  console.log(`[${tag}] bar: ${pressed} section items pressed, ${landed} landed on their section's top and lit up`);
  R.ok('bar: Best, Pools and Tests each land on their section, lit up', pressed >= 3 && landed === pressed);
  if (await page.locator('#bb-saved').isVisible().catch(() => false)) { // an owner or a member: the favourites filter on, then off again
    await page.click('#bb-saved'); await sleep(300); await page.evaluate(STILL);
    const on = await page.evaluate(() => document.querySelector('#f-lens').value === 'fav' && document.querySelector('#bb-saved').getAttribute('aria-pressed') === 'true');
    await page.click('#bb-saved'); await sleep(300); await page.evaluate(STILL);
    const off = await page.evaluate(() => document.querySelector('#f-lens').value === 'all' && document.querySelector('#bb-saved').getAttribute('aria-pressed') === 'false');
    R.ok('bar: Saved turns the favourites filter on and, pressed again, off', on && off);
  } else console.log(`[${tag}] bar: no Saved (a guest)`);
  await page.click('#bb-more').catch(() => {}); await sleep(400);
  const more = await page.evaluate(() => { const s = document.querySelector('#bmore'), c = s && s.querySelector('.bm-card'), bar = document.querySelector('#bbar').getBoundingClientRect(); return { open: !!s && !s.hidden, above: !!c && c.getBoundingClientRect().bottom <= bar.top + 1, items: s ? [...s.querySelectorAll('.bm-it')].filter((b) => !b.hidden && b.getClientRects().length).length : 0 }; });
  await page.keyboard.press('Escape'); await sleep(300);
  const shut = await page.evaluate(() => document.querySelector('#bmore').hidden);
  console.log(`[${tag}] bar: More holds ${more.items} items`);
  R.ok('bar: More opens a sheet above the bar, and Esc closes it', more.open && more.above && more.items >= 2 && shut);
  await page.click('#bb-more').catch(() => {}); await sleep(300);
  await page.click('#bm-xn').catch(() => {}); await sleep(300); await page.evaluate(STILL);
  R.ok('bar: More → How to read this shows the note', await page.evaluate(() => { const x = document.querySelector('#xn'); return !!x && !x.hidden && document.querySelector('#bmore').hidden && x.getBoundingClientRect().top < innerHeight * 0.5; }));
  // the pool workspace: the bar becomes its five tabs; each pressed
  const ws = await page.evaluate(() => { const b = document.querySelector('#best [data-act="ws-hist"]'); if (!b) return false; window.dispatchEvent(new WheelEvent('wheel')); b.click(); return true; });
  if (ws) {
    await page.waitForFunction(() => document.querySelectorAll('#ws:not([hidden]) #ws-tabs [role="tab"]').length === 5, null, { timeout: 15000 }).catch(() => {});
    await sleep(500);
    const w = await page.evaluate(() => { const t = document.querySelector('#ws-tabs'), r = t.getBoundingClientRect(); return { n: t.querySelectorAll('[role="tab"]').length, fixed: getComputedStyle(t).position === 'fixed', bottom: Math.abs(r.bottom - innerHeight) <= 1, lists: [...document.querySelectorAll('#ws [role="tablist"]')].filter((x) => x.getClientRects().length).length }; });
    let tabs = 0;
    for (const v of ['overview', 'liquidity', 'pair', 'compare', 'history']) {
      await page.click(`#ws-tabs [data-v="${v}"]`, { timeout: 6000 }).catch(() => {}); await sleep(450);
      if (await page.evaluate((v) => { const b = document.querySelector(`#ws-tabs [data-v="${v}"]`); return !!b && b.getAttribute('aria-selected') === 'true'; }, v)) tabs++;
    }
    console.log(`[${tag}] bar: in the workspace ${w.n} tabs at the bottom, ${tabs} of 5 pressed and selected`);
    R.ok('bar: in the pool workspace the bar is its five tabs at the bottom (one tablist), each one switches the view', w.n === 5 && w.fixed && w.bottom && w.lists === 1 && tabs === 5);
    await page.keyboard.press('Escape'); await sleep(500);
    R.ok('bar: the workspace closed, the main bar is back', await page.evaluate(() => document.querySelector('#ws').hidden && getComputedStyle(document.querySelector('#bbar')).display !== 'none' && !document.querySelector('#bbar').hasAttribute('inert')));
  } else R.ok('bar: a History button opens the workspace', false);
  // hold to explain: three numbers held 470 ms (the net APR, the gas reading, a pool row's TVL); each opens its card, no tap action
  let held = 0, cards = 0, quiet = 0;
  for (const sel of ['#best .bignum', '#gas', '#all-tbl tbody tr:first-child td:nth-child(7)']) {
    await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, 0); }); await sleep(200);
    const h = await page.evaluate(HOLDA, { sel, ms: 470 });
    if (!h.found) continue;
    held++; if (h.card && h.said) cards++; if (!h.sheet && !h.pop) quiet++;
    await page.keyboard.press('Escape'); await sleep(250);
    if (h.sheet) { await page.keyboard.press('Escape'); await sleep(250); }
  }
  console.log(`[${tag}] hold: ${held} numbers held, ${cards} cards opened, ${quiet} without the element's own tap`);
  R.ok('hold: three numbers held 450 ms each open their card (title and meaning), and the element\'s own tap stays away', held === 3 && cards === 3 && quiet === 3);
  R.ok('hold: Esc closed every card', await page.evaluate(() => document.querySelector('#hx').hidden));
  R.ok('bar and hold: no page or console errors', errTotal() === e0);
}
// /v080-audit
// ---------- v0.8.5 · numbers, lines and cover on real data: every pool's History (kinds and counts only) ----------
// The owner's iPhone met "$$1.8360000000000002e+24B" and "$3e+26B" in one pool's History (3 Dec 2026); a sample would have missed it.
// Discovery, the table and the why card, then EVERY pool in the scan: its History at All and at the default range (every tier on,
// as it opens), the numbers check over the whole workspace (day card, tables, axes, off-the-scale labels, the archive card) and
// the day marker against titles, buttons and the other charts. Once, the charts scrolled under anything sticky. Never a pool's
// id, name or a number: the ids stay in the page (window.__laIds), the report is "pools walked N, bad numbers K, kinds …".
const NUM_WALK_MS = 12 * 60e3; // per profile: a scan of a few hundred pools takes a minute or two
const LA_GO = async ({ i, R }) => {
  const H = window.__lpsHooks, id = window.__laIds && window.__laIds[i];
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  if (!H || !H.wsGo || !id) return 'none';
  if (R == null) { H.wsGo(id, 'history'); await frames(); await new Promise((r) => setTimeout(r, 40)); }
  else { const b = document.querySelector(`#ws [data-act="ws-range"][data-v="${R}"]`); if (!b) return 'norange'; if (b.getAttribute('aria-pressed') !== 'true') { b.click(); await frames(); await new Promise((r) => setTimeout(r, 40)); } }
  return document.querySelector('#ws .hs-stack svg[data-k]') ? 'ok' : document.querySelector('#ws .hs-empty') ? 'empty' : 'other';
};
// v0.8.6 · A + C: the days valued at the market's price drawn hollow per chart, and the badge's three parts (counts only)
const LA_MV = () => {
  const by = Object.fromEntries([...document.querySelectorAll('#ws .hs-stack svg[data-k]')].map((s) => [s.dataset.k, +(s.dataset.mv || 0)]));
  const q = document.querySelector('#ws .hs-q'), parts = q && q.dataset.q ? q.dataset.q.split(',').map(Number) : null;
  return { f: by.f || 0, v: by.v || 0, tv: by.tv || 0, a: by.a || 0, badge: parts ? (parts.length === 3 && parts.reduce((a, b) => a + b, 0) === 100 ? 'ok' : 'off') : 'none' };
};
async function numbersWalk(page, R, tag, errTotal) {
  const e0 = errTotal(), kinds = {}, add = (r) => { for (const [k, v] of Object.entries(r.kinds)) if (v) kinds[k] = (kinds[k] || 0) + v; return r.bad; };
  let bad = 0, texts = 0;
  // 1 · the main page (Discovery, the best find, the table) and the why card
  await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, 0); }); await sleep(250);
  const more = await page.evaluate(() => { const b = document.querySelector('#all-more [data-act="more"]'); if (!b) return false; b.click(); return true; }); if (more) await sleep(500);
  let r = await page.evaluate(BAD_NUMBERS, { root: 'body', safe: true }); bad += add(r); texts += r.n;
  if (await page.evaluate(() => { const b = document.querySelector('#best [data-act="gemwhy"]'); if (!b) return false; b.click(); return true; })) {
    await sleep(400); r = await page.evaluate(BAD_NUMBERS, { root: '#gemwhy', safe: true }); bad += add(r); texts += r.n;
    await page.keyboard.press('Escape'); await sleep(250);
  }
  const mainBad = bad;
  // 2 · every pool's History, at All and at the default range
  const n = await page.evaluate(() => { const H = window.__lpsHooks; window.__laIds = H && H.ids ? H.ids() : []; return window.__laIds.length; });
  const def = await page.evaluate(() => { const v = Number(localStorage.getItem('lps.wsr')); return [30, 90, 365, 0].includes(v) && localStorage.getItem('lps.wsr') !== null ? String(v) : '90'; }).catch(() => '90');
  const t0 = Date.now(), st = { ok: 0, empty: 0, other: 0 };
  let walked = 0, views = 0, lines = 0, lineBad = 0, cover = null;
  const mv = { pools: 0, f: 0, v: 0, tv: 0, a: 0, badges: 0, badgeOff: 0 }; // v0.8.6
  for (let i = 0; i < n && Date.now() - t0 < NUM_WALK_MS; i++) {
    phase(`numbers walk · pool ${i + 1} of ${n}`);
    const g = await page.evaluate(LA_GO, { i, R: null });
    if (g === 'none') break;
    for (const Rg of ['0', def]) {
      const s = await page.evaluate(LA_GO, { i, R: Rg });
      if (Rg === '0') st[s in st ? s : 'other']++;
      r = await page.evaluate(BAD_NUMBERS, { root: '#ws', safe: true }); bad += add(r); texts += r.n; views++;
      if (s === 'ok') { const m = await page.evaluate(MARK_LINES); lines += m.n; lineBad += m.bad.length; }
      if (s === 'ok' && Rg === '0') { // v0.8.6: at All, the days drawn hollow (valued at the market) and the badge's sum
        const q = await page.evaluate(LA_MV);
        if (q.f + q.v + q.tv > 0) mv.pools++;
        mv.f += q.f; mv.v += q.v; mv.tv += q.tv; mv.a += q.a;
        if (q.badge !== 'none') { mv.badges++; if (q.badge === 'off') mv.badgeOff++; }
      }
    }
    if (!cover && st.ok) { // once: each chart scrolled to the top of the workspace, nothing sticky over it
      cover = { seen: 0, bad: 0 };
      for (const k of ['f', 'v', 'tv', 'a']) {
        const at = await page.evaluate((k) => { const b = document.querySelector('#ws-body'), c = document.querySelector(`#ws .hs-ch[data-k="${k}"] .hs-svg`); if (!b || !c) return false; b.scrollTop += c.getBoundingClientRect().top - b.getBoundingClientRect().top - 2; return true; }, k);
        if (!at) continue;
        await sleep(150); const c = await page.evaluate(STICKY_COVER, { root: '#ws' }); cover.seen++; cover.bad += c.bad.length;
      }
    }
    walked++;
  }
  await page.evaluate((d) => { const b = document.querySelector(`#ws [data-act="ws-range"][data-v="${d}"]`); if (b) b.click(); }, def).catch(() => {});
  for (let k = 0; k < 2 && (await page.isVisible('#ws')); k++) { await page.keyboard.press('Escape'); await sleep(300); }
  const kt = Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ');
  console.log(`[${tag}] numbers: pools walked ${walked} of ${n} (${st.ok} with History drawn, ${st.empty + st.other} with no History chart: no history recorded yet) in ${secs(t0)}, ${views} History views, ${texts} texts, bad numbers ${bad} (main page and why card ${mainBad})${kt ? ', kinds ' + kt : ''}`);
  console.log(`[${tag}] market-valued: ${mv.pools} pools with days valued at the market at All; days drawn hollow: fees ${mv.f}, volume ${mv.v}, TVL ${mv.tv}, fee APR ${mv.a}; the badge adds up to 100% in ${mv.badges - mv.badgeOff} of ${mv.badges} pools`);
  console.log(`[${tag}] lines: ${lines} day markers seen, ${lineBad} over a title, a button, the axis or another chart; cover: ${cover ? `${cover.seen} charts scrolled to the top, ${cover.bad} under something sticky` : 'not run'}`);
  R.ok('numbers: History of every pool in the scan walked, at All and the default range', n > 0 && walked === n);
  R.ok('numbers: no exponent, NaN, Infinity, undefined, null, doubled currency sign, float noise or $1T+ axis tick on the main page, the why card or any pool\'s History', bad === 0);
  R.ok('lines: History\'s day marker stays inside each chart: never over a title, a button, the axis or another chart', lines > 0 && lineBad === 0);
  R.ok('cover: nothing sticky sits over a History chart as it scrolls', !!cover && cover.seen >= 4 && cover.bad === 0);
  R.ok('numbers: no page or console errors in the walk', errTotal() === e0);
  R.ok('market-valued: History\'s badge (✓ exact · ≈ market · — unreadable) adds up to 100% in every pool that has one', mv.badgeOff === 0);
}
// ---------- 2c. Run 2 part 2: the top strip, favourites, why, new, search, similar pools, highlights, links, the lock note ----------
// Prints booleans and counts only. Page text stays in the browser, except the best find's first letters, which the
// search check types back in: held in memory for that, never printed or saved.
async function part2(page, run, skip, box, press) {
  const vis = (sel) => page.isVisible(sel).catch(() => false);
  const esc = async () => { await page.keyboard.press('Escape'); await sleep(200); };
  // the top strip
  if (await vis('#mstrip')) {
    const st = await page.evaluate(() => { const g = document.querySelector('#gas'), t = g.innerText.replace(/\s+/g, ' ').trim(); return { gas: /^(—|\d+(\.\d+)?) gwei/.test(t) && !/^0(\.0+)? gwei/.test(t), tall: g.getBoundingClientRect().height >= 43.5, px: document.querySelectorAll('#mpx .px').length, zero: [...document.querySelectorAll('#mpx .px .v')].some((v) => /^\$0(\.00)?$/.test(v.textContent)), mt: /next( pass)? (in \S+ min|in <1 min|due now|overdue|—) · updated \d\d:\d\d/.test(document.querySelector('#mt').innerText.replace(/\s+/g, ' ')) }; });
    run('part 2: the top strip shows gas in gwei (a dash, never 0), three prices and the next pass', st.gas && st.tall && st.px === 3 && !st.zero && st.mt);
    await press('#gas'); await sleep(250);
    run('part 2: a tap on the gas gauge opens its range', await vis('#pop'));
    await esc();
    run('part 2: Escape puts that note away', !(await vis('#pop')));
  } else skip();
  // a first visit in this browser marks no pool as new
  run('part 2: a first visit marks no pool as new', (await page.$$('#all .newdot')).length === 0);
  // why: the icons explain themselves; the legend unfolds
  if (await page.$('#all tbody .whyb')) {
    await press('#all tbody .whyb'); await sleep(250);
    const ok1 = await vis('#pop') && !(await vis('#sheet'));
    await esc();
    run('part 2: a Why cell opens a plain-words note and not the pool', ok1 && !(await vis('#pop')));
  } else skip();
  const v0 = await vis('#why-legend'); // the click-through may have left it open (the page remembers it)
  await press('#why-tog'); await sleep(200);
  const v1 = await vis('#why-legend'), lg = await page.evaluate(() => document.querySelectorAll('#why-legend > div').length);
  await press('#why-tog'); await sleep(150);
  run('part 2: the "Why" legend unfolds every icon and folds again', v1 !== v0 && lg >= 10 && (await vis('#why-legend')) === v0);
  // favourites: star the best find, it fills the section and survives a reload; then un-star it
  if (await page.$('#best .ttl .star')) {
    const n0 = (await page.$$('#fav .mc')).length, was = (await page.getAttribute('#best .ttl .star', 'aria-pressed')) === 'true';
    await press('#best .ttl .star'); await sleep(250);
    const n1 = (await page.$$('#fav .mc')).length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app:not([hidden])', { timeout: 60000 }); await page.waitForFunction(() => { const b = document.querySelector('#best'); return b && b.children.length > 0; }, null, { timeout: 30000 }); await sleep(800);
    const st2 = await page.$('#best .ttl .star'), n2 = (await page.$$('#fav .mc')).length, on = st2 ? (await st2.getAttribute('aria-pressed')) === 'true' : null;
    if (!st2) console.log('part 2: after the reload the best find shows no star');
    await press('#best .ttl .star'); await sleep(250);
    run('part 2: a star fills (or empties) Favourites and stays after a reload', n1 === n0 + (was ? -1 : 1) && n2 === n1 && on === !was);
    run('part 2: a second press puts Favourites back as it was', (await page.$$('#fav .mc')).length === n0);
    run('part 2: the "this device only" note is there', /this device only/.test(await page.innerText('#fav .devnote')));
  } else skip();
  // search: the first letters of the best find suggest it; arrows and Enter pick; the table filters
  if (await page.$('#best h2') && await page.$('#f-q')) {
    const q = await page.evaluate(() => { const t = document.querySelector('#best h2').textContent.trim(); return t.slice(0, Math.min(3, t.indexOf('/') > 0 ? t.indexOf('/') : 3)); });
    await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); document.querySelector('#f-q').scrollIntoView({ block: 'start' }); });
    await page.click('#f-q'); await page.keyboard.type(q, { delay: 40 }); await sleep(300);
    const opts = (await page.$$('#q-list .qopt')).length;
    await page.keyboard.press('ArrowDown'); await sleep(80);
    const act = await page.getAttribute('#f-q', 'aria-activedescendant');
    await page.keyboard.press('Enter'); await sleep(400);
    const rows = (await page.$$('#all tbody tr.row')).length;
    run('part 2: search suggests as you type, arrows move, Enter picks and filters', opts >= 1 && act === 'qo-0' && rows >= 1 && !(await vis('#q-list')));
    await page.fill('#f-q', ''); await page.$eval('#f-q', (e) => e.blur()); await sleep(300);
  } else skip();
  // similar pools in a pool's detail
  if (await press('#best [data-act="detail"]')) {
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(600);
    if (await vis('#sim')) {
      const first = await page.evaluate(() => { const c = document.querySelector('#sim .mc'); return !!c && c.classList.contains('self') && c.dataset.id === document.querySelector('#best [data-act="detail"]').dataset.id; });
      const k = () => page.evaluate(() => (document.querySelector('#sim .mc-v .k') || {}).textContent || '');
      const k0 = await k(), seen = new Set([k0]);
      for (let i = 0; i < 4; i++) { await page.evaluate(() => document.querySelector('#sim .mc-cover').click()); await sleep(150); seen.add(await k()); }
      run('part 2: similar pools: this pool first; a tap cycles 4 figures on every card and comes back', first && seen.size === 4 && (await k()) === k0);
      if (await page.$('#sim [data-act="sim-all"]')) {
        await page.evaluate(() => document.querySelector('#sim [data-act="sim-all"]').click()); await sleep(250);
        const n = (await page.$$('#sim-list .sim-row')).length;
        await page.evaluate(() => document.querySelector('#sim [data-act="sim-all"]').click()); await sleep(200);
        run('part 2: "see all" lists every similar pool and folds again', n > 9 && !(await vis('#sim-list')));
      } else skip();
      if ((await page.$$('#sim .mc-name')).length >= 1) {
        const id0 = await page.evaluate(() => (document.querySelector('#sheet-star [data-id]') || {}).dataset.id || ''); // the pool open now (same-pair cards share its name)
        const want = await page.evaluate(() => document.querySelector('#sim button.mc-name').dataset.id);
        await page.evaluate(() => document.querySelector('#sim button.mc-name').click()); await sleep(500);
        run('part 2: a card\'s name opens that pool, shape first', await page.evaluate(({ id0, want }) => { const id = (document.querySelector('#sheet-star [data-id]') || {}).dataset.id; return id === want && id !== id0 && (document.querySelector('#sheet-main') || document.querySelector('#sheet-body')).firstElementChild.dataset.chartbox === 'liq-detail'; }, { id0, want }));
      } else skip();
      run('part 2: the window pills look small (≤ 26 px) with 44 px taps', await page.evaluate(() => [...document.querySelectorAll('#sheet-win button')].every((b) => b.getBoundingClientRect().height >= 43.5 && b.firstElementChild.getBoundingClientRect().height <= 26)));
    } else skip();
    const lk = await page.evaluate(() => { const a = [...document.querySelectorAll('#sheet a[href]')]; return { n: a.length, good: a.every((x) => x.target === '_blank' && /noopener/.test(x.rel) && /noreferrer/.test(x.rel) && /^https:\/\/(etherscan\.io|basescan\.org|app\.uniswap\.org|coinmarketcap\.com|www\.coingecko\.com)\//.test(x.href)) }; });
    run('part 2: the pool\'s id and addresses link to the explorer (its tokens to their coin pages) in a new tab', lk.n >= 1 && lk.good);
    await page.click('#sheet-close').catch(() => {}); await sleep(300);
  } else skip();
  // backtest highlights
  if (await page.$('#bt-lab button[data-act="hl"]')) {
    const pressed = () => page.evaluate(() => document.querySelectorAll('#bt-lab [aria-pressed="true"]').length);
    await press('#bt-lab button[data-act="hl"]'); await sleep(250);
    const a = await pressed();
    await press('#bt-lab button[data-act="hl"][aria-pressed="true"]'); await sleep(250);
    run('part 2: a strategy row highlights its line, a second tap lets go', a === 1 && (await pressed()) === 0);
    if (await page.$('#bt-lab button.cell')) {
      await press('#bt-lab button.cell'); await sleep(250);
      const c = await page.evaluate(() => document.querySelectorAll('#bt-lab button.cell[aria-pressed="true"]').length === 1 && !!document.querySelector('#bt-lab .heat-detail'));
      await press('#bt-lab button.cell[aria-pressed="true"]'); await sleep(250);
      run('part 2: a grid tile highlights and explains itself, then lets go', c && (await pressed()) === 0);
    } else skip();
  } else skip();
  run('part 2: "Sign out on this device" carries its one-line explanation', (await page.textContent('#lockbtn').catch(() => '')) === 'Sign out on this device' && /Forgets the saved key here\. You’ll need your passphrase next time\./.test(await page.innerText('#lock-note').catch(() => '')));
}
// ---------- 2d. Run 2 part 3: fingers on the charts, the bar on top, info notes, the panel's folding top ----------
// Synthetic fingers (tools/gestures.mjs: pointer events with pointerType 'touch') on the real page. Views are compared in
// memory and never printed; every step is a check, or a skip when the live data lacks that part.
async function part3(page, run, skip) {
  const view = (id) => page.evaluate(VIEW, id);
  const num = (v, i) => Number(String(v).split(',')[i]);
  const fingers = (pts, o = {}) => page.evaluate(FINGERS, { pts, ...o });
  const box = (id, root = '') => page.evaluate(HOST_BOX, { id, root });
  const press = (sel) => page.evaluate((sel) => { const b = document.querySelector(sel); if (!b || b.disabled) return false; window.dispatchEvent(new WheelEvent('wheel')); b.scrollIntoView({ block: 'center' }); b.click(); return true; }, sel);
  // a chart's view once at rest: the same over 3 drawn frames and 200 ms (a slow WebKit draws a frame every 100–260 ms)
  const settle = (id) => page.evaluate(async (id) => {
    const rd = () => { const h = document.querySelector(`[data-pz="${id}"]`); return h ? h.dataset.view : null; };
    const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    let a = (await frame(), rd()), same = 0, since = performance.now();
    for (const t0 = performance.now(); performance.now() - t0 < 4000;) {
      await frame(); await new Promise((r) => setTimeout(r, 25));
      const b = rd();
      if (b !== a) { a = b; same = 0; since = performance.now(); } else if (++same >= 3 && performance.now() - since >= 200) break;
    }
    return a;
  }, id);
  const rest = () => page.evaluate(REST);
  const tas = await page.$$eval('.pz', (hs) => hs.map((h) => [h.classList.contains('pz-xy'), getComputedStyle(h).touchAction]));
  if (tas.length) run('part 3: every chart surface takes sideways drags and pinches, vertical swipes stay the page\'s', tas.every(([xy, ta]) => ta === (xy ? 'none' : 'pan-y')));
  else skip();
  const liq = await page.evaluate(() => { const h = document.querySelector('#best [data-pz^="liq"]'); return h ? h.dataset.pz : null; });
  if (liq) {
    await press(`[data-act="zreset"][data-chart="${liq}"]`); await sleep(250);
    const v0 = await view(liq);
    let b = await box(liq);
    await fingers([{ id: 31, x0: b.x + b.w / 2, y0: b.y + b.h / 2, x1: b.x + b.w / 2 - 110, y1: b.y + b.h / 2 }], { steps: 12, ms: 30 });
    run('part 3: a finger drags the depth chart sideways', num(await settle(liq), 0) !== num(v0, 0));
    await press(`[data-act="zreset"][data-chart="${liq}"]`); await sleep(250);
    b = await box(liq);
    await fingers(pinchPts(b, 2)); await sleep(200);
    const v1 = await settle(liq);
    run('part 3: spreading two fingers zooms the depth chart in (the view about halves)', Math.abs(num(v1, 1) / num(v0, 1) - 0.5) < 0.03);
    b = await box(liq);
    await fingers(pinchPts(b, 1, { mx: 80 })); await sleep(200);
    const v2 = await settle(liq);
    run('part 3: two fingers moved together pan it, at the same zoom', num(v2, 0) !== num(v1, 0) && Math.abs(num(v2, 1) - num(v1, 1)) < 1e-3);
    // pinching closed (a wide field can take a few pinches) stops at the whole field: no hatch, − disabled
    let v3 = v2, rest = null;
    for (let k = 0; k < 5; k++) {
      b = await box(liq);
      await fingers(pinchPts(b, 0.15, { d0: 170 })); await sleep(250);
      v3 = await settle(liq);
      rest = await page.evaluate((id) => ({ hatch: document.querySelectorAll(`[data-pz="${id}"] .pz-end`).length, out: !!(document.querySelector(`[data-act="zoom"][data-chart="${id}"][data-dir="-1"]`) || {}).disabled }), liq);
      if (rest.out) break;
    }
    run('part 3: pinched closed, it stops at the whole field: no hatch, − disabled', rest.hatch === 0 && rest.out && num(v3, 1) >= num(v0, 1));
    b = await box(liq);
    for (let k = 0; k < 2; k++) { await fingers([{ id: 51 + k, x0: b.x + b.w / 2, y0: b.y + 70, x1: b.x + b.w / 2, y1: b.y + 70 }], { steps: 1, ms: 10 }); await sleep(90); }
    run('part 3: a double tap with a finger resets it', (await settle(liq)) === v0);
    const g = await page.evaluate((id) => document.querySelector(`[data-pz="${id}"]`).dispatchEvent(new Event('gesturestart', { bubbles: true, cancelable: true })), liq);
    run('part 3: Safari\'s own pinch (gesturestart) never zooms the page from a chart', g === false);
  } else { skip(); skip(); skip(); skip(); skip(); skip(); }
  if (await page.evaluate(() => !!document.querySelector('#best [data-pz="daily-best"]'))) {
    await press('[data-act="zreset"][data-chart="daily-best"]'); await sleep(200);
    const d0 = await view('daily-best'), b = await box('daily-best');
    await fingers(pinchPts(b, 2, { fx: 0.7 })); await sleep(200);
    const d1 = await settle('daily-best');
    run('part 3: a pinch on the daily strip shows fewer days', num(d1, 1) < num(d0, 1) * 0.75 || num(d0, 1) <= 2.01);
    await press('[data-act="zreset"][data-chart="daily-best"]'); await sleep(200);
  } else skip();
  // the bar on top: slim; away going down, back going up
  const bar = () => page.evaluate(() => { const b = document.querySelector('#top'), r = b.getBoundingClientRect(); return { h: r.height, hid: b.classList.contains('hid'), bottom: r.bottom, top: r.top, strip: document.querySelector('#mstrip').getBoundingClientRect().bottom }; });
  // each read waits for the scroll's frame and the bar's slide to end (fixed sleeps were too short for WebKit on CI)
  await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, 0); }); await sleep(300); await rest();
  const h0 = await bar();
  await page.evaluate(() => scrollTo(0, 1100)); await sleep(150); await rest();
  const h1 = await bar();
  await page.evaluate(() => scrollBy(0, -140)); await sleep(150); await rest();
  const h2 = await bar();
  run('part 3: the bar on top is one slim row (≤ 52 px)', h0.h >= 44 && h0.h <= 52 && !h0.hid);
  run('part 3: scrolling down slides it away and the market strip scrolls off; scrolling up brings the bar back', h1.hid && h1.bottom <= 0 && h1.strip < 0 && !h2.hid && Math.abs(h2.top) <= 1);
  await page.evaluate(() => scrollTo(0, 0)); await sleep(300);
  // an explainable word: a short note inside the screen, closed by Esc
  if (await press('#best [data-act="term"]')) {
    await sleep(200); await rest();
    const pop = await page.evaluate(() => { const e = document.querySelector('#pop'), r = e.getBoundingClientRect(), bb = document.querySelector('#top').classList.contains('hid') ? 0 : document.querySelector('#top').getBoundingClientRect().bottom; return { on: !e.hidden, gl: ((e.querySelector('.gl') || {}).textContent || '').length, inside: r.left >= 0 && r.right <= document.documentElement.clientWidth && r.top >= bb - 1 && r.bottom <= innerHeight + 1 }; });
    await page.keyboard.press('Escape'); await sleep(200);
    run('part 3: a tap on an explainable word opens a short note inside the screen, below the bar; Esc closes it', pop.on && pop.gl >= 25 && pop.inside && !(await page.isVisible('#pop')));
  } else skip();
  // v0.4.7: the detail panel's pinned top is one slim row (≤ 60 px) that keeps its height while the content scrolls
  if (await press('#best [data-act="detail"]')) {
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(500);
    const long = await page.evaluate(() => { const b = document.querySelector('#sheet-body'); return b.scrollHeight - b.clientHeight > 400; });
    if (long) {
      const hs = new Set(), jumps = [];
      for (const y of [0, 80, 220, 420, 220, 0]) { await page.evaluate((y) => { document.querySelector('#sheet-body').scrollTop = y; }, y); await sleep(130); await rest(); const r = await page.evaluate(() => { const c = document.querySelector('#sheet .sheet-card'), h = document.querySelector('#sheet .sheet-head').getBoundingClientRect(); return [Math.round(h.bottom - c.getBoundingClientRect().top), document.querySelector('#sheet-body').scrollTop]; }); hs.add(r[0]); jumps.push(Math.abs(r[1] - y) > 1); }
      run('part 3: the panel\'s pinned top is one slim row (≤ 60 px) that keeps its height while the content scrolls, which never jumps', hs.size === 1 && [...hs][0] <= 60 && !jumps.some(Boolean));
    } else skip();
    const lb = await box('liq-detail', '#sheet');
    if (lb) {
      const a = await view('liq-detail');
      await page.evaluate(FINGERS, { pts: pinchPts(lb, 2) }); await sleep(250);
      run('part 3: in the panel a pinch zooms its chart and the panel stays open', num(await settle('liq-detail'), 1) < num(a, 1) * 0.6 && (await page.isVisible('#sheet')));
    } else skip();
    await page.click('#sheet-close').catch(() => {}); await sleep(300);
  } else { skip(); skip(); }
}
// ---------- 2d2. Run 2 part 3: the stablecoin-pairs switch, the whole-field depth chart, the fee history ----------
// Booleans and counts only: how many rows a list has, never which pools.
async function part4(page, run, skip, press) {
  const read = () => page.evaluate(() => {
    const c = document.querySelector('#all-count').textContent, m = /OF (\d+)/.exec(c);
    return { on: document.querySelector('#f-stab').getAttribute('aria-checked'), total: m ? +m[1] : null, hid: parseInt(document.querySelector('#f-stab-n').textContent, 10), flag: /HIDDEN · STABLECOIN PAIRS OFF/.test(c), focus: document.activeElement && document.activeElement.id };
  });
  if (await page.$('#f-stab')) {
    await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); document.querySelector('#f-stab').scrollIntoView({ block: 'center' }); }); await sleep(200);
    const s0 = await read();
    await page.click('#f-stab'); await sleep(600);
    const s1 = await read();
    await page.click('#f-stab'); await sleep(600);
    const s2 = await read();
    const [off, on] = s0.on === 'false' ? [s0, s1] : [s1, s0];
    run('part 4: the stablecoin-pairs switch turns on and off and keeps the focus', s1.on !== s0.on && s2.on === s0.on && s1.focus === 'f-stab' && s2.focus === 'f-stab');
    run('part 4: off, the table counts the hidden pairs; on, it lists them all again (counts agree)', off.total != null && on.total === off.total + (off.hid || 0) && (off.hid > 0) === off.flag && !on.flag);
    await press('#all .ibtn'); await sleep(250);
    run('part 4: the switch\'s ⓘ opens a note, Esc closes it', (await page.isVisible('#pop')) && (await page.evaluate(() => document.querySelector('#pop').textContent.length > 80)));
    await page.keyboard.press('Escape'); await sleep(200);
  } else { skip(); skip(); skip(); }
  // the depth chart zoomed all the way out: the whole field, never a "no data" hatch
  const liq = await page.evaluate(() => { const h = document.querySelector('#best [data-pz^="liq"]'); return h ? h.dataset.pz : null; });
  if (liq) {
    await press(`[data-act="zreset"][data-chart="${liq}"]`); await sleep(250);
    let k = 0;
    for (; k < 10 && (await press(`[data-act="zoom"][data-chart="${liq}"][data-dir="-1"]`)); k++) await sleep(200);
    const z = await page.evaluate((id) => { const h = document.querySelector(`[data-pz="${id}"]`); return { hatch: h.querySelectorAll('.pz-end').length, bars: (h.querySelector('svg path') || {}).getAttribute ? h.querySelectorAll('svg path').length : 0, txt: /NO DATA/.test(h.textContent) }; }, liq);
    run('part 4: − steps the depth chart out to its whole field and stops: bars, no hatch, no "no data"', k >= 1 && z.hatch === 0 && z.bars > 0 && !z.txt);
    await press(`[data-act="zreset"][data-chart="${liq}"]`); await sleep(250);
  } else skip();
  // the detail panel's fee history: hourly and daily bars, zoom out stops at their span, a drag pans
  if (await press('#best [data-act="detail"]')) {
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(500);
    const ids = await page.$$eval('#sheet [data-pz="d-hr"], #sheet [data-pz="d-day"]', (h) => h.map((x) => x.dataset.pz));
    if (ids.length) {
      let good = 0;
      for (const id of ids) {
        for (let k = 0; k < 6 && (await press(`#sheet [data-act="zoom"][data-chart="${id}"][data-dir="-1"]`)); k++) await sleep(120);
        const st = await page.evaluate((id) => { const h = document.querySelector(`[data-pz="${id}"]`), v = h.dataset.view.split(',').map(Number); return { full: Math.abs(v[0] - v[1]) < 1e-3, bars: h.querySelectorAll('svg > rect').length, out: document.querySelector(`#sheet [data-act="zoom"][data-chart="${id}"][data-dir="-1"]`).disabled }; }, id);
        if (st.full && st.out && st.bars > 0) good++;
      }
      run(`part 4: the panel's fee history (${ids.length} chart${ids.length === 1 ? '' : 's'}) zooms out to its whole span and stops there`, good === ids.length);
    } else skip();
    await page.click('#sheet-close').catch(() => {}); await sleep(300);
  } else skip();
}
// ---------- 2d3. v0.4.7: the fee charts' scale and pool switch, "$ per day at the ticket" next to every APR ----------
// Booleans and counts only.
async function part5(page, run, skip, press) {
  // every APR the home page shows carries its $/day (found by structure: APR columns, the lists, the bench, the breakdown)
  const apr = await page.evaluate(() => {
    let n = 0, bad = 0;
    const has = (el) => { if (!el || !el.getClientRects().length || !/\d%/.test(el.textContent)) return; n++; if (!/\$[\d.,]+[KMB]?\/day/.test(el.textContent)) bad++; };
    for (const tb of document.querySelectorAll('table')) { const hs = [...(tb.tHead ? tb.tHead.rows[0].cells : [])].map((c) => c.textContent); hs.forEach((h, i) => { if (/APR/.test(h) && !/forecast/.test(h)) for (const tr of tb.tBodies[0] ? tb.tBodies[0].rows : []) has(tr.cells[i]); }); }
    for (const e of document.querySelectorAll('.apr, #bench .big')) has(e);
    const lead = [...document.querySelectorAll('#best [data-lead]')].some((e) => /At \$[\d,]+: fees ≈ .*\/day · LVR .*\/day · net ≈ .*\/day \(.*% a year\)/.test(e.textContent));
    // a window where no pool reaches the gem bar shows no best pool ("No verified pool reaches a gem score …"): no lead line is due then
    const noBest = !!document.querySelector('#best') && !document.querySelector('#best .best-body');
    return { n, bad, lead, leadAny: !!document.querySelector('#best [data-lead]'), noBest };
  });
  const leadOk = apr.lead || apr.noBest; // no gem in this window: the best find shows no pool, so it has no lead line to check
  if (apr.noBest) console.log('part 5: no pool reaches the gem bar in this window, so the best find shows none (its lead line is not checked)');
  if (!(apr.n >= 5 && apr.bad === 0 && leadOk)) console.log(`part 5: APRs seen ${apr.n}, without $/day ${apr.bad}, best-find lead line ${apr.lead ? 'yes' : 'no'}${apr.leadAny ? '' : ' (no lead line on the page)'}`);
  run('part 5: every APR on the home page carries its $ a day at the ticket, and the best find leads with it (when a window has one)', apr.n >= 5 && apr.bad === 0 && leadOk);
  if (!(await press('#best [data-act="detail"]'))) { skip(); skip(); skip(); return; }
  await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(600);
  const fc = () => page.evaluate(() => { const b = document.querySelector('[data-chartbox="d-day"]'); if (!b) return null; const v = b.querySelector('[data-pz="d-day"]').dataset.view.split(',').map(Number);
    return { ys: b.querySelectorAll('.yax > span').length, grid: b.querySelectorAll('line.grid').length, med: !!b.querySelector('line.median'), ttl: /this pool|each tier|whole pair/.test(b.querySelector('.fc-t').textContent), mode: b.dataset.fc, w: v[1], modes: b.querySelectorAll('[data-act="fmode"]').length, log: !!b.querySelector('[data-act="fscale"][data-v="log"][aria-pressed="true"]') }; });
  const a = await fc();
  if (!a) { skip(); skip(); } else {
    run('part 5: the daily fee chart has a $ axis with gridlines, the typical-day line and says which pool it shows', a.ys >= 2 && a.grid === a.ys && a.med && a.ttl);
    const was = a.log;
    await press(`#sheet-body [data-act="fscale"][data-v="${was ? 'lin' : 'log'}"]`); await sleep(400);
    const b = await fc();
    await press(`#sheet-body [data-act="fscale"][data-v="${was ? 'log' : 'lin'}"]`); await sleep(400);
    const c = await fc();
    let modes = true;
    if (a.modes === 3) for (const m of ['tiers', 'pair', 'this']) { await press(`#sheet-body [data-act="fmode"][data-v="${m}"]`); await sleep(400); const x = await fc(); modes = modes && x && x.mode === m && x.ys >= 2; }
    run('part 5: the linear / log switch and the pool switch (this pool · each tier · whole pair) redraw the chart and come back', b && b.log === !was && b.ys >= 2 && c && c.log === was && modes);
  }
  const h = await page.evaluate(() => { const b = document.querySelector('[data-chartbox="d-hr"]'); return b ? b.querySelectorAll('.yax > span').length >= 2 && !!b.querySelector('line.median') : null; });
  if (h == null) skip(); else run('part 5: the hourly fee chart has its $ axis and typical-hour line', h);
  await page.click('#sheet-close').catch(() => {}); await sleep(300);
}
// ---------- 2d4. v0.4.8: the discovery lanes (one swipe strip per tool). Booleans and counts only. ----------
// A pass without live.json discovery (an older scanner) hides the card: nothing more to check then.
async function part6(page, run, skip) {
  await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, 0); }); await sleep(200);
  const a = await page.evaluate(() => {
    const el = document.querySelector('#disc');
    if (!el) return { exists: false };
    const vw = document.documentElement.clientWidth, lanes = [...el.querySelectorAll('.lane')];
    return { exists: true, hidden: el.hidden, lanes: lanes.length, cards: el.querySelectorAll('.mc.dc').length, junk: /NaN|undefined|Infinity/.test(el.innerText),
      out: [el, ...el.querySelectorAll('*')].filter((x) => !x.closest('.mc-track') && x.getBoundingClientRect().right > vw + 0.5).length,
      counted: lanes.every((l) => /^(\d+ ▸|none this pass.*|not built yet|— not in this pass)$/.test(l.querySelector('.lh .cnt').textContent.trim())),
      short: [...el.querySelectorAll('button')].filter((b) => b.getClientRects().length && b.getBoundingClientRect().height < 43.5 && !b.classList.contains('mc-nav')).length };
  });
  run('part 6: the page has the Discovery card (v0.4.8)', a.exists);
  if (!a.exists || a.hidden) { skip(); skip(); return; }
  run(`part 6: Discovery shows 4 lanes with their counts (${a.cards} cards), nothing junk, nothing past the edge, taps ≥ 44 px`, a.lanes === 4 && a.counted && !a.junk && a.out === 0 && a.short === 0);
  if (!a.cards) { skip(); return; }
  await page.evaluate(() => { const c = document.querySelector('#disc .mc.dc'); c.scrollIntoView({ block: 'center', inline: 'nearest' }); }); await sleep(250);
  await page.click('#disc .mc.dc').catch(() => {});
  await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(500);
  run('part 6: a tap on a discovery card opens that pool', await page.evaluate(() => { const c = document.querySelector('#disc .mc.dc'), t = document.querySelector('#sheet-title'); return !document.querySelector('#sheet').hidden && !!t && t.textContent === c.querySelector('.n').textContent; }));
  await page.click('#sheet-close').catch(() => {}); await sleep(300);
}
// ---------- 2f. v0.5.0: the look switch, 3D (the owner's pick "B · Teal Depth") or Classic 2D ----------
// Booleans only: the switch is in the bar, the look matches it, a tap switches at once (no reload, nothing fetched, the
// scroll and every chart's view kept), the other look has no text collisions or sideways scroll, a reload keeps the choice.
async function part7(page, run, skip) {
  const look = () => page.evaluate(() => {
    const seg = document.querySelector('#top #viewseg'), b = seg ? [...seg.querySelectorAll('[data-act="view"]')] : [], vis = b.filter((x) => x.getClientRects().length), vw = document.documentElement.clientWidth;
    const charts = [...document.querySelectorAll('.pz.liq, .pz.pz-bars')].filter((h) => h.getClientRects().length);
    return { seg: !!seg, m3d: document.documentElement.classList.contains('m3d'), pressed: b.filter((x) => x.getAttribute('aria-pressed') === 'true').map((x) => x.dataset.v).join(),
      vis: vis.length, tall: vis.length > 0 && vis.every((x) => x.getBoundingClientRect().height >= 43.5), inside: vis.every((x) => { const r = x.getBoundingClientRect(); return r.left >= 0 && r.right <= vw + 0.5; }),
      charts: charts.length, canv: charts.filter((h) => h.querySelector(':scope > canvas.d3c')).length, all: document.querySelectorAll('canvas.d3c').length };
  });
  await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, 0); }); await sleep(200);
  const a = await look();
  run('part 7: the bar carries the 3D ⇄ 2D switch (v0.5.0), its taps 44 px, inside the screen', a.seg && a.vis >= 1 && a.tall && a.inside);
  if (!a.seg) { for (let i = 0; i < 4; i++) skip(); return; }
  run('part 7: the look matches its pressed pill: 3D draws a depth layer behind every bar chart, Classic 2D none', a.pressed === (a.m3d ? '3d' : '2d') && (a.m3d ? a.charts > 0 && a.canv === a.charts : a.all === 0));
  const other = a.m3d ? '2d' : '3d', flip = (v) => page.evaluate((v) => { const s = document.querySelector('#viewseg'), b = s.querySelector(`[data-v="${v}"]`); (b.getClientRects().length ? b : s.querySelector('[aria-pressed="true"]')).click(); }, v);
  const keep = () => page.evaluate(() => ({ y: Math.round(scrollY), res: performance.getEntriesByType('resource').length, mark: window.__laKeep, views: [...document.querySelectorAll('[data-pz]')].map((h) => h.dataset.view).join('|') }));
  await page.evaluate(() => { window.__laKeep = 1; window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, Math.round(innerHeight * 0.8)); }); await sleep(300); await page.evaluate(REST);
  const k0 = await keep();
  await flip(other); await sleep(150);
  const k1 = await keep(), b = await look();
  run('part 7: a tap switches the look at once: nothing reloads or is fetched, the scroll and every chart\'s view stay', b.m3d === (other === '3d') && b.pressed === other && k1.mark === 1 && k1.y === k0.y && k1.res === k0.res && k1.views === k0.views);
  await page.evaluate(() => scrollTo(0, 0)); await sleep(200); await page.evaluate(REST);
  const ov = await page.evaluate(TEXT_OVERLAP, { safe: true }), hs = await page.evaluate(HSCROLL);
  run('part 7: in the other look no text collides or is cut off, and nothing scrolls sideways', ov.length === 0 && hs <= 0);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#app:not([hidden])', { timeout: 60000 }).catch(() => {});
  await page.waitForFunction(() => { const x = document.querySelector('#best'); return x && x.children.length > 0; }, null, { timeout: 30000 }).catch(() => {});
  await sleep(600);
  const c = await look();
  run('part 7: the chosen look is kept on this device after a reload', c.m3d === (other === '3d') && c.pressed === other);
  await flip(a.m3d ? '3d' : '2d'); await sleep(150); // back as it was
}
// ---------- 2e. text that collides or is cut off, in the views a phone and a laptop show ----------
// The report names sections and element kinds (tag and first class) with counts: never a word of the page's text.
async function overlaps(page, run, tag) {
  const rep = {};
  let views = 0;
  // v0.9.2: and EDGES (a panel's Close inside 8 px of its edge or on its head's rule, a sticky box over text, text spilling out of its
  // box), which v0.9.1's audit never ran: it read "overlap: 0 findings" while the owner saw them (kinds and pixels only)
  // v0.9.3: each panel read as live data draws it: the made-up pages' ribbon above the workspace's head (none on live data) out
  // for the reading (it hid v0.9.2's Close 5 px under the workspace card's top on a laptop from every fixture run)
  const real = (on) => page.evaluate((on) => { const r = document.querySelector('#ws-ribbon'); if (r) r.style.display = on ? 'none' : ''; }, on);
  const look = async (root) => { views++; const ph = PHASE.now; phase(ph + ' · reading'); await real(true); for (const x of [...await page.evaluate(TEXT_OVERLAP, { root, safe: true }), ...await page.evaluate(EDGES, { root, safe: true, only: ['closeedge', 'sticky', 'spill'] })]) { const k = `${x.kind} ${x.sec}: ${x.a} × ${x.b}`; rep[k] = (rep[k] || 0) + 1; } await real(false); phase(ph); };
  const press = (sel) => page.evaluate((sel) => { const b = document.querySelector(sel); if (!b || b.disabled) return false; window.dispatchEvent(new WheelEvent('wheel')); b.scrollIntoView({ block: 'center' }); b.click(); return true; }, sel);
  const esc = async () => { await page.keyboard.press('Escape'); await sleep(150); };
  await page.evaluate(() => scrollTo(0, 0)); await sleep(250);
  await look();
  // the best find's liquidity chart: every pool tab, every zoom level, both pan ends (the labels must never collide)
  const tabs = await page.$$eval('#best [role="tab"]', (t) => t.length), t0 = Date.now();
  for (let i = 0; i < tabs && Date.now() - t0 < 90e3; i++) {
    await page.evaluate((i) => document.querySelectorAll('#best [role="tab"]')[i].click(), i); await sleep(80);
    for (const dir of [-1, 1]) {
      for (let z = 0; z < 5; z++) {
        for (const side of ['', 'l', 'r']) {
          if (side) for (let k = 0; k < 10 && (await page.evaluate((s) => { const e = document.querySelector(`#best [data-pz^="liq"] > .pz-edge.${s}:not([hidden])`); if (!e) return false; e.click(); return true; }, side)); k++) await sleep(30);
          await sleep(60); await page.evaluate(REST); await look('#best .best-r'); // at the pan end, not mid-step (a step slides for 260 ms)
        }
        if (!(await page.evaluate((d) => { const b = document.querySelector(`#best [data-act="zoom"][data-dir="${d}"][data-chart^="liq"]`); if (!b || b.disabled) return false; b.click(); return true; }, dir))) break;
        await sleep(60);
      }
      await page.evaluate(() => { const b = document.querySelector('#best [data-act="zreset"][data-chart^="liq"]'); if (b) b.click(); }); await sleep(80);
    }
  }
  for (let k = 0; k < 3 && (await press('[data-act="zoom"][data-chart="daily-best"][data-dir="1"]')); k++) await sleep(100);
  await look('#best');
  await press('[data-act="zreset"][data-chart="daily-best"]'); await sleep(100);
  if (await press('#gas')) { await sleep(200); await look(); await esc(); }
  if (await press('#all tbody .whyb')) { await sleep(200); await look(); await esc(); }
  if (await press('#best [data-act="term"]')) { await sleep(200); await look(); await esc(); }
  if (await page.$('#f-q') && await page.$('#best h2')) {
    const q = await page.evaluate(() => { const t = document.querySelector('#best h2').textContent.trim(); return t.slice(0, 2); }); // two letters, kept in memory only
    await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); document.querySelector('#f-q').scrollIntoView({ block: 'start' }); });
    await page.click('#f-q'); await page.keyboard.type(q, { delay: 40 }); await sleep(300);
    await look();
    await esc(); await page.fill('#f-q', ''); await page.$eval('#f-q', (e) => e.blur()); await sleep(300);
  }
  if ((await page.$$('#all-tbl tbody tr.row')).length >= 12) {
    await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); const r = document.querySelector('#all-tbl tbody tr.row:nth-child(12)'); scrollTo(0, scrollY + r.getBoundingClientRect().top - 60); });
    await sleep(300); await page.evaluate(REST); await page.evaluate(() => scrollBy(0, -60)); await sleep(150); await page.evaluate(REST);
    await look();
    await page.evaluate(() => scrollTo(0, 0)); await sleep(250);
  }
  if (await press('#best [data-act="detail"]')) {
    await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(500);
    await look('#sheet');
    if (await press('#sim [data-act="sim-all"]')) { await sleep(250); await look('#sheet'); await press('#sim [data-act="sim-all"]'); await sleep(150); }
    for (const id of ['liq-detail', 'daily-detail', 'd-px', 'd-fees', 'd-hr', 'd-day']) for (let k = 0; k < 5 && (await page.evaluate((id) => { const b = document.querySelector(`#sheet [data-act="zoom"][data-chart="${id}"][data-dir="-1"]`); if (!b || b.disabled) return false; b.click(); return true; }, id)); k++) await sleep(60);
    await look('#sheet');
    for (const id of ['liq-detail', 'daily-detail', 'd-px', 'd-fees', 'd-hr', 'd-day']) for (let k = 0; k < 6 && (await page.evaluate((id) => { const b = document.querySelector(`#sheet [data-act="zoom"][data-chart="${id}"][data-dir="1"]`); if (!b || b.disabled) return false; b.click(); return true; }, id)); k++) await sleep(60);
    await look('#sheet');
    await page.evaluate(() => { document.querySelector('#sheet-body').scrollTop = 600; }); await sleep(150); await page.evaluate(REST);
    await look('#sheet');
    await page.evaluate(() => { document.querySelector('#sheet-body').scrollTop = 0; }); await sleep(150);
    if (await press('#sheet [data-act="gemwhy"]')) { await page.waitForSelector('#gemwhy:not([hidden])', { timeout: 3000 }).catch(() => {}); await sleep(350); await look('#gemwhy'); await esc(); }
    await page.click('#sheet-close').catch(() => {}); await sleep(250);
  }
  phase('overlaps: notes and hovers');
  // v0.9.2: a term's note and the explanation card (their ✕ hung past their padding), and the chart note over every chart of the best
  // find and the panel (it lay over the map's own labels and buttons): a 5 × 3 grid of hovers on each
  if (await press('#best [data-act="term"]')) { await sleep(250); await look('#pop'); await esc(); }
  if (await page.evaluate(() => { const e = document.querySelector('#best .bignum'); if (!e || !window.__lpsHooks || !window.__lpsHooks.hxShow) return false; e.scrollIntoView({ block: 'center' }); window.__lpsHooks.hxShow(e); return true; })) { await sleep(350); await look('#hx'); await page.evaluate(() => window.__lpsHooks.hxShow(null)); await sleep(150); }
  const hv0 = Date.now(); // at most two minutes of hovers a profile (WebKit reads a page more slowly)
  for (const where of ['#best', '#sheet']) {
    if (Date.now() - hv0 > 120e3) break;
    if (where === '#sheet' && !(await press('#best [data-act="detail"]'))) break;
    if (where === '#sheet') { await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(500); }
    const ids = await page.$$eval(`${where} [data-pz]`, (h) => h.filter((x) => x.getClientRects().length && x.getBoundingClientRect().width >= 80).map((x) => x.dataset.pz)).catch(() => []);
    for (const id of ids) {
      const h = page.locator(`${where} [data-pz="${id}"]`).first();
      await h.scrollIntoViewIfNeeded().catch(() => {}); await sleep(120);
      const bb = await h.boundingBox().catch(() => null); if (!bb) continue;
      for (const fy of [0.15, 0.5, 0.85]) for (const fx of [0.1, 0.3, 0.5, 0.7, 0.9]) {
        if (Date.now() - hv0 > 120e3) break;
        await Promise.race([page.mouse.move(bb.x + bb.width * fx, bb.y + bb.height * fy, { steps: 2 }).catch(() => {}), sleep(20e3).then(() => { throw Object.assign(new Error('stuck'), { name: 'PageStuck' }); })]); await sleep(90); // a page that stops answering ends the profile with a word
        views++;
        for (const x of await page.evaluate(EDGES, { safe: true, only: ['hovercard'] })) { const k = `${x.kind} ${x.sec}: ${x.a} × ${x.b}`; rep[k] = (rep[k] || 0) + 1; if (LOCALDBG) console.error('hovercard', id, fx, fy, k, JSON.stringify(await page.evaluate(() => { const t = document.querySelector('#ctip').getBoundingClientRect(), r = (e) => { const q = e.getBoundingClientRect(); return [Math.round(q.left), Math.round(q.top), Math.round(q.right), Math.round(q.bottom)]; }; return { tip: r(document.querySelector('#ctip')), vw: innerWidth, vh: innerHeight, pills: [...document.querySelectorAll('#sheet .cpill, #sheet .pz-edge:not([hidden])')].map(r) }; }))); }
      }
      await page.mouse.move(1, 1).catch(() => {}); await sleep(60);
    }
    if (where === '#sheet') { await page.click('#sheet-close').catch(() => {}); await sleep(250); }
  }
  if (await press('#bt-lead tr.row')) { await sleep(1000); await look('#bt'); }
  // v0.8.4: the views v0.8.3 never looked at (Discovery's cards beyond a strip's first screen, the gem's why, the workspace:
  // every tab, History's days and tiers, Compare's search with its results and the keyboard up), at this profile's other
  // widths and in both looks. The check now counts a control by the boxes it paints (a History pill over a line of text),
  // a box that scrolls down but cuts at the side, anything past the screen's edge and a field iOS zooms into.
  const vp0 = page.viewportSize(), m0 = await page.evaluate(() => document.documentElement.classList.contains('m3d'));
  const flipTo = (v) => page.evaluate((v) => { const b = document.querySelector(`footer [data-act="view"][data-v="${v}"]`); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); }, v);
  if (vp0) {
    for (const lk of m0 ? ['3d', '2d'] : ['2d', '3d']) {
      await flipTo(lk); await sleep(250);
      for (const w of vp0.width < 700 ? [vp0.width, 360, 375, 430] : [vp0.width, 768, 1300, 1920]) {
        await page.setViewportSize({ width: w, height: vp0.height }); await sleep(350);
        phase(`overlaps: fit walk ${lk} ${w}`);
        try { await fitWalk(page, look, press, esc, rep); } catch (e) { const k = `fit walk stopped (${errName(e)})`; rep[k] = (rep[k] || 0) + 1; }
        if (await page.isVisible('#ws')) { await esc(); await esc(); }
      }
    }
    await page.setViewportSize(vp0); await flipTo(m0 ? '3d' : '2d'); await sleep(300);
  }
  const n = Object.values(rep).reduce((a, b) => a + b, 0);
  console.log(`[${tag}] overlap: ${views} views, ${n} findings${n ? ': ' + Object.entries(rep).map(([k, v]) => `${k} ×${v}`).join(', ') : ''}`);
  run('overlap: no text or control collides with another, is cut off or runs past the edge, in every view walked (v0.8.4: Discovery, the workspace, both looks, four widths; v0.9.2: a panel\'s Close inside 8 px of its edge, nothing sticky over text, no text spilling out of its box, the chart note off its chart\'s labels)', n === 0);
}
// v0.8.4: one pass through the views the overlap walk added (counts and element kinds only, never a word of the page)
async function fitWalk(page, look, press, esc, rep) {
  const add = (k) => { rep[k] = (rep[k] || 0) + 1; };
  const base = PHASE.now, step = (x) => phase(`${base} · ${x}`);
  step('the page');
  await page.evaluate(() => { window.dispatchEvent(new WheelEvent('wheel')); scrollTo(0, 0); }); await sleep(250);
  await look();
  step('Discovery');
  for (const k of ['newPools', 'cexLed', 'retailUp']) {
    const n = await page.evaluate((k) => { const x = document.querySelector('#dl-' + k); if (!x) return -1; window.dispatchEvent(new WheelEvent('wheel')); x.scrollIntoView({ block: 'center' }); return Math.min(12, Math.ceil(x.scrollWidth / Math.max(1, x.clientWidth * 0.9))); }, k);
    for (let i = 0; i <= n; i++) { await page.evaluate(([k, i]) => { const x = document.querySelector('#dl-' + k); x.scrollLeft = i * x.clientWidth * 0.9; }, [k, i]); await sleep(90); await look('#disc'); }
    if (n >= 0) await page.evaluate((k) => { document.querySelector('#dl-' + k).scrollLeft = 0; }, k);
  }
  const df = await page.evaluate(DISC_FOOT);
  if (df.bad.length) add(`foot #disc: a card's History pill over its own lines (${df.bad.length} of ${df.n} cards)`);
  step('the why');
  if (await press('#best [data-act="gemwhy"]')) { await page.waitForSelector('#gemwhy:not([hidden])', { timeout: 3000 }).catch(() => {}); await sleep(400); await look(); await esc(); await sleep(200); }
  step('the panel');
  if (await press('#best [data-act="detail"]')) { await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(500); await look('#sheet'); await page.click('#sheet-close').catch(() => {}); await sleep(300); }
  const q = await page.evaluate(() => { const t = document.querySelector('#best h2'); return t ? t.textContent.trim().slice(0, 2) : ''; }); // two letters, kept in memory only
  step('the workspace');
  if (!(await press('#best [data-act="ws-hist"]'))) return;
  await page.waitForFunction(() => { const w = document.querySelector('#ws'); return w && !w.hidden && !!document.querySelector('#ws-body > .ws-in'); }, null, { timeout: 8000 }).catch(() => {}); await sleep(400);
  const tab = async (v) => { await page.evaluate((v) => { const b = document.querySelector(`#ws-tabs [data-v="${v}"]`); if (b) b.click(); }, v); await sleep(600); };
  for (const v of ['overview', 'liquidity', 'pair', 'history']) { await tab(v); await look('#ws'); }
  step('History ranges');
  for (const d of ['30', '365', '0', '90']) { await page.evaluate((d) => { const b = document.querySelector(`#ws [data-act="ws-range"][data-v="${d}"]`); if (b) b.click(); }, d); await sleep(450); if (d !== '90') await look('#ws'); }
  if (await page.evaluate(() => { const b = [...document.querySelectorAll('#ws [data-act="ws-tier"]')].find((x) => x.dataset.v !== 'all'); if (!b) return false; b.click(); return true; })) { await sleep(350); await look('#ws'); await page.evaluate(() => { const b = document.querySelector('#ws [data-act="ws-tier"][data-v="all"]'); if (b) b.click(); }); await sleep(300); }
  step('the day table');
  await page.evaluate(() => { const b = document.querySelector('#ws-body'); if (b) b.scrollTop = b.scrollHeight; }); await sleep(300); await look('#ws');
  step('Compare');
  await tab('compare'); await look('#ws');
  if (q && (await page.evaluate(() => { const b = document.querySelector('#ws [data-act="ws-cmp-add"]'); if (!b) return false; b.click(); return true; }))) {
    await sleep(400);
    await page.evaluate(() => { const f = document.querySelector('#ws-q'); if (f) f.focus(); });
    step('Compare search');
    await page.keyboard.type(q, { delay: 40 }); await sleep(400);
    await look('#ws');
    const vp = page.viewportSize();
    step('the keyboard up');
    if (vp && vp.width < 700) { await page.setViewportSize({ width: vp.width, height: Math.min(vp.height, 420) }); await sleep(350); await look('#ws'); await page.setViewportSize(vp); await sleep(300); }
    await page.evaluate(() => { const b = document.querySelector('#ws .ws-sug [data-act="ws-cmp-pick"]'); if (b) b.click(); }); await sleep(600);
    await look('#ws');
  }
  step('closing');
  await esc(); await esc();
  await page.waitForFunction(() => { const w = document.querySelector('#ws'); return !w || w.hidden; }, null, { timeout: 4000 }).catch(() => {});
}
const JUNK = () => /\bNaN\b|\bundefined\b|\bInfinity\b|\[object /.test(document.body.innerText);

// ---------- 2. one profile ----------
async function runProfile(tag, browserType, ctxOpts, wantBuild) {
  const R = recorder(tag), t0 = Date.now(), T = {};
  phase('unlock');
  Object.assign(W, { calls: new Map(), stuck: null, slow: [], raw: null, tag, freeze: { n1: 0, n5: 0, n10: 0, max: 0, maxIn: '', audit: 0, auditMax: 0, auditIn: '' }, evals: [] });
  const oldest = () => { let o = null; for (const r of W.calls.values()) if (!o || r.at < o.at) o = r; return o ? `; the call in flight: '${o.name}' for ${Math.round((Date.now() - o.at) / 1000)} s` : '; no call in flight'; };
  const wd = setInterval(() => { const m = (Date.now() - PHASE.at) / 60e3; if (m >= 5) console.log(`[${tag}] still in '${PHASE.now}' after ${Math.floor(m)} min (last check: ${R.last || '—'}${oldest()})`); }, 300e3);
  wd.unref(); // never keeps the process up
  const fails = {}; // kind -> count
  const failAs = (kind, why) => { const k = `${kind} (${why})`; fails[k] = (fails[k] || 0) + 1; };
  const counts = { found: 0, clicked: 0, kinds: {} };
  let browser;
  try {
    browser = await pw[browserType].launch();
    const ctx = await browser.newContext({ ...ctxOpts, serviceWorkers: 'block' });
    await ctx.addInitScript(INIT);
    await ctx.addInitScript(HB_INIT); // v0.9.3: the page's main thread, watched from inside (a 200 ms timer)
    await ctx.addInitScript(() => { window.__lpsHooks = window.__lpsHooks || {}; }); // v0.8.5: the page's read-only audit hooks (pool ids, open a pool's History): the numbers walk
    // --plant (local fixture runs only): planted faults the audit must catch
    if (args.includes('--plant') && /^http:\/\/127\.0\.0\.1[:/]/.test(PAGE_URL)) await ctx.addInitScript(() => {
      document.addEventListener('click', (e) => { if (e.target.closest('[data-act="sort"]')) setTimeout(() => { throw new Error('planted'); }); }, true);
      document.addEventListener('click', (e) => { if (e.target.closest('[data-act="more"]')) e.stopImmediatePropagation(); }, true);
      addEventListener('load', () => { const b = document.createElement('button'); b.type = 'button'; b.setAttribute('aria-label', 'Open in a window'); b.textContent = 'open'; document.querySelector('footer').append(b); });
    });
    // LA_PLANT_FREEZE (local fixture runs only, v0.9.3): the page's first pool panel holds the main thread 15 s ('hold') or for good
    // ('stuck'): the audit must fail on both (the main-thread check; the stuck call, named), never pass or sit
    if (/^(hold|stuck)$/.test(process.env.LA_PLANT_FREEZE || '') && /^http:\/\/127\.0\.0\.1[:/]/.test(PAGE_URL)) await ctx.addInitScript((mode) => {
      let done = false;
      document.addEventListener('click', (e) => { if (done || !e.target.closest || !e.target.closest('[data-act="detail"]')) return; done = true; const t = Date.now(); while (mode === 'stuck' || Date.now() - t < 15000) { /* a planted freeze */ } }, true);
    }, process.env.LA_PLANT_FREEZE);
    const raw = await ctx.newPage();
    // a page that stops answering anywhere in the walk ends this profile with the call and the phase it was in (a WebKit job
    // once sat 38 minutes after the click walk until it was cancelled, without a word), instead of holding the job to its
    // limit: every call to the page is tracked (see track), and one that sits 2 minutes ends the walk
    W.raw = raw;
    const page = watched(raw, 'page');
    let newPages = 0; // a page opened by the dashboard itself (open-in-window): counted, then closed
    ctx.on('page', (p) => { if (p !== raw) { newPages++; p.close().catch(() => {}); } });
    const errs = { page: 0, console: 0, failedLoads: 0, kinds: {} }; // page errors by class name only
    page.on('pageerror', (e) => { errs.page++; const k = errName(e) + whereIn(e); errs.kinds[k] = (errs.kinds[k] || 0) + 1; });
    page.on('console', (m) => { if (m.type() === 'error') { if (/Failed to load resource/.test(m.text())) errs.failedLoads++; else errs.console++; } });
    const errTotal = () => errs.page + errs.console;

    // unlock
    let t = Date.now();
    await page.goto(bust(PAGE_URL), { waitUntil: 'domcontentloaded', timeout: 60000 });
    let unlocked = false;
    try {
      await page.waitForSelector('#lockscreen:not([hidden])', { timeout: 30000 });
      R.ok('lock: the page asks for the passphrase', await page.isVisible('#pass'));
      R.ok('lock: no data before the key', !(await page.isVisible('#app')));
      await page.fill('#pass', PASS);
      await page.click('#unlock-btn');
      await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
      await page.waitForFunction(() => { const b = document.querySelector('#best'); return b && b.children.length > 0; }, null, { timeout: 30000 });
      await sleep(800);
      unlocked = true;
    } catch (e) { console.log(`[${tag}] unlock step stopped: ${errName(e)}`); }
    T.unlock = secs(t);
    R.ok('unlock: succeeds with the passphrase', unlocked);
    if (!unlocked) { R.ok('unlock: no page or console errors', errTotal() === 0); return finish(); }
    R.ok('unlock: no wrong-passphrase message', !(await page.isVisible('#lock-msg.err')));
    R.ok('page: BUILD matches the latest site commit', (await page.evaluate(() => (window.LPS && window.LPS.build) || null)) === wantBuild);
    R.ok('page: no load-error card', !(await page.isVisible('#loaderr')));

    // state checks right after unlock
    const sections = await page.evaluate(() => {
      const all = [...document.querySelectorAll('#app section')];
      const shown = all.filter((s) => !s.hidden && !s.closest('[hidden]'));
      const empty = shown.filter((s) => { const r = s.getBoundingClientRect(); return r.width < 1 || r.height < 1 || (s.innerText || '').trim().length === 0; });
      return { total: all.length, shown: shown.length, empty: empty.length };
    });
    console.log(`[${tag}] sections: ${sections.shown} shown of ${sections.total}, ${sections.empty} empty`);
    R.ok('sections: every section rendered', sections.shown >= 5 && sections.empty === 0);
    R.ok('fresh: freshness badge present', await page.evaluate(() => {
      const b = document.querySelector('#fresh'), t = document.querySelector('#fresh-t');
      if (!b || !t) return false; const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !b.closest('[hidden]') && t.textContent.trim().length > 0 && !/NO DATA YET/.test(t.textContent);
    }));
    R.ok('layout: no horizontal scroll after unlock', (await page.evaluate(HSCROLL)) <= 0);
    R.ok('text: no NaN / undefined / Infinity after unlock', !(await page.evaluate(JUNK)));
    R.ok('errors: none after unlock', errTotal() === 0);
    // a probe of the unlocked data, kept in memory only (never printed) to prove the lock removes it
    const probe = await page.evaluate(() => { const h = document.querySelector('#best h2'); return h ? h.textContent.trim() : ''; });

    // click audit
    t = Date.now(); phase('click walk');
    const visited = new Set(), seen = new Set(), perKind = {}, CAP = 10, MAX = 160, BUDGET = 6 * 60 * 1000;
    let junkAfter = 0, hscrollAfter = 0, stuck = 0, hung = null, pressing = 'walk';
    const hsWho = []; // what scrolled the page sideways, after which kind of press (structure only)
    // a page that stops answering (it never has, but a whole job once stalled here without a word) ends the walk with the
    // kind of control it was pressing, instead of holding the job until it is cancelled
    let calling = '';
    const ev = (fn, arg) => { calling = fn.name || 'evaluate'; const pe = page.evaluate(fn, arg); pe.catch(() => {}); let tm; return Promise.race([pe, new Promise((res, rej) => { tm = setTimeout(() => rej(Object.assign(new Error('stuck'), { name: 'PageStuck' })), 90000); })]).finally(() => clearTimeout(tm)); };
    try { while (counts.clicked < MAX && Date.now() - t < BUDGET) {
      pressing = 'walk';
      await ev(REST);
      const L = await ev(ENUM);
      const fresh = L.controls.filter((c) => !visited.has(c.sig));
      for (const c of L.controls) if (!seen.has(c.sig)) { seen.add(c.sig); counts.found++; }
      // kinds not pressed yet go first, so a capped run still covers every kind of control
      const next = fresh.filter((c) => (perKind[c.kind] || 0) < CAP).sort((a, b) => (perKind[a.kind] || 0) - (perKind[b.kind] || 0) || a.i - b.i)[0];
      if (!next) {
        if (!L.overlay) break;
        // an overlay with nothing left to press: close it (Escape, then its close control)
        await page.keyboard.press('Escape'); await sleep(350);
        let L2 = await ev(ENUM);
        if (L2.overlay && L2.layer === L.layer) {
          await ev(() => { const b = [...document.querySelectorAll('[data-la-i]')].find((el) => /close|×|✕|done|back/i.test((el.getAttribute('aria-label') || '') + el.textContent)); if (b) b.click(); });
          await sleep(350); L2 = await ev(ENUM);
        }
        if (L2.overlay && L2.layer === L.layer) { failAs('overlay', 'cannot close'); stuck++; break; }
        continue;
      }
      visited.add(next.sig);
      pressing = next.kind;
      perKind[next.kind] = (perKind[next.kind] || 0) + 1;
      counts.kinds[next.kind] = (counts.kinds[next.kind] || 0) + 1;
      const target = page.locator(`[data-la-i="${next.i}"]`);
      try { await target.scrollIntoViewIfNeeded({ timeout: 3000 }); await sleep(150); await ev(REST); } catch (e) { if (e.name === 'PageStuck') throw e; /* the click below reports it */ }
      const before = await ev(SNAP), e0 = errTotal(), np0 = newPages, open0 = await ev(() => window.__laOpen);
      try {
        await target.click({ timeout: 5000 });
        counts.clicked++;
      } catch (e) {
        // a control that went away on its own (an edge button hides once its chart reaches the end) is not a failure;
        // one that is still there but can't be pressed (covered, say) is
        const still = await target.isVisible().catch(() => false);
        if (still) failAs(next.kind, 'not clickable'); else counts.gone = (counts.gone || 0) + 1;
        continue;
      }
      await sleep(next.kind === 'refresh' ? 2500 : 450);
      const after = await ev(SNAP);
      if (await page.isVisible('#pop')) { await page.keyboard.press('Escape'); await sleep(150); } // a note that opened goes before the next press
      if (errTotal() > e0) failAs(next.kind, 'page error');
      if ((next.kind === 'open-window' || next.kind === 'explorer-link') && (await ev(() => window.__laOpen)) === open0 && newPages === np0) failAs(next.kind, next.kind === 'explorer-link' ? 'link not followed' : 'window.open not called');
      else if (after === before && !next.noop) failAs(next.kind, 'no change');
      if (await ev(JUNK)) junkAfter++;
      if ((await ev(HSCROLL)) > 0) { hscrollAfter++; if (hsWho.length < 3) { const w = await ev(HS_WHO); hsWho.push(`clicks: hscroll after ${next.kind} · ${w.px}px · ${w.sel}`); } }
    } } catch (e) {
      if (e.name !== 'PageStuck') throw e;
      hung = pressing;
      const alive = await within(raw.evaluate(() => 1), 5000); // the script still answering: no frames drawn (the wait needs them)
      failAs(pressing, `${calling || 'a call'} unanswered for 90 s, ${alive === 1 ? 'the script answers' : 'the script is stuck'}`);
    }
    T.clicks = secs(t); phase('after the click walk');
    console.log(`[${tag}] controls: ${counts.found} found, ${counts.clicked} clicked${counts.gone ? `, ${counts.gone} went away before the press` : ''}`);
    console.log(`[${tag}] clicked by kind: ${Object.entries(counts.kinds).map(([k, n]) => `${k} ×${n}`).join(', ') || 'none'}`);
    const fl = Object.entries(fails);
    console.log(`[${tag}] click failures: ${fl.length ? fl.map(([k, n]) => `${k} ×${n}`).join(', ') : 'none'}`);
    R.ok('clicks: at least 10 controls clicked', counts.clicked >= 10);
    R.ok('clicks: window pills 24H/7D/30D found', (counts.kinds['window-pill'] || 0) >= 3);
    R.ok('clicks: every control pressed without failure', fl.length === 0);
    R.ok('clicks: no NaN / undefined / Infinity after any click', junkAfter === 0);
    R.ok('clicks: no horizontal scroll after any click', hscrollAfter === 0);
    for (const l of hsWho) console.log(`[${tag}] ${l}`);
    R.ok('clicks: no overlay left stuck open', stuck === 0);
    R.ok('clicks: the page answered after every press', !hung);
    if (hung) { console.log(`[${tag}] the page stopped answering after a press (${hung}): the rest of this profile is skipped`); return finish(); }

    // gestures, from a fresh view of the page (the stored key opens it again without the passphrase)
    t = Date.now();
    try {
      await page.evaluate(() => history.replaceState(null, '', location.pathname + location.search)).catch(() => {}); // no #p=… deep link: the main view
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
      await page.waitForFunction(() => { const b = document.querySelector('#best'); return b && b.children.length > 0; }, null, { timeout: 30000 });
      await sleep(800);
      phase('gestures'); await gestures(page, R, tag, errTotal);
    } catch (e) { console.log(`[${tag}] gestures step stopped: ${errName(e)}${R.last ? ` · after the check '${R.last}'` : ' · before its first check'}`); R.ok('gestures: ran to the end', false); }
    T.gestures = secs(t);

    // v0.8.0: the bottom bar (every item pressed) and hold to explain (three numbers held), from a fresh view
    t = Date.now();
    try {
      await page.evaluate(() => history.replaceState(null, '', location.pathname + location.search)).catch(() => {});
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
      await page.waitForFunction(() => { const b = document.querySelector('#best'); return b && b.children.length > 0; }, null, { timeout: 30000 });
      await sleep(800);
      phase('bottom bar'); await bottomBar(page, R, tag, errTotal);
    } catch (e) { console.log(`[${tag}] bar step stopped: ${errName(e)}`); R.ok('bar: ran to the end', false); }
    T.bar = secs(t);

    // v0.8.5: numbers, lines and cover over every pool's History, from a fresh view (kinds and counts only)
    t = Date.now();
    try {
      await page.evaluate(() => history.replaceState(null, '', location.pathname + location.search)).catch(() => {});
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
      await page.waitForFunction(() => { const b = document.querySelector('#best'); return b && b.children.length > 0; }, null, { timeout: 30000 });
      await sleep(800);
      phase('numbers walk'); await numbersWalk(page, R, tag, errTotal);
    } catch (e) { console.log(`[${tag}] numbers step stopped: ${errName(e)}`); R.ok('numbers: ran to the end', false); }
    T.numbers = secs(t);

    // close anything open, then "Sign out on this device"
    t = Date.now();
    for (let k = 0; k < 3 && (await page.evaluate(ENUM)).overlay; k++) { await page.keyboard.press('Escape'); await sleep(300); }
    let locked = false;
    try {
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await page.click('#lockbtn', { timeout: 10000 });
      await page.waitForSelector('#lockscreen:not([hidden])', { timeout: 15000 });
      locked = true;
    } catch (e) { console.log(`[${tag}] lock step stopped: ${errName(e)}`); }
    R.ok('lock: "Sign out on this device" shows the lock screen', locked);
    R.ok('lock: the data is hidden after locking', locked && !(await page.isVisible('#app')));
    R.ok('lock: the unlocked data is gone from the page', locked && (!probe || !(await page.evaluate((p) => document.body.textContent.includes(p), probe))));
    if (locked) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      let asks = false;
      try { await page.waitForSelector('#lockscreen:not([hidden])', { timeout: 30000 }); asks = await page.isVisible('#pass') && !(await page.isVisible('#app')); } catch (e) { /* counted below */ }
      R.ok('lock: after a reload the device asks again', asks);
    }
    T.lock = secs(t);
    const ek = Object.entries(errs.kinds).map(([k, n]) => `${k} ×${n}`).join(', ');
    console.log(`[${tag}] errors: ${errs.page} page${ek ? ' (' + ek + ')' : ''}, ${errs.console} console, ${errs.failedLoads} failed loads (info)`);
    R.ok('errors: no page errors', errs.page === 0);
    R.ok('errors: no console errors', errs.console === 0);
  } catch (e) {
    console.log(`[${tag}] stopped: ${errName(e)}${e && e.name === 'PageStuck' ? ` (${W.stuck || 'the page stopped answering'}; the timings below say after which step)` : ''}`);
    R.ok('profile ran to the end', false);
  }
  return finish();
  async function finish() {
    clearInterval(wd);
    T.total = secs(t0);
    // a page that stopped answering: how long until its script answers again (LA_STUCK_WAIT s at most), so the report says how
    // long the freeze lasted (its own timer then reads the hold) or that it never ended
    if (W.raw && W.stuck) {
      const wait = +(process.env.LA_STUCK_WAIT || 240) * 1000, t1 = Date.now();
      let back = null;
      while (Date.now() - t1 < wait) { if ((await within(W.raw.evaluate(() => 1), 10000)) === 1) { back = Date.now(); break; } await sleep(5000); }
      console.log(`[${tag}] after the stuck call: ${back ? `the script answered again ${Math.round((back - W.stuckAt) / 1000)} s after the call began` : `the script did not answer again within ${Math.round((Date.now() - W.stuckAt) / 1000)} s of the call`}${webMB() ? ` (the web process holds ${webMB()} MB)` : ''}`);
    }
    if (W.raw) await hbRead(W.raw);
    W.raw = null;
    const F = W.freeze, s1 = (ms) => (ms / 1000).toFixed(1) + ' s';
    console.log(`[${tag}] timings: ${Object.entries(T).map(([k, v]) => `${k} ${v}`).join(', ')}${webMB() ? ` · the web process holds ${webMB()} MB` : ''}`);
    // v0.9.3: what an iPhone user would feel: the page's main thread held (its own work, the audit's reading set apart)
    console.log(`[${tag}] main thread: ${F.n1} holds over 1 s, ${F.n5} over 5 s, longest ${s1(F.max)}${F.max ? ` (in '${F.maxIn}')` : ''}; the audit's own reading: ${F.audit} over 1 s, longest ${s1(F.auditMax)}${F.auditMax ? ` (in '${F.auditIn}')` : ''}`);
    for (const l of W.slow) console.log(`[${tag}]   slow call: ${l}`);
    R.ok('page: its main thread never held for more than 10 s (a freeze an iPhone user would feel)', F.n10 === 0);
    R.ok('page: answered every call of the walk (none sat 2 minutes)', !W.stuck);
    const f = R.print();
    if (browser) within(browser.close(), 20000);
    return f;
  }
}

// ---------- v0.8.7 · links: every link's shape, then each external link fetched (counts per host only) ----------
// `--links`: unlock in Chromium at 1440×900, read every <a href> of the main view and of the detail panel of up to
// LA_LINK_POOLS pools (the panel holds the explorer and DEX links), then fetch each unique external link from here (HEAD,
// GET when HEAD is refused), politely: one host's links one after another, 600 ms apart, LA_LINK_CAP per host at most.
// PRIVACY: a link names a token or a pool the owner watches. Nothing of a URL is ever printed: only the host (from a fixed
// list of the hosts the page builds links to; any other host counts as "other host"), and per host the number of links
// found, checked, answering 2xx (and how many of those after a redirect), 404/410, refused by bot protection (403/429/503
// from a host behind one, or a Cloudflare challenge), and other answers (by status class or "network").
const LINK_HOSTS = ['etherscan.io', 'basescan.org', 'bscscan.com', 'arbiscan.io', 'app.uniswap.org', 'www.coingecko.com', 'coinmarketcap.com', 'github.com', 'pancakeswap.finance', 'aerodrome.finance', 'dexscreener.com', 'www.geckoterminal.com'];
const LINKS_OF = () => [...document.querySelectorAll('a[href]')].map((a) => {
  const h = a.getAttribute('href') || '', rel = (a.rel || '').split(/\s+/);
  if (h.startsWith('#')) return { t: 'anchor', ok: h.length > 1 && (!!document.getElementById(decodeURIComponent(h.slice(1))) || /^#p=/.test(h)) };
  let u; try { u = new URL(a.href); } catch (e) { return { t: 'bad' }; }
  if (u.origin === location.origin) return { t: 'same' };
  return { t: 'ext', href: u.href, host: u.hostname, cls: a.classList.contains('ext') || a.classList.contains('tkl') ? 'data' : 'app', https: u.protocol === 'https:', blank: a.target === '_blank', rel: rel.includes('noopener') && rel.includes('noreferrer') };
});
async function probeLink(u) {
  const UA = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 link-check', accept: 'text/html,*/*;q=0.8' };
  const one = async (method) => {
    const r = await fetch(u, { method, redirect: 'follow', headers: UA, signal: AbortSignal.timeout(15000) });
    const bot = !!(r.headers.get('cf-mitigated') || r.headers.get('cf-ray') || /cloudflare|akamai|ddos-guard/i.test(r.headers.get('server') || ''));
    if (method === 'GET') r.body?.cancel().catch(() => {});
    return { s: r.status, red: r.redirected, bot };
  };
  try {
    let a = await one('HEAD');
    if (a.s === 405 || a.s === 501 || a.s === 400 || a.s >= 403) { try { const b = await one('GET'); if (b.s < a.s || a.s === 405 || a.s === 501 || a.s === 400) a = b; } catch (e) { /* keep HEAD's answer */ } }
    if (a.s >= 200 && a.s < 300) return a.red ? 'okRedirect' : 'ok';
    if (a.s === 404 || a.s === 410) return 'notFound';
    if (a.s === 403 || a.s === 429 || (a.s === 503 && a.bot) || (a.bot && a.s >= 400)) return 'botBlocked';
    return `http${Math.floor(a.s / 100)}xx`;
  } catch (e) { return 'network'; }
}
async function linksProfile(wantBuild) {
  const R = recorder('links'), t0 = Date.now();
  const cap = Math.max(1, Math.min(200, +(process.env.LA_LINK_CAP || 60))), maxPools = Math.max(1, Math.min(400, +(process.env.LA_LINK_POOLS || 400)));
  const browser = await pw.chromium.launch();
  const all = [];
  let pools = 0, unlocked = false;
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await ctx.addInitScript(INIT);
    const page = await ctx.newPage();
    await page.goto(bust(PAGE_URL), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#lockscreen:not([hidden])', { timeout: 30000 });
    await page.fill('#pass', PASS); await page.click('#unlock-btn');
    await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
    await page.waitForFunction(() => { const b = document.querySelector('#best'); return b && b.children.length > 0; }, null, { timeout: 30000 });
    await sleep(800); unlocked = true;
    R.ok('links: BUILD matches the latest site commit', (await page.evaluate(() => (window.LPS && window.LPS.build) || null)) === wantBuild);
    all.push(...(await page.evaluate(LINKS_OF)));
    for (let k = 0; k < 3 && (await page.$('#all-more [data-act="more"]')); k++) { await page.click('#all-more [data-act="more"]').catch(() => {}); await sleep(600); }
    const n = Math.min(maxPools, await page.evaluate(() => document.querySelectorAll('#all-tbl tbody tr.row[data-act="detail"]').length));
    for (let i = 0; i < n; i++) {
      const ok = await page.evaluate((i) => { const r = document.querySelectorAll('#all-tbl tbody tr.row[data-act="detail"]')[i]; if (!r) return false; window.dispatchEvent(new WheelEvent('wheel')); r.click(); return true; }, i);
      if (!ok) break;
      await page.waitForSelector('#sheet:not([hidden])', { timeout: 5000 }).catch(() => {}); await sleep(250);
      all.push(...(await page.evaluate(LINKS_OF)).filter((l) => l.t === 'ext'));
      pools++;
      await page.keyboard.press('Escape'); await sleep(200);
    }
  } catch (e) { console.log(`[links] the walk stopped: ${errName(e)}`); }
  await browser.close().catch(() => {});
  R.ok('links: unlocked and read', unlocked && all.length > 0);
  const anchors = all.filter((l) => l.t === 'anchor'), ext = all.filter((l) => l.t === 'ext');
  const uniq = new Map(); for (const l of ext) if (!uniq.has(l.href)) uniq.set(l.href, l);
  const shapeBad = [...uniq.values()].filter((l) => !l.https || !l.blank || !l.rel).length;
  console.log(`[links] ${pools} pools' panels read; ${anchors.length} in-page anchors (${anchors.filter((a) => !a.ok).length} unresolved), ${uniq.size} unique external links (${shapeBad} not https + new tab + noopener noreferrer), ${all.filter((l) => l.t === 'bad').length} unparseable`);
  R.ok('links: every in-page anchor resolves', anchors.every((a) => a.ok));
  R.ok('links: every external link is https and opens a new tab with noopener noreferrer', shapeBad === 0);
  const byHost = new Map();
  for (const l of uniq.values()) { const h = LINK_HOSTS.includes(l.host) ? l.host : 'other host'; if (!byHost.has(h)) byHost.set(h, []); byHost.get(h).push(l); }
  const res = {};
  await Promise.all([...byHost].map(async ([h, list]) => {
    const c = res[h] = { found: list.length, checked: 0, ok: 0, okRedirect: 0, notFound: 0, botBlocked: 0, other: {} };
    if (h === 'other host') return; // never fetched: not a host the page builds links to
    for (const l of list.filter((x) => x.cls === 'data').slice(0, cap)) {
      const k = await probeLink(l.href); c.checked++;
      if (k in c && k !== 'other') c[k]++; else c.other[k] = (c.other[k] || 0) + 1;
      await sleep(600);
    }
  }));
  for (const [h, c] of Object.entries(res).sort()) {
    const oth = Object.entries(c.other).map(([k, v]) => `${k} ×${v}`).join(', ');
    console.log(`[links] ${h}: ${c.found} found, ${c.checked} checked · ok ${c.ok + c.okRedirect} (${c.okRedirect} after a redirect) · 404 ${c.notFound} · bot-blocked ${c.botBlocked} · other ${Object.values(c.other).reduce((a, b) => a + b, 0)}${oth ? ` (${oth})` : ''}`);
  }
  R.ok('links: no external link answers 404 or 410', Object.values(res).every((c) => c.notFound === 0));
  R.ok('links: no external link fails outright (5xx, network)', Object.values(res).every((c) => Object.keys(c.other).length === 0));
  console.log(`[links] timings: total ${secs(t0)}`);
  return R.print();
}

// ---------- main ----------
// anything unexpected prints its class name only: a raw message could carry page text
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, (e) => { console.log(`live audit: FAIL (stopped: ${errName(e)})`); process.exit(1); });
const t0 = Date.now();
if (!PASS) { console.log('FAIL the LOCK_PASSPHRASE secret is not set'); process.exit(1); }
const D = recorder('deploy');
const want = await waitDeploy(D);
let failed = D.print();
// LA_PHONE_BROWSER=chromium: a local fixture run on a machine without WebKit (never for the live page)
const PHONE_BROWSER = process.env.LA_PHONE_BROWSER && /^http:\/\/127\.0\.0\.1[:/]/.test(PAGE_URL) ? process.env.LA_PHONE_BROWSER : 'webkit';
const PROFILES = {
  phone: [`${PHONE_BROWSER} (iPhone 15)`, PHONE_BROWSER, (() => { const d = { ...pw.devices['iPhone 15'] }; delete d.defaultBrowserType; return d; })()],
  laptop: ['chromium (1440×900)', 'chromium', { viewport: { width: 1440, height: 900 } }],
};
if (args.includes('--links')) { failed += await linksProfile(want); console.log(`live audit (links): ${failed ? 'FAIL' : 'PASS'} (${failed} failed checks) in ${secs(t0)}`); process.exit(failed ? 1 : 0); }
for (const k of PROFILE === 'all' ? ['phone', 'laptop'] : [PROFILE]) {
  const [tag, type, o] = PROFILES[k];
  failed += await runProfile(tag, type, o, want);
}
console.log(`live audit: ${failed ? 'FAIL' : 'PASS'} (${failed} failed checks) in ${secs(t0)}`);
process.exit(failed ? 1 : 0);
