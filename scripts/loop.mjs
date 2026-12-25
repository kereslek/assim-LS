// The always-on loop (docs/handout.md "Keeping it always on"): one long Actions job runs a pass every
// SPACING seconds until a deadline; the workflow then dispatches its own successor (.github/workflows/loop.yml).
//
//   node scripts/loop.mjs --pass "<command>" [--mode live|rehearsal] [--by manual|self|watchdog|schedule]
//        [--spacing 360] [--deadline-min 320] [--max-passes N] [--pass-timeout-min 45] [--dry-run] [--no-restore]
//        [--list-file out/pools-ethereum.json --list-max-age-min 360 --list-timeout-min 90]
//        [--host server --pin <sha> --stop-file <path> --state-dir <dir> [--lease-wait-min 60]]
//   node scripts/loop.mjs rehearsal-pass       a dummy pass: a sealed made-up live.json through lib/store.mjs
//   node scripts/loop.mjs watchdog [--dry-run] [--stale-min 20]
//   node scripts/loop.mjs live-push            mirror the data branch as it stands to the Worker's /live (best-effort)
//
// - A failed pass never ends the loop; the process exits 1 only if every pass failed.
// - A pass that must rebuild the pool list (--list-file missing, or older than --list-max-age-min: the same test the
//   live pass command makes before it runs scripts/pools.mjs) gets --list-timeout-min instead of --pass-timeout-min.
//   The list takes about 35-55 minutes and is written only at its end, so under the plain pass limit a slow list was
//   stopped before it was written, and every later pass started it again from nothing (4-7 Dec 2026: 10 runs in a row
//   with no pass done). Each run's first pass always rebuilds it (a fresh runner has no list).
// - After each pass: the loop's health counters go into the sealed live.json (health.loop), then the sealed
//   files are published (--dry-run: checked, nothing pushed). Counters persist between runs inside that
//   sealed file: at start the data branch is restored (publish-data --restore) and they are read back.
// - Guests (lib/guests.mjs, docs/briefs/guest-access.md): after the restore, and before each publish, the keys step
//   reads the sealed requests in inbox/ and adds or removes guest slots (a removal rotates the data key). The first
//   run on this code creates the data key, only when the data branch was read and has no keys.json. A keys step that
//   fails stops that pass's publish: the data branch keeps its last good commit.
// - The archive API's tokens (lib/apiauth.mjs, docs/DATA.md "Archive API"): after the keys step (at the start, and each pass
//   whose keys step went through), live mode only, the hashes of the owner's and every live guest's token are synced to the
//   KV namespace assim-ls-auth (a removed or expired guest's hash goes at once). Only when something changed; never fails a
//   pass (one line: counts, or 'api auth: error <category>').
//     health.loop = { passes24h, ok24h, lastGapMin (longest gap between pass starts in the last 24 h),
//                     watchdogLast (ms of the last run the watchdog started), recent: [[t, ok 1|0]] }
// - The pass command's own output goes to the sealed log only (lib/quietlogs.mjs). The public log gets
//   pass/fail, counts, dates and timings as names and seconds.
// - out/loop/successor says whether the workflow should start the next run: "no" until the loop has run
//   for 30 minutes (a loop that crashes early must not chain runs), "yes" after that in live mode.
// - The primary lease (lib/lease.mjs, docs/DATA.md "Primary lease and live data mirror"; live mode on GitHub only): before
//   the restore and before each pass the run takes or renews the lease as 'github'. The server holding it ends the run green
//   ("server is primary: yes"; out/loop/standby = yes: no last publish, no successor); the server ready ends it after a pass
//   ("handed back to the server"); the Worker unread changes nothing (fail open). After each publish the data commit's
//   files go to the Worker's /live mirror (best-effort, counts only).
// - Server mode (--host server; tools/server/README.md, lib/serverloop.mjs): the loop as a systemd service on a server.
//   After each pass it notes ok/failed in <state-dir>/passes.log and ends the loop when --stop-file exists or loop/PIN on
//   the code branch (BRANCH) no longer names --pin (tools/server/run-loop.sh then starts the new code). In live mode it
//   holds the lease as 'server' and fails closed (serverLeaseKeeper): no lease of its own → no pass, no publish, exit 75
//   (run-loop.sh tries again); SIGTERM stops the running pass and releases the lease; the stop file releases it too.
//   `node scripts/loop.mjs server-check`: run-loop.sh --dry-run's read-only checks (the lock opens; a lease peek).
//   Without --host server nothing of this runs.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installSealedLogs } from '../lib/quietlogs.mjs';
import { isEnvelope, openLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { guestLine, guestStep, readInbox, removeInbox } from '../lib/guests.mjs';
import { authSync } from '../lib/apiauth.mjs';
import { publishData, restoreData, restoreKeysFile } from './publish-data.mjs';
import { STANDBY, gitRunner, leaseKeeper, mirrorLine, pushTree, serverPrimary } from '../lib/lease.mjs';
import { liveClient, liveWriteKey } from '../lib/livesig.mjs';
import { gitIn, leasePeekLine, serverBetween, serverLeaseKeeper } from '../lib/serverloop.mjs';

export const HOUR = 3600e3, DAY = 24 * HOUR, MIN = 60e3;
export const MARKER = 'out/loop/successor';
// out/loop/alarm: 'mismatch' when the passphrase opens no owner slot (the workflow raises the flag and the issue), 'ok' once it opens
export const ALARM = 'out/loop/alarm';
// tools/server/run-loop.sh runs a pass on a server only when the pinned code carries this line (--host server below)
export const SERVER_MODE = 1;
// ... and only when it carries the server's side of the lease (serverLease below): older code would run next to GitHub's loop
export const SERVER_LEASE = 1;
export const EXIT_NO_LEASE = 75;   // a server run that ended without a lease of its own: run-loop.sh tries again in a minute
const GRACE = 15 * MIN;              // a pass may run this far past the deadline before it is stopped
const HANDOVER_AFTER = 30 * MIN;     // a live loop asks for a successor only once it has run this long
const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const secs = (ms) => Math.round(ms / 1000);
const safeMsg = (e) => { const m = String(e?.message || ''); return /^(missing|bad|refusing|wrong|not a data file|[a-z]+\.json:)/.test(m) ? m : e?.code || e?.name || 'Error'; };

// ---- health counters (pure) ------------------------------------------------------------------------
// state = { recent: [[t, 1|0]] sorted, watchdogLast: ms|null }; recent keeps the last 24 h plus the one
// pass before them (so the first gap of the window is known).
export function seedState(loop) {
  const recent = Array.isArray(loop?.recent)
    ? loop.recent.filter((x) => Array.isArray(x) && isNum(x[0]) && x[0] > 0 && (x[1] === 0 || x[1] === 1)).map(([t, ok]) => [t, ok]).sort((a, b) => a[0] - b[0])
    : [];
  return { recent, watchdogLast: isNum(loop?.watchdogLast) ? loop.watchdogLast : null };
}

function keep24(recent, now) {
  const i = recent.findIndex(([t]) => t >= now - DAY);
  if (i < 0) return recent.slice(-1);
  return recent.slice(Math.max(0, i - 1));
}

export function recordPass(state, { t, ok }, now = t) {
  const recent = [...state.recent.filter(([x]) => x !== t), [t, ok ? 1 : 0]].sort((a, b) => a[0] - b[0]);
  return { ...state, recent: keep24(recent, now) };
}

export const markPass = (state, t, ok) => ({ ...state, recent: state.recent.map(([x, o]) => [x, x === t ? (ok ? 1 : 0) : o]) });

export function healthOf(state, now) {
  const recent = state.recent.filter(([t]) => t <= now);
  const in24 = recent.filter(([t]) => t >= now - DAY);
  let gap = null;
  for (let i = 1; i < recent.length; i++) if (recent[i][0] >= now - DAY) gap = Math.max(gap ?? 0, recent[i][0] - recent[i - 1][0]);
  return {
    passes24h: in24.length,
    ok24h: in24.filter(([, ok]) => ok === 1).length,
    lastGapMin: gap == null ? null : Math.round(gap / 6e3) / 10,
    watchdogLast: state.watchdogLast,
  };
}

// Put the counters into the sealed live.json this pass left (its t is kept: a failed pass doesn't make
// stale data look fresh). Returns 'ok', 'missing' (no live.json yet) or 'unreadable'.
export function injectHealth(store, state, { now, next = null, sealedLog = null }) {
  let live;
  try { live = store.get('live.json'); } catch { return 'unreadable'; }
  if (!live) return 'missing';
  const health = { ...(live.health || {}), loop: { ...healthOf(state, now), recent: state.recent } };
  if (health.sealedLog == null && sealedLog) health.sealedLog = sealedLog;
  store.put('live.json', { ...live, next: live.next ?? next, health });
  return 'ok';
}

// ---- the loop ----------------------------------------------------------------------------------------
// deps: { say, now, sleep, runPass, publish, restore, store, marker, sealedLog, guests? }
// guests(phase, ctx): the keys step; phase 'start' (ctx: { remoteRead, remoteKeys }) may migrate, 'pass' never does.
// apiAuth(phase): the archive API's token hashes after the keys step (async; never fails a pass: a throw is one line).
export async function runLoop({ passCmd, mode = 'rehearsal', by = 'manual', spacing = 360, deadlineMs = 320 * MIN, maxPasses = null,
  passTimeoutMs = 45 * MIN, listTimeoutMs = null, dryRun = true, restore = true }, deps) {
  const { say, now, sleep, runPass, publish, store, marker } = deps;
  const t0 = now(), timing = { restore: 0, pass: 0, health: 0, publish: 0, rest: 0 };
  marker('no');
  if (!passCmd || !String(passCmd).trim()) {
    say('loop: no pass command (the live pass is not wired yet): nothing to run, no successor');
    return { passes: 0, ok: 0, exitCode: 0, refused: true, health: null };
  }
  // the primary lease (deps.lease: lib/lease.mjs leaseKeeper): before the restore, the keys step and the token sync
  if (deps.lease && (await deps.lease.before({ passesDone: 0 })) === 'stop') {
    marker('no');
    return { passes: 0, ok: 0, exitCode: 0, refused: true, standby: deps.lease.stop, health: null };
  }
  let restored = null;
  if (restore) {
    const r0 = now();
    try { restored = deps.restore() || null; } catch (e) { say(`restore failed: ${safeMsg(e)}`); }
    timing.restore += now() - r0;
  }
  if (deps.guests) {
    try { deps.guests('start', { remoteRead: !!restored && restored.present !== undefined, remoteKeys: !!restored?.keys }); }
    catch (e) { say(`guests: keys step failed (${safeMsg(e)})`); }
  }
  if (deps.apiAuth) { try { await deps.apiAuth('start'); } catch { say('api auth: error internal'); } }
  let prev = null;
  try { prev = store.get('live.json'); } catch { say('restore: live.json does not open with this lock; counters start empty'); }
  let state = seedState(prev?.health?.loop);
  if (by === 'watchdog' || by === 'cf-watchdog') state = { ...state, watchdogLast: t0 };
  const restored24 = healthOf(state, t0).passes24h;
  say(`loop: mode ${mode}, started by ${by}; a pass every ${spacing}s${maxPasses ? `, at most ${maxPasses} passes` : ''}; counters restored: ${restored24} passes in the last 24 h`);
  const deadline = t0 + deadlineMs, minRest = Math.min(60, spacing / 2) * 1000;
  let i = 0, ok = 0, reachedEnd = false, stopped = null;
  for (;;) {
    if (now() >= deadline) { reachedEnd = true; break; }
    if (maxPasses != null && i >= maxPasses) break;
    if (deps.lease && i > 0 && (await deps.lease.before({ passesDone: i })) === 'stop') { marker('no'); break; }
    i++;
    const s = now();
    let r;
    let list = false;
    if (isNum(listTimeoutMs) && deps.needsList) { try { list = deps.needsList() === true; } catch { list = true; } }
    const limit = list ? Math.max(passTimeoutMs, listTimeoutMs) : passTimeoutMs;
    try { r = await runPass(passCmd, { pass: i, mode, timeoutMs: Math.max(MIN, Math.min(limit, deadline + GRACE - s)) }); } catch { r = { ok: false, code: null, timedOut: false }; }
    const a = now() - s;
    state = recordPass(state, { t: s, ok: r.ok }, now());
    const h0 = now();
    const inj = injectHealth(store, state, { now: now(), next: s + spacing * 1000, sealedLog: deps.sealedLog?.() });
    let keysOk = true;
    if (deps.guests) {
      try { deps.guests('pass'); } catch (e) { keysOk = false; say(`guests: keys step failed (${safeMsg(e)}); this pass is not published`); }
    }
    if (keysOk && deps.apiAuth) { try { await deps.apiAuth('pass'); } catch { say('api auth: error internal'); } }
    const b = now() - h0, p0 = now();
    let pubOk = keysOk;
    if (keysOk) try { publish({ dryRun }); } catch (e) { pubOk = false; say(`publish failed: ${safeMsg(e)}`); }
    // done requests' files leave inbox/ only once the step that did them is published (a lost pass applies them again)
    if (pubOk && !dryRun && deps.inboxClean) try { deps.inboxClean(); } catch (e) { say(`inbox: done files not removed (${safeMsg(e)})`); }
    const c = now() - p0;
    if (!pubOk && r.ok) state = markPass(state, s, false);
    const passOk = r.ok && pubOk;
    if (passOk) ok++;
    timing.pass += a; timing.health += b; timing.publish += c;
    say(`pass ${i}: ${passOk ? 'ok' : 'FAILED'}${r.timedOut ? ' (stopped at its time limit)' : ''}${list ? ` (builds the pool list: ${secs(limit) / 60} min limit)` : ''}${inj === 'ok' ? '' : ` (counters not written: live.json ${inj})`} · pass ${secs(a)}s, health ${secs(b)}s, publish ${secs(c)}s`);
    if (mode === 'live' && now() - t0 >= HANDOVER_AFTER) marker('yes');
    // server mode only (deps.between): note the pass; a stop file or a new PIN ends the loop here
    if (deps.between) {
      try { stopped = deps.between({ pass: i, ok: passOk, t: s }) || null; } catch { stopped = null; }
      if (stopped) { say(`loop: stopping after pass ${i} (${stopped})`); break; }
    }
    if (maxPasses != null && i >= maxPasses) break;
    const rest = Math.max(minRest, spacing * 1000 - (now() - s));
    if (now() + rest >= deadline) { reachedEnd = true; break; }
    await sleep(rest);
    timing.rest += rest;
  }
  if (mode === 'live' && reachedEnd) marker('yes');
  const h = healthOf(state, now());
  const wd = h.watchdogLast ? new Date(h.watchdogLast).toISOString().slice(0, 16) + 'Z' : 'none';
  say(`loop: ${i} passes, ${ok} ok, ${i - ok} failed; counters: ${h.passes24h} passes in 24 h (${restored24} restored), ${h.ok24h} ok, longest gap ${h.lastGapMin ?? '—'} min, watchdog last ${wd}`);
  say(`timings: ${Object.entries(timing).map(([k, v]) => `${k} ${secs(v)}s`).join(', ')}`);
  return { passes: i, ok, restored24, health: h, state, exitCode: ok > 0 ? 0 : 1, refused: false, stopped };
}

// ---- real dependencies -------------------------------------------------------------------------------
// The pass runs as a child process; its output goes to the sealed log line by line (stdout as log lines,
// stderr as warnings, so their first words become the public error categories).
const RUNNING = new Set(); // the process groups of the passes running now (server mode stops them on SIGTERM)
export function runPassCommand(cmd, { pass, mode, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('bash', ['-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, LOOP_PASS: String(pass), LOOP_MODE: mode } });
    } catch { resolve({ ok: false, code: null, timedOut: false }); return; }
    RUNNING.add(child.pid);
    child.on('exit', () => RUNNING.delete(child.pid));
    const pipe = (stream, out) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { out(buf.slice(0, k)); buf = buf.slice(k + 1); } });
      stream.on('end', () => { if (buf) out(buf); });
    };
    pipe(child.stdout, (l) => console.log(l));
    pipe(child.stderr, (l) => console.warn(l));
    let timedOut = false;
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 10000).unref(); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, code: null, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0 && !timedOut, code, timedOut }); });
  });
}

