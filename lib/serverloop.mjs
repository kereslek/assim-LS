// Server mode of the always-on loop (scripts/loop.mjs --host server; tools/server/README.md): the loop runs as a
// systemd service on a rented server (tools/server/run-loop.sh) instead of chained GitHub Actions jobs. Only that mode
// calls anything here; the Actions loop is unchanged without the flag.
//
// Between passes (after each pass is published) serverBetween():
//   - appends the pass to <stateDir>/passes.log ("<ms> ok|failed", the last 24 h only) for tools/server/status.sh;
//   - ends the loop when the stop file exists (--stop-file: an operator's graceful stop), or when loop/PIN on the code
//     branch names another commit than the one running (--pin): run-loop.sh then checks the new commit out, runs its unit
//     tests and starts again, as each Actions job reads the PIN when it starts. A PIN that can't be read (GitHub
//     unreachable, a bad file) never stops the loop: it goes on with the code it has.
// The server's side of the primary lease (docs/DATA.md "Primary lease and live data mirror"), serverLeaseKeeper(): the same
// shape as lib/lease.mjs leaseKeeper (before / lost / mirror / end / stop), so runLoop drives both alike, but the server
// is the primary and fails CLOSED:
//   - the start of a run: `take` as 'server' (15 min); while the GitHub loop holds it: `ready` at once and every 5 minutes,
//     `take` every minute (GitHub's loop hands back after its next pass); unread (no LIVE_API, no write key, the Worker
//     down): `take` every minute, no pass; after 60 minutes the run ends (exit 75) and the service starts again
//   - before each later pass a `renew`; a background `renew` every 5 minutes covers a long pass; the lease counts as ours
//     only while a granted answer's expiry (minus 2 minutes) has not passed, so a pass is never published without it
//   - GitHub's loop holding it (a refused renew) → that pass is not published and the run ends (exit 75: wait for it back)
//   - after each publish the data commit's files are PUT to /live (push: lib/lease.mjs pushTree, given by scripts/loop.mjs;
//     best-effort; without it nothing is mirrored)
//   - release() on a planned stop (SIGTERM, the stop file); a run that ends for a restart keeps it (15 minutes cover it)
//   - each answer is noted in <stateDir>/lease (key=value: t, holder, live, ours, left_min) for status.sh and the backups
// Nothing private is written or returned: times, ok/failed, holders, reason words.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const PIN_REF = 'refs/lps/pin-head';
export const PASSES_LOG = 'passes.log';
const DAY = 24 * 3600e3;
const SHA = /^[0-9a-f]{40}$/;

export const gitIn = (repo = '.') => (args) => {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 24, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 ? r.stdout : null;
};

// loop/PIN at the tip of the code branch: a full commit SHA, or null when it can't be read (no fetch, no file, not a SHA).
export function branchPin({ branch, git, remote = 'origin' }) {
  if (!branch || !/^[\w./-]+$/.test(branch)) return null;
  if (git(['fetch', '--quiet', '--no-tags', '--depth=1', remote, `+refs/heads/${branch}:${PIN_REF}`]) === null) return null;
  const text = git(['show', `${PIN_REF}:loop/PIN`]);
  const sha = text == null ? '' : String(text).trim();
  return SHA.test(sha) ? sha : null;
}

