// The server's side of the lease through scripts/loop.mjs (--host server, live mode): a made-up Worker on 127.0.0.1 that
// checks every signature (docs/DATA.md "Primary lease and live data mirror"), a throwaway lock (dummy passphrase) and a
// local bare "origin" for the data branch: no network, no real secret. A free lease → a pass, published to the data branch
// and mirrored to /live; the GitHub loop holding it → ready, no pass, exit 75; a wrong signature is unread → no pass; the
// stop file and SIGTERM release it; runLoop never publishes a pass during which the lease went to GitHub. Each check also
// runs against a planted fault.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock, openLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { liveWriteKey, signature, bodyHash } from '../lib/livesig.mjs';
import { MIN, runLoop, rehearsalPass, SERVER_LEASE, EXIT_NO_LEASE } from '../scripts/loop.mjs';
import { leasePeekLine, serverLeaseKeeper } from '../lib/serverloop.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LOOP = path.join(ROOT, 'scripts', 'loop.mjs');
const DUMMY = 'server live test dummy passphrase, not a secret';
const T0 = Date.UTC(2026, 11, 13, 6, 0);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, ...GIT_ENV } });

// a work tree with a throwaway lock and a bare origin (where the data branch goes)
function repo() {
  const dir = tmp('lps-srvlive-'), root = path.join(dir, 'work'), origin = path.join(dir, 'origin.git');
  fs.mkdirSync(root);
  initLock({ dir: path.join(root, 'lock'), passphrase: DUMMY, iterations: 1000 });
  for (const a of [['init', '-q', '--bare', origin]]) assert.equal(git(dir, ...a).status, 0);
  for (const a of [['init', '-q', '-b', 'main'], ['add', 'lock'], ['commit', '-q', '-m', 'lock'], ['remote', 'add', 'origin', origin]]) assert.equal(git(root, ...a).status, 0, a.join(' '));
  const key = liveWriteKey(openLock({ dir: path.join(root, 'lock'), env: { LOCK_PASSPHRASE: DUMMY }, keysDir: path.join(root, 'out', 'data') }).keys);
  const dataBranch = () => git(origin, 'ls-tree', '--name-only', 'data').stdout.split('\n').filter(Boolean);
  return { dir, root, origin, key, dataBranch };
}
// The made-up Worker: one lease row by the contract's rules; /live stores files; every signed request is checked.
async function fakeWorker(key, { holder = '', ttlMin = 40 } = {}) {
  const w = { holder, expires: holder ? Date.now() + ttlMin * MIN : 0, ready: 0, ops: [], live: new Map(), refused: 0 };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks), url = new URL(req.url, 'http://x');
      const [ts, hex] = String(req.headers['x-lps-sig'] || '').split('.');
      const good = hex && Math.abs(Date.now() / 1000 - Number(ts)) <= 300
        && crypto.timingSafeEqual(Buffer.from(hex, 'hex'), Buffer.from(signature(key, req.method, url.pathname, Number(ts), bodyHash(body)), 'hex'));
      const send = (code, x) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(typeof x === 'string' ? x : JSON.stringify(x)); };
      if (!good) { w.refused++; return send(401, 'auth'); }
      if (url.pathname === '/lease' && req.method === 'POST') {
        const { op, holder: who, ttl_min } = JSON.parse(body.toString());
        w.ops.push(op);
        const now = Date.now(), free = !w.holder || w.expires < now;
        let ok = true;
        if (op === 'take' || op === 'renew') { if (free || w.holder === who) { w.holder = who; w.expires = now + ttl_min * MIN; } else ok = false; }
        else if (op === 'release') { if (w.holder === who && !free) { w.holder = ''; w.expires = Math.min(w.expires, now); } else ok = false; }
        else if (op === 'ready') w.ready = now;
        return send(200, { ok, op, holder: w.holder, live: !!w.holder && w.expires > now, expires_ms: w.expires, renewed_ms: now, ready_server_ms: w.ready, now });
      }
      const name = url.pathname.replace(/^\/live\//, '');
      if (req.method === 'PUT') { w.live.set(name, body.length); return send(200, { ok: true, name, size: body.length, t: 1, same: false }); }
      if (req.method === 'DELETE') { w.live.delete(name); return send(200, { ok: true }); }
      return send(404, 'notfound');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  w.url = `http://127.0.0.1:${srv.address().port}`;
  w.close = () => new Promise((r) => srv.close(r));
  return w;
}
function loop(r, args, env = {}, { onStart } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [LOOP, ...args], { cwd: r.root, env: { PATH: process.env.PATH, HOME: r.dir, ...GIT_ENV, LOCK_PASSPHRASE: DUMMY, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    if (onStart) onStart(c);
    c.on('close', (status, signal) => resolve({ status, signal, out, err, lines: out.split('\n').filter(Boolean) }));
  });
}
const PASS = `"${process.execPath}" "${LOOP}" rehearsal-pass`;
const live = (state, extra = []) => ['--mode', 'live', '--by', 'server', '--pass', PASS, '--spacing', '1', '--no-restore', '--host', 'server', '--state-dir', state, ...extra];
const PUBLIC_OK = /^[\w .,:;()/'"’\-—–±%×<>=+·]*$/u;

test('a free lease: the server takes it, runs the pass, publishes to the data branch and mirrors it to /live; the stop file releases it', { timeout: 90e3 }, async () => {
  const r = repo();
  const w = await fakeWorker(r.key);
  try {
    const state = path.join(r.dir, 'state'), stop = path.join(r.dir, 'stop');
    fs.writeFileSync(stop, '');
    const res = await loop(r, live(state, ['--max-passes', '3', '--stop-file', stop]), { LIVE_API: w.url });
    assert.equal(res.status, 0, res.out + res.err);
    assert.ok(res.lines.some((l) => l.startsWith('lease: held by this server (15 min')), res.out);
    assert.ok(res.lines.some((l) => /^pass 1: ok/.test(l)), res.out);
    assert.ok(res.lines.includes('loop: stopping after pass 1 (stop file)'));
    assert.ok(res.lines.includes('lease: released: yes'));
    assert.deepEqual(w.ops, ['take', 'release'], 'taken before the pass, released for the pause');
    assert.deepEqual(r.dataBranch().sort(), ['live.json', 'lock.json'], 'published to the data branch');
    assert.deepEqual([...w.live.keys()].sort(), ['live.json', 'lock.json'], 'the same files mirrored to /live');
    assert.ok(res.lines.includes('live mirror: 2 sent, 0 unchanged, 0 older, 0 failed'), res.out);
    assert.match(fs.readFileSync(path.join(state, 'lease'), 'utf8'), /\nholder=free\nlive=no\nours=no\n/);
    assert.match(fs.readFileSync(path.join(state, 'passes.log'), 'utf8'), /^\d{13} ok\n$/);
    assert.equal(w.refused, 0, 'every signature right');
    assert.ok(res.lines.every((l) => PUBLIC_OK.test(l) && !/0x[0-9a-f]{6,}/i.test(l)), res.out);
  } finally { await w.close(); }
});

test('the GitHub loop holds it: ready sent, no pass, nothing published, exit 75; a wrong write key is unread, never a pass', { timeout: 90e3 }, async () => {
  const r = repo();
  const w = await fakeWorker(r.key, { holder: 'github' });
  try {
    const res = await loop(r, live(path.join(r.dir, 'state'), ['--max-passes', '1', '--lease-wait-min', '0']), { LIVE_API: w.url });
    assert.equal(res.status, EXIT_NO_LEASE, res.out + res.err);
    assert.ok(res.lines.includes('lease: held by the GitHub loop; ready sent (it hands back after its next pass); trying again every minute'), res.out);
    assert.ok(res.lines.some((l) => l.startsWith('lease: not ours after 0 min')));
    assert.deepEqual(w.ops, ['take', 'ready']);
    assert.ok(w.ready > 0);
    assert.ok(!res.lines.some((l) => /^pass \d/.test(l)), 'no pass');
    assert.deepEqual(r.dataBranch(), [], 'nothing published');
  } finally { await w.close(); }
  // planted fault: a Worker that knows another key refuses every signature: the lease is unread and no pass runs
  const bad = await fakeWorker(crypto.randomBytes(32));
  try {
    const res = await loop(r, live(path.join(r.dir, 'state2'), ['--max-passes', '1', '--lease-wait-min', '0']), { LIVE_API: bad.url });
    assert.equal(res.status, EXIT_NO_LEASE, res.out);
    assert.ok(bad.refused >= 1 && bad.ops.length === 0);
    assert.ok(res.lines.some((l) => l.startsWith('lease: unread (the Worker did not answer)')), res.out);
    assert.ok(!res.lines.some((l) => /^pass \d/.test(l)));
  } finally { await bad.close(); }
  // no LIVE_API at all: the same (fail closed)
  const none = await loop(r, live(path.join(r.dir, 'state3'), ['--max-passes', '1']), {});
  assert.equal(none.status, EXIT_NO_LEASE, none.out);
  assert.ok(none.lines.some((l) => l.startsWith('lease: unread (no LIVE_API or no write key)')));
});

test('SIGTERM (systemctl stop): the running pass is stopped and not published, the lease released, exit 143', { timeout: 90e3 }, async () => {
  const r = repo();
  const w = await fakeWorker(r.key);
  try {
    const res = await loop(r, ['--mode', 'live', '--by', 'server', '--pass', 'sleep 60', '--spacing', '1', '--max-passes', '1', '--no-restore', '--host', 'server', '--state-dir', path.join(r.dir, 'state')],
      { LIVE_API: w.url }, { onStart: (c) => {
        // once the lease is taken (or after 15 s, so a regression fails instead of hanging): the stop
        const t0 = Date.now();
        const iv = setInterval(() => { if (w.ops.includes('take') || Date.now() - t0 > 15e3) { clearInterval(iv); setTimeout(() => c.kill('SIGTERM'), 400); } }, 50);
        c.on('close', () => clearInterval(iv));
      } });
    assert.equal(res.status, 143, res.out + res.err);
    assert.ok(res.lines.includes('loop: stop asked (SIGTERM): the running pass is stopped and not published'), res.out);
    assert.ok(res.lines.includes('lease: released: yes'));
    assert.deepEqual(w.ops, ['take', 'release']);
    assert.deepEqual(r.dataBranch(), [], 'nothing published');
    assert.equal(w.holder, '', 'free for the GitHub loop at once');
  } finally { await w.close(); }
});

test('server-check (run-loop.sh --dry-run): the lock and a lease peek, read-only; a wrong passphrase or no LIVE_API says so', { timeout: 90e3 }, async () => {
  const r = repo();
  const w = await fakeWorker(r.key, { holder: 'github' });
  try {
    const ok = await loop(r, ['server-check'], { LIVE_API: w.url });
    assert.equal(ok.status, 0, ok.out + ok.err);
    assert.deepEqual(ok.lines, ['server check: the passphrase opens the lock: yes', 'server check: lease: held by github, 40 min left']);
    assert.deepEqual(w.ops, ['peek'], 'a peek only: nothing taken');
    const wrong = await loop(r, ['server-check'], { LIVE_API: w.url, LOCK_PASSPHRASE: 'wrong' });
    assert.equal(wrong.status, 1);
    assert.match(wrong.lines[0], /^server check: the passphrase opens the lock: no \(wrong passphrase/);
    const none = await loop(r, ['server-check'], {});
    assert.deepEqual(none.lines.slice(-1), ['server check: lease client: no (LIVE_API missing)']);
  } finally { await w.close(); }
  assert.equal(leasePeekLine(null), 'lease: unread (the Worker did not answer, or refused the signature)');
  assert.equal(leasePeekLine({ ok: true, holder: 'server', live: true, expires_ms: T0 + 9 * MIN, now: T0, ready_server_ms: T0 - 3 * MIN, cron: { word: 'held' } }), "lease: held by server, 9 min left; server ready 3 min ago; the Cloudflare watchdog's last word: held");
  assert.equal(leasePeekLine({ ok: true, holder: 'github', live: false, expires_ms: T0 - MIN, now: T0, cron: { word: '<b>x</b>' } }), 'lease: free', 'an odd word is not echoed');
  assert.equal(SERVER_LEASE, 1);
});

// ---- runLoop with the server keeper (in-process, a made-up clock) ---------------------------------------------------
function memWorker() {
  const w = { clock: T0, holder: '', expires: 0 };
  w.client = {
    async lease(op, holder, ttl) {
      const now = w.clock, free = !w.holder || w.expires < now;
      let ok = true;
      if (op === 'take' || op === 'renew') { if (free || w.holder === holder) { w.holder = holder; w.expires = now + ttl * MIN; } else ok = false; }
      return { ok, op, holder: w.holder, live: !!w.holder && w.expires > now, expires_ms: w.expires, now };
    },
  };
  w.github = () => { w.holder = 'github'; w.expires = w.clock + 40 * MIN; };
  return w;
}
async function simulate({ respectLease }) {
  const w = memWorker(), beats = [], lines = [], published = [];
  const root = tmp('lps-srvlive-mem-');
  initLock({ dir: path.join(root, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const store = openStore({ lockDir: path.join(root, 'lock'), outDir: path.join(root, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  const k = serverLeaseKeeper({ client: w.client, now: () => w.clock, sleep: async (ms) => { w.clock += ms; }, every: (fn) => { beats.push(fn); return () => {}; } });
  const r = await runLoop({ passCmd: 'made-up pass', mode: 'live', spacing: 360, deadlineMs: 600 * MIN, dryRun: false }, {
    store, say: (s) => lines.push(s), now: () => w.clock, sleep: async (ms) => { w.clock += ms; }, marker: () => {}, restore: () => {},
    sealedLog: () => ({ lines: 1, errors: 0, categories: {} }), lease: k,
    // as scripts/loop.mjs main: a lost lease refuses the publish
    publish: () => { if (respectLease && k.lost) throw new Error('refusing: the lease went to the GitHub loop during this pass'); published.push(w.clock); return { commit: null }; },
    runPass: async (cmd, { pass }) => {
      w.clock += 40e3;
      if (pass === 2) { w.clock += 20 * MIN; w.github(); await beats[0](); } // a stalled pass; the lease ran out and GitHub took it
      const code = rehearsalPass({ env: { LOOP_PASS: String(pass) }, store, t: w.clock });
      return { ok: code === 0, code, timedOut: false };
    },
  });
  return { r, k, lines, published };
}

test('runLoop with the server keeper: a pass during which the GitHub loop took the lease is not published, and the run stops', async () => {
  const { r, k, lines, published } = await simulate({ respectLease: true });
  assert.equal(r.passes, 2);
  assert.equal(published.length, 1, 'pass 1 published, pass 2 not');
  assert.equal(k.stop, 'lost');
  assert.ok(lines.some((l) => l.startsWith('pass 2: FAILED')) && lines.includes('publish failed: refusing: the lease went to the GitHub loop during this pass'), lines.join('\n'));
  // planted fault: a publish hook that ignores the lease publishes the second pass too
  const bad = await simulate({ respectLease: false });
  assert.notEqual(bad.published.length, published.length);
});