// Whether the next pass rebuilds the pool list: the file is missing, unreadable or older than maxAgeMs (the live pass
// command's own test, which also catches the scan setting the file's time back to 1970 when the watch list changed).
export function listIsStale(file, maxAgeMs, now = Date.now()) {
  try { return now - fs.statSync(file).mtimeMs > maxAgeMs; } catch { return true; }
}

function writeMarker(value) {
  fs.mkdirSync(path.dirname(MARKER), { recursive: true });
  fs.writeFileSync(MARKER, value + '\n');
}

function writeAlarm(value) {
  try { fs.mkdirSync(path.dirname(ALARM), { recursive: true }); fs.writeFileSync(ALARM, value + '\n'); } catch { /* the alarm step reads nothing: no change */ }
}

// The dummy pass for rehearsals: a sealed live.json with no pools. REHEARSAL_FAIL_PASS=n plants a failure.
export function rehearsalPass({ env = process.env, store = null, t = Date.now() } = {}) {
  const n = Number(env.LOOP_PASS || 0), fail = Number(env.REHEARSAL_FAIL_PASS || 0);
  if (fail > 0 && n === fail) { console.log(`rehearsal pass ${n}: planted failure`); return 1; }
  const st = store || openStore({ env });
  st.put('live.json', {
    v: 1, t, phase: 0, build: 'rehearsal', rehearsal: true, next: null, ticket: null, stopLoss: null,
    windows: ['24h', '7d', '30d'], defaultWindow: '30d', gemAt: null, chains: [],
    health: { loop: null, checks: [], sealedLog: null }, bench: null, pools: [],
  });
  console.log(`rehearsal pass ${n}: sealed a made-up live.json with no pools`);
  return 0;
}