// Keep the last 24 h of passes in the log (one line each: "<ms> ok|failed"); junk lines are dropped.
export function notePass(file, { t, ok }, now = t) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { lines = []; }
  const keep = lines.filter((l) => { const m = /^(\d{12,14}) (ok|failed)$/.exec(l); return m && Number(m[1]) > now - DAY; });
  keep.push(`${Math.round(t)} ${ok ? 'ok' : 'failed'}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, keep.join('\n') + '\n');
  fs.renameSync(tmp, file);
  return keep.length;
}

// After a pass: note it, then whether to stop. Returns null (go on) or the reason: 'stop file' or 'new code pinned'.
export function serverBetween({ ok, t, now = Date.now(), pin = null, branch = null, stopFile = null, stateDir = null, git = gitIn('.'), exists = fs.existsSync }) {
  if (stateDir) { try { notePass(path.join(stateDir, PASSES_LOG), { t: t ?? now, ok }, now); } catch { /* status.sh shows what it has */ } }
  if (stopFile && exists(stopFile)) return 'stop file';
  if (pin && SHA.test(pin)) {
    const head = branchPin({ branch, git });
    if (head && head !== pin) return 'new code pinned';
  }
  return null;
}

// ---- the server's side of the lease ----------------------------------------------------------------------------------
export const SERVER_TTL_MIN = 15;
export const SERVER_BEAT_MS = 5 * 60e3;     // the background renew
export const READY_EVERY_MS = 5 * 60e3;     // 'ready' while the GitHub loop holds it
export const TAKE_EVERY_MS = 60e3;          // 'take' while waiting
export const WAIT_MAX_MS = 60 * 60e3;       // then the run ends and the service starts again (a new PIN is read meanwhile)
export const SAY_EVERY_MS = 15 * 60e3;      // a "still waiting" line
export const MARGIN_MS = 2 * 60e3;          // a lease counts as ours only while more than this is left on it
export const LEASE_NOTE = 'lease';

// One lease answer (lib/livesig.mjs liveClient().lease) as the server reads it.
export function leaseView(L) {
  if (!L || typeof L !== 'object' || typeof L.ok !== 'boolean' || typeof L.holder !== 'string' || !Number.isFinite(L.now)) return { read: false, ours: false, github: false };
  const live = L.live === true;
  const ours = L.ok && L.holder === 'server' && live && Number.isFinite(L.expires_ms) && L.expires_ms > L.now;
  return { read: true, ours, github: live && L.holder === 'github', live, holder: live ? L.holder : '', leftMs: live && Number.isFinite(L.expires_ms) ? L.expires_ms - L.now : 0 };
}

// The note for status.sh and dispatch-backup.sh: key=value lines, written whole (a temp file renamed).
export function writeLeaseNote(file, v, t) {
  const text = `t=${Math.round(t)}\nholder=${v.read ? v.holder || 'free' : 'unread'}\nlive=${v.live ? 'yes' : 'no'}\nours=${v.ours ? 'yes' : 'no'}\nleft_min=${v.read && v.live ? Math.max(0, Math.round(v.leftMs / 60e3)) : ''}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

const realEvery = (fn, ms) => { const h = setInterval(fn, ms); h.unref?.(); return () => clearInterval(h); };
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// client: liveClient(..) or null. stateDir: where the lease note goes (null: none). push, line, git: the live mirror
// (lib/lease.mjs pushTree and mirrorLine, its git runner); without push nothing is mirrored. The rest are for tests.
export function serverLeaseKeeper({ client, say = () => {}, push = null, line = null, git = null, stateDir = null, now = Date.now, sleep = realSleep, every = realEvery,
  ttlMin = SERVER_TTL_MIN, beatMs = SERVER_BEAT_MS, readyMs = READY_EVERY_MS, takeMs = TAKE_EVERY_MS, waitMaxMs = WAIT_MAX_MS, sayMs = SAY_EVERY_MS } = {}) {
  const k = { stop: null, state: null, until: 0, taken: false, closing: false, pushes: 0, sentTotal: 0, failedTotal: 0, pending: Promise.resolve(), pushed: new Map() };
  let cancel = null, beating = false;
  // lost: the GitHub loop took it, a stop is releasing it, or no granted answer covers this moment any more (runLoop's
  // publish refuses then)
  Object.defineProperty(k, 'lost', { enumerable: true, get: () => k.taken || k.closing || now() >= k.until });
  const tell = (state, line) => { if (k.state !== state) say(line); k.state = state; };
  const ask = async (op) => { try { return await client.lease(op, 'server', op === 'take' || op === 'renew' ? ttlMin : null); } catch { return null; } };
  const read = (L) => {
    const v = leaseView(L), t = now();
    if (v.ours) k.until = t + v.leftMs - MARGIN_MS;
    else if (v.github) { k.taken = true; k.until = 0; }
    if (stateDir) { try { writeLeaseNote(path.join(stateDir, LEASE_NOTE), v, t); } catch { /* status.sh shows what it has */ } }
    return v;
  };
  const quiet = () => { if (cancel) { cancel(); cancel = null; } };
  const beat = () => {
    if (cancel || !client) return;
    cancel = every(async () => {
      if (beating) return;
      beating = true;
      try { read(await ask('renew')); } finally { beating = false; }
    }, beatMs);
  };
  const halt = (why, line) => { quiet(); k.stop = why; say(line); return 'stop'; };
  const mins = (ms) => Math.round(ms / 60e3);
  // 'run' or 'stop' (k.stop: 'unread' | 'github' | 'lost')
  k.before = async ({ passesDone = 0 } = {}) => {
    try { await k.pending; } catch { /* a push never stops a pass */ }
    if (k.closing) return halt('stopped', 'lease: released for a stop; no more passes');
    if (!client) return halt('unread', 'lease: unread (no LIVE_API or no write key): no pass runs on the server without its own lease');
    if (k.taken) return halt('lost', 'lease: taken by the GitHub loop during the last pass (not published); the server waits for it back');
    if (passesDone > 0) {
      const v = read(await ask('renew'));
      if (v.ours) { tell('held', `lease: held by this server (${ttlMin} min, renewed before each pass and every ${mins(beatMs)} min)`); return 'run'; }
      if (v.github) return halt('lost', 'lease: held by the GitHub loop; the server stops and waits for it back');
      if (!k.lost) { tell('unread-held', `lease: renew unread; still ours for ${mins(k.until - now())} min`); return 'run'; }
      return halt('unread', 'lease: unread and run out; no pass without our own lease');
    }
    const t0 = now();
    let lastReady = null, lastSay = t0;
    for (;;) {
      const v = read(await ask('take'));
      if (v.ours) {
        say(`lease: held by this server (${ttlMin} min, renewed before each pass and every ${mins(beatMs)} min)${now() - t0 >= takeMs ? ` after ${mins(now() - t0)} min of waiting` : ''}`);
        k.state = 'held'; k.taken = false;
        beat();
        return 'run';
      }
      if (v.github) {
        k.taken = false; // not ours yet, so nothing was taken from us
        if (lastReady == null || now() - lastReady >= readyMs) { const r = leaseView(await ask('ready')); lastReady = now(); if (!r.read) say('lease: ready not sent (the Worker did not answer)'); }
        tell('github', 'lease: held by the GitHub loop; ready sent (it hands back after its next pass); trying again every minute');
      } else tell('unread', `lease: ${v.read ? 'refused' : 'unread (the Worker did not answer)'}; no pass without our own lease; trying again every minute`);
      if (now() - t0 >= waitMaxMs) return halt(v.github ? 'github' : 'unread', `lease: not ours after ${mins(now() - t0)} min; the service starts again`);
      if (now() - lastSay >= sayMs) { say(`lease: still waiting (${mins(now() - t0)} min)`); lastSay = now(); }
      await sleep(takeMs);
    }
  };
  // after a publish: mirror its commit to /live (queued; awaited before the next pass and at the end)
  k.mirror = (commit) => {
    if (!client || !commit || !push) return;
    k.pending = k.pending.then(async () => {
      let c;
      try { c = await push({ client, git, ref: commit, pushed: k.pushed }); } catch { c = { sent: 0, same: 0, older: 0, failed: 1, unread: false }; }
      k.pushes++; k.sentTotal += c.sent; k.failedTotal += c.failed;
      if (line && (k.pushes === 1 || c.failed || c.unread)) say(line(c));
    }, () => {});
  };
  k.end = async () => {
    quiet();
    try { await k.pending; } catch { /* best-effort */ }
    if (client && k.pushes) say(`live mirror this run: ${k.pushes} pushes, ${k.sentTotal} files sent, ${k.failedTotal} failed`);
  };
  // a planned stop: free it at once, so the GitHub loop may take over without waiting for it to run out. From the moment it
  // is called nothing is published or renewed any more (closing).
  k.release = async () => {
    k.closing = true;
    quiet();
    if (!client) return false;
    let L = null;
    try { L = await client.lease('release', 'server'); } catch { L = null; }
    const freed = !!L && L.ok === true;
    if (freed) { k.until = 0; read(L); }
    const v = leaseView(L);
    say(freed ? 'lease: released: yes' : v.read ? `lease: not this server's (${v.holder ? `held by ${v.holder}` : 'free'}); nothing to release`
      : 'lease: released: no (the Worker did not answer; it runs out by itself within 15 min)');
    return freed;
  };
  return k;
}

// run-loop.sh --dry-run's view of a peek (scripts/loop.mjs server-check): holders, minutes and the watchdog's word only.
export function leasePeekLine(L, mins = (ms) => Math.max(0, Math.round(ms / 60e3))) {
  const v = leaseView(L);
  if (!v.read) return 'lease: unread (the Worker did not answer, or refused the signature)';
  const ready = Number.isFinite(L.ready_server_ms) && L.ready_server_ms > 0 ? `; server ready ${mins(L.now - L.ready_server_ms)} min ago` : '';
  const word = typeof L.cron?.word === 'string' && /^[a-z ]{2,16}$/.test(L.cron.word) ? `; the Cloudflare watchdog's last word: ${L.cron.word}` : '';
  return `lease: ${v.live ? `held by ${v.holder}, ${mins(v.leftMs)} min left` : 'free'}${ready}${word}`;
}