// ---- the watchdog --------------------------------------------------------------------------------------
// live: 'present' (with t), 'missing' (no file on the data branch) or 'unread' (the read failed: don't act on it).
export function watchdogDecision({ active, live, t = null, now, staleMin = 20 }) {
  const ageMin = live === 'present' && isNum(t) ? Math.round((now - t) / 6e3) / 10 : null;
  const stale = live === 'missing' ? true : live === 'present' ? ageMin == null || ageMin > staleMin : null;
  return { ageMin, stale, dispatch: active === 0 && stale === true };
}

const ghCall = (args) => spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

// lease: async () => the lease's peek (lib/livesig.mjs) or null; a live lease held by the server means nothing to do.
export async function watchdog({ dryRun = true, staleMin = 20, repo, branch, gh = ghCall, say = console.log, now = Date.now(), lease = null }) {
  if (lease) {
    let L = null;
    try { L = await lease(); } catch { L = null; }
    if (serverPrimary(L)) { say('watchdog: the lease is held by the server: server is primary; nothing to do'); return { stale: null, dispatch: false, dispatched: false, primary: 'server' }; }
    say(`watchdog: lease ${L ? (L.live ? 'held by the GitHub loop' : 'free') : 'unread'}`);
    // the scans' main clock (the Worker's cron, worker/api.mjs scheduled): when it last looked, what came of it, its last start
    const C = L?.cron, ago = (t) => (isNum(t) && t > 0 ? `${Math.round((now - t) / 60e3)} min ago` : 'never');
    if (C) say(`watchdog: the Worker's clock last looked ${ago(C.at)}, outcome: ${/^[a-z ]{1,16}$/.test(String(C.word)) ? C.word : 'none'}; last claimed a start ${ago(C.dispatched_ms)}`);
  }
  let active = null;
  const runs = gh(['api', `repos/${repo}/actions/workflows/loop.yml/runs?per_page=30`]);
  try { if (runs.status === 0) active = JSON.parse(runs.stdout).workflow_runs.filter((r) => ACTIVE.has(r.status)).length; } catch { active = null; }
  let live = 'unread', t = null;
  const f = gh(['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${repo}/contents/live.json?ref=data`]);
  if (f.status === 0) {
    try { const env = JSON.parse(f.stdout); if (isEnvelope(env)) { live = 'present'; t = env.t; } } catch { live = 'unread'; }
  } else if (/HTTP 404|Not Found/.test(String(f.stderr))) live = 'missing';
  const d = watchdogDecision({ active, live, t, now, staleMin });
  say(`watchdog: loop runs queued or in progress ${active ?? 'unread'}; live.json on the data branch ${live}${d.ageMin != null ? `, ${d.ageMin} min old` : ''}; stale (over ${staleMin} min): ${d.stale == null ? 'unread' : d.stale ? 'yes' : 'no'}`);
  say(`watchdog: would dispatch the loop: ${d.dispatch ? 'yes' : 'no'}${dryRun ? ' (dry run: nothing dispatched)' : ''}`);
  if (d.dispatch && !dryRun) {
    const r = gh(['workflow', 'run', 'loop.yml', '--repo', repo, '--ref', branch, '-f', 'mode=live', '-f', 'by=watchdog']);
    say(`watchdog: dispatched: ${r.status === 0 ? 'yes' : 'no (dispatch failed)'}`);
    return { ...d, dispatched: r.status === 0 };
  }
  return { ...d, dispatched: false };
}

// ---- server mode (--host server; lib/serverloop.mjs) -------------------------------------------------------
// The options of serverBetween from the command line: the pinned commit, the code branch (BRANCH), the stop file and
// the state folder. A --pin that is not a full SHA is ignored (no PIN check; the stop file still works).
export function serverOpts(arg, env = process.env) {
  const pin = String(arg('--pin', '') || '').trim();
  return {
    pin: /^[0-9a-f]{40}$/.test(pin) ? pin : null, branch: env.BRANCH || null,
    stopFile: arg('--stop-file', '') || null, stateDir: arg('--state-dir', '') || null, git: gitIn('.'),
  };
}

// The server's keeper (live mode): a lease client from LIVE_API and the vault's write key, the live mirror through
// lib/lease.mjs; no client (no LIVE_API) means no lease, so no pass (fail closed).
function serverLease(keys, { say, stateDir, waitMaxMs }) {
  let client = null;
  try { client = liveClient({ base: process.env.LIVE_API, key: liveWriteKey(keys) }); } catch { client = null; }
  return serverLeaseKeeper({ client, say, stateDir, push: pushTree, line: mirrorLine, git: gitRunner('.'), ...(Number.isFinite(waitMaxMs) && waitMaxMs >= 0 ? { waitMaxMs } : {}) });
}
// systemctl stop (run-loop.sh passes the SIGTERM on): the running pass is stopped and nothing more is published, the
// lease released (15 s at most), then exit 143 (the sealed log is written on exit).
function onServerStop({ lease, say }) {
  process.once('SIGTERM', async () => {
    say('loop: stop asked (SIGTERM): the running pass is stopped and not published');
    const freed = lease?.release ? lease.release() : null; // marks the lease closing at once: no publish, no renew from here
    for (const pid of RUNNING) { try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ } }
    if (freed) { try { await Promise.race([freed, new Promise((r) => setTimeout(r, 15000))]); } catch { /* it runs out by itself */ } }
    process.exit(143);
  });
}
// node scripts/loop.mjs server-check: tools/server/run-loop.sh --dry-run's read-only checks: the passphrase opens the lock,
// LIVE_API and the write key are there, and who holds the lease (a peek). yes/no, holders and minutes only.
async function serverCheck(env = process.env) {
  try { restoreKeysFile(); } catch { /* the lock's own check decides */ }
  let keys;
  try { keys = openLock({ env }).keys; } catch (e) { console.log(`server check: the passphrase opens the lock: no (${safeMsg(e)})`); process.exitCode = 1; return; }
  console.log('server check: the passphrase opens the lock: yes');
  let client = null;
  try { client = liveClient({ base: env.LIVE_API, key: liveWriteKey(keys) }); } catch { client = null; }
  if (!client) { console.log(`server check: lease client: no (LIVE_API ${env.LIVE_API ? 'not an https URL' : 'missing'})`); process.exitCode = 1; return; }
  let L = null;
  try { L = await client.lease('peek', 'server'); } catch { L = null; }
  console.log(`server check: ${leasePeekLine(L)}`);
  if (!L) process.exitCode = 1;
}

// ---- the live mirror and the lease from the environment ----------------------------------------------------------
function writeStandby(value) {
  fs.mkdirSync(path.dirname(STANDBY), { recursive: true });
  fs.writeFileSync(STANDBY, value + '\n');
}
// A lease client from LIVE_API and the vault (LOCK_PASSPHRASE, with the data branch's keys.json), or null. Never prints a key.
function liveClientFromEnv(env = process.env) {
  if (!env.LIVE_API || !env.LOCK_PASSPHRASE) return null;
  try { restoreKeysFile(); } catch { /* the lock's own check decides */ }
  try { return liveClient({ base: env.LIVE_API, key: liveWriteKey(openLock({ env }).keys) }); } catch { return null; }
}
// node scripts/loop.mjs live-push: the data branch as it stands, mirrored to /live (the workflow's last publish step). Never fails.
async function livePush() {
  const client = liveClientFromEnv();
  if (!client) { console.log('live mirror: skipped (no LIVE_API, no passphrase, or the lock did not open)'); return; }
  const git = gitRunner('.');
  if (git(['fetch', '--quiet', '--no-tags', 'origin', '+refs/heads/data:refs/lps/live-push']) === null) { console.log('live mirror: the data branch was not read (nothing sent)'); return; }
  let c;
  try { c = await pushTree({ client, git, ref: 'refs/lps/live-push' }); } catch { c = { sent: 0, same: 0, older: 0, failed: 1, unread: false }; }
  console.log(mirrorLine(c));
}

// ---- command line ----------------------------------------------------------------------------------------
async function main(argv) {
  const arg = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
  const num = (name, envName, dflt) => { const v = Number(arg(name, process.env[envName] ?? dflt)); return Number.isFinite(v) && v > 0 ? v : dflt; };
  if (argv[0] === 'rehearsal-pass') { process.exitCode = rehearsalPass(); return; }
  if (argv[0] === 'watchdog') {
    const repo = process.env.GITHUB_REPOSITORY, branch = process.env.BRANCH || 'claude/ecstatic-dirac-wkrqja';
    if (!repo) { console.log('watchdog: GITHUB_REPOSITORY is not set'); process.exitCode = 1; return; }
    const client = liveClientFromEnv();
    await watchdog({ dryRun: argv.includes('--dry-run'), staleMin: num('--stale-min', 'STALE_MIN', 20), repo, branch, lease: client ? () => client.lease('peek', 'github') : null });
    return;
  }
  if (argv[0] === 'live-push') { await livePush(); return; }
  if (argv[0] === 'server-check') { await serverCheck(); return; }
  // key slots: keys.json is readable, so it comes first; the passphrase must then open one of its owner slots
  try { restoreKeysFile(); } catch (e) { console.log(`loop: keys file not read (${safeMsg(e)}); the lock's own check decides`); }
  let keys;
  try { keys = openLock().keys; } catch (e) {
    console.log(`loop: ${safeMsg(e)}`);
    if (/^wrong passphrase/.test(String(e?.message))) writeAlarm('mismatch'); // nothing was opened or sealed; the workflow raises the alarm
    process.exitCode = 1; return;
  }
  writeAlarm('ok');
  const { publicLog: say, stats } = installSealedLogs({ keys });
  const store = openStore({ keys });
  const mode = arg('--mode', 'rehearsal') === 'live' ? 'live' : 'rehearsal';
  const dryRun = mode !== 'live' || argv.includes('--dry-run');
  const listFile = arg('--list-file', '') || null;
  const server = arg('--host', '') === 'server' ? serverOpts(arg) : null;
  const doneFiles = new Set(); // inbox files whose requests were applied or refused: removed after the next publish
  const auth = { state: {}, last: null }; // the archive API's token sync: what this process last synced, and its last line
  // the primary lease and the live mirror: live mode on GitHub only (a rehearsal or a dry run never takes it; --host server
  // runs the server's side, tools/server/)
  let lease = null;
  if (!dryRun && arg('--host', '') !== 'server') {
    let client = null;
    try { client = liveClient({ base: process.env.LIVE_API, key: liveWriteKey(keys) }); } catch { client = null; }
    lease = leaseKeeper({ client, say, standby: writeStandby });
  }
  // the server's side (--host server, live mode; lib/serverloop.mjs): fails closed; SIGTERM stops the pass and releases it
  if (!dryRun && server) lease = serverLease(keys, { say, stateDir: server.stateDir, waitMaxMs: argv.includes('--lease-wait-min') ? Number(arg('--lease-wait-min', '60')) * MIN : null });
  if (server) onServerStop({ lease, say });
  const res = await runLoop({
    passCmd: arg('--pass', ''), mode, by: arg('--by', 'manual'), dryRun, restore: !argv.includes('--no-restore'),
    spacing: num('--spacing', 'SPACING', 360), deadlineMs: num('--deadline-min', 'DEADLINE_MIN', 320) * MIN,
    maxPasses: argv.includes('--max-passes') ? num('--max-passes', '', 3) : null, passTimeoutMs: num('--pass-timeout-min', 'PASS_TIMEOUT_MIN', 45) * MIN,
    listTimeoutMs: listFile ? num('--list-timeout-min', 'LIST_TIMEOUT_MIN', 90) * MIN : null,
  }, {
    needsList: listFile ? () => listIsStale(listFile, num('--list-max-age-min', 'LIST_MAX_AGE_MIN', 360) * MIN) : null,
    say, store, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), runPass: runPassCommand, marker: writeMarker,
    publish: ({ dryRun: d }) => {
      if (lease?.lost) throw new Error('refusing: the lease went to the server during this pass');
      const pr = publishData({ dryRun: d, say, ownKeys: true });
      if (!d) lease?.mirror(pr?.commit);
      return pr;
    },
    restore: () => restoreData({ say }), lease,
    sealedLog: () => ({ lines: stats().lines, errors: stats().errors, categories: stats().categories }),
    between: server ? ({ ok: passOk, t }) => serverBetween({ ok: passOk, t, ...server }) : null,
    guests: (phase, ctx = {}) => {
      const inbox = readInbox({ branch: process.env.BRANCH });
      const r = guestStep({ keys, requests: inbox.envs, allowMigrate: phase === 'start' && !!ctx.remoteRead && !ctx.remoteKeys });
      for (const k of r.handled || []) if (inbox.names?.[k]) doneFiles.add(inbox.names[k]);
      if (phase === 'start' || r.wrote || r.refused || r.bad || r.skipped === 'guests file unread') say(guestLine(r, inbox));
    },
    // live mode only: a rehearsal never writes the token hashes. A line at the start, on a change, and on a new error
    apiAuth: dryRun ? null : async (phase) => {
      const r = await authSync({ keys, store, state: auth.state });
      if (r.line && (phase === 'start' || r.changed || (r.error && r.line !== auth.last))) say(r.line);
      if (r.line) auth.last = r.line;
    },
    inboxClean: () => {
      if (!doneFiles.size) return;
      const r = removeInbox({ branch: process.env.BRANCH, paths: [...doneFiles] });
      for (const f of r.gone) doneFiles.delete(f);
      say(r.pushed ? `inbox: ${r.removed} done request files removed (one commit)` : `inbox: done request files removed: ${r.gone.length ? 'none left' : 'no (push failed; next pass)'}`);
    },
  });
  if (lease) {
    await lease.end();
    if (lease.stop) res.exitCode = 0; // the server is primary, or the run handed back: green
    if (server && lease.stop) res.exitCode = EXIT_NO_LEASE; // on the server: no lease of its own (run-loop.sh tries again)
    if (server && res.stopped === 'stop file') await lease.release(); // a pause by hand: free it for the GitHub loop at once
  }
  if (mode === 'rehearsal' && !res.refused) {
    let back = null;
    try { back = store.get('live.json')?.health?.loop ?? null; } catch { back = null; }
    const right = !!back && back.passes24h === res.restored24 + res.passes && back.ok24h <= back.passes24h &&
      back.passes24h - back.ok24h >= res.passes - res.ok && back.passes24h === res.health.passes24h && back.ok24h === res.health.ok24h;
    say(`rehearsal: counters read back from the sealed live.json: ${back ? `${back.passes24h} passes, ${back.ok24h} ok, longest gap ${back.lastGapMin ?? '—'} min` : 'none'}; right: ${right ? 'yes' : 'no'}`);
    if (!right) res.exitCode = 1;
  }
  if (process.env.GITHUB_STEP_SUMMARY && !res.refused) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### loop (${mode})\n\n${res.passes} passes, ${res.ok} ok; ${res.health.passes24h} passes in the last 24 h, ${res.health.ok24h} ok; longest gap ${res.health.lastGapMin ?? '—'} min\n`);
    } catch { /* the summary is a nicety */ }
  }
  process.exitCode = res.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
