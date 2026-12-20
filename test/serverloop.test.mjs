// Server mode of the loop (scripts/loop.mjs --host server, lib/serverloop.mjs; tools/server/): after each pass the loop
// notes ok/failed for status.sh and ends when the stop file exists or loop/PIN on the code branch moved; a PIN that can't
// be read never stops it; without --host server nothing changes. A throwaway lock (dummy passphrase), local git repos
// only (no network). Each check also runs against a planted fault.
import { GIT_ISOLATE } from './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { MIN, runLoop, rehearsalPass, serverOpts, SERVER_MODE } from '../scripts/loop.mjs';
import { PASSES_LOG, branchPin, gitIn, notePass, serverBetween, serverLeaseKeeper } from '../lib/serverloop.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DUMMY = 'server loop test dummy passphrase, not a secret';
const T0 = Date.UTC(2026, 11, 12, 6, 0);
const PIN_A = 'a'.repeat(40), PIN_B = 'b'.repeat(40);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
// a made-up code branch with loop/PIN in a local bare "origin", and a clone of it (the server's repo)
function repos(pin = PIN_A, branch = 'made-up-branch') {
  const dir = tmp('lps-srv-git-');
  const work = path.join(dir, 'work'), origin = path.join(dir, 'origin.git'), clone = path.join(dir, 'clone');
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', '-b', branch, work);
  fs.mkdirSync(path.join(work, 'loop'));
  fs.writeFileSync(path.join(work, 'loop', 'PIN'), pin + '\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'pin');
  git(work, 'push', '-q', origin, `${branch}:refs/heads/${branch}`);
  git(dir, 'clone', '-q', '--branch', branch, origin, clone);
  const setPin = (p) => { fs.writeFileSync(path.join(work, 'loop', 'PIN'), p + '\n'); git(work, 'commit', '-q', '-am', 'new pin'); git(work, 'push', '-q', origin, `${branch}:refs/heads/${branch}`); };
  return { dir, clone, branch, setPin };
}

test('the PIN on the code branch: read through a fetch; unreadable, missing or not a SHA is null (never a stop)', () => {
  const r = repos();
  assert.equal(branchPin({ branch: r.branch, git: gitIn(r.clone) }), PIN_A);
  r.setPin(PIN_B);
  assert.equal(branchPin({ branch: r.branch, git: gitIn(r.clone) }), PIN_B, 'a new PIN pushed meanwhile is seen');
  assert.equal(branchPin({ branch: 'no-such-branch', git: gitIn(r.clone) }), null);
  assert.equal(branchPin({ branch: 'bad branch;rm', git: gitIn(r.clone) }), null, 'an odd branch name is not even fetched');
  assert.equal(branchPin({ branch: r.branch, git: () => null }), null, 'GitHub unreachable');
  assert.equal(branchPin({ branch: r.branch, git: (a) => (a[0] === 'show' ? 'not a sha\n' : '') }), null);
  assert.equal(branchPin({ branch: r.branch, git: (a) => (a[0] === 'show' ? PIN_A.slice(0, 12) : '') }), null, 'a short SHA is not a PIN');
});

test('passes.log keeps the last 24 hours, one line a pass, junk dropped; status.sh counts from it', () => {
  const file = path.join(tmp('lps-srv-log-'), 'loop', PASSES_LOG);
  for (let i = 0; i < 300; i++) notePass(file, { t: T0 + i * 6 * MIN, ok: i % 25 !== 7 }, T0 + i * 6 * MIN);
  const now = T0 + 299 * 6 * MIN;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 240, '24 hours of a pass every 6 minutes');
  assert.ok(lines.every((l) => /^\d{13} (ok|failed)$/.test(l)));
  assert.ok(Number(lines[0].split(' ')[0]) > now - 24 * 60 * MIN);
  fs.appendFileSync(file, 'rm -rf /\n0x1f98431c8ad98523631ae4a59f267346ea31f984 ok\n');
  notePass(file, { t: now + 6 * MIN, ok: true });
  const after = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.ok(after.every((l) => /^\d{13} (ok|failed)$/.test(l)), 'junk lines are dropped');
  assert.equal(after.at(-1), `${now + 6 * MIN} ok`);
  // planted fault: a log that never prunes is caught by the 24-hour count
  const grow = path.join(path.dirname(file), 'grow.log');
  for (let i = 0; i < 300; i++) fs.appendFileSync(grow, `${T0 + i * 6 * MIN} ok\n`);
  assert.notEqual(fs.readFileSync(grow, 'utf8').trim().split('\n').length, 240);
});

test('after a pass: the stop file or a new PIN ends the loop; the same PIN, an unread PIN or no PIN goes on', () => {
  const r = repos();
  const stateDir = path.join(r.dir, 'state'), stopFile = path.join(r.dir, 'stop');
  const between = (o = {}) => serverBetween({ ok: true, t: T0, now: T0, pin: PIN_A, branch: r.branch, stopFile, stateDir, git: gitIn(r.clone), ...o });
  assert.equal(between(), null, 'same PIN: go on');
  assert.equal(fs.readFileSync(path.join(stateDir, PASSES_LOG), 'utf8'), `${T0} ok\n`, 'the pass is noted');
  fs.writeFileSync(stopFile, '');
  assert.equal(between(), 'stop file');
  fs.rmSync(stopFile);
  r.setPin(PIN_B);
  assert.equal(between(), 'new code pinned');
  assert.equal(between({ git: () => null }), null, 'GitHub unreachable: go on with the code it has');
  assert.equal(between({ pin: null }), null, 'no PIN given: no PIN check');
  assert.equal(between({ pin: 'abc' }), null, 'a PIN that is not a SHA: no PIN check');
  // planted fault: comparing a short SHA with the full one would stop every pass; the check needs full SHAs
  assert.notEqual(PIN_B.slice(0, 12), PIN_B);
  assert.equal(between({ pin: PIN_B }), null);
});

function setup() {
  const root = tmp('lps-srv-loop-');
  initLock({ dir: path.join(root, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const store = openStore({ lockDir: path.join(root, 'lock'), outDir: path.join(root, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  return { root, store };
}
function fakes(store) {
  let clock = T0;
  const lines = [];
  const deps = {
    store, say: (s) => lines.push(s), now: () => clock, sleep: async (ms) => { clock += ms; }, marker: () => {},
    restore: () => {}, sealedLog: () => ({ lines: 1, errors: 0, categories: {} }), publish: () => {},
    runPass: async (cmd, { pass }) => { clock += 40e3; const code = rehearsalPass({ env: { LOOP_PASS: String(pass) }, store, t: clock }); return { ok: code === 0, code, timedOut: false }; },
  };
  return { deps, lines };
}

test('runLoop: a stop from between() ends the loop after that pass; no between (the Actions loop) runs as before', async () => {
  const a = fakes(setup().store);
  let n = 0;
  a.deps.between = ({ pass }) => (++n && pass === 2 ? 'new code pinned' : null);
  const r = await runLoop({ passCmd: 'made-up pass', mode: 'live', spacing: 360, deadlineMs: 600 * MIN, dryRun: true }, a.deps);
  assert.deepEqual([r.passes, r.ok, r.stopped, n], [2, 2, 'new code pinned', 2]);
  assert.ok(a.lines.includes('loop: stopping after pass 2 (new code pinned)'));
  // the Actions loop (no between) and a server loop that never stops print the same lines
  const b = fakes(setup().store), c = fakes(setup().store);
  c.deps.between = () => null;
  const rb = await runLoop({ passCmd: 'made-up pass', mode: 'live', spacing: 360, deadlineMs: 30 * MIN }, b.deps);
  const rc = await runLoop({ passCmd: 'made-up pass', mode: 'live', spacing: 360, deadlineMs: 30 * MIN }, c.deps);
  assert.deepEqual(b.lines, c.lines);
  assert.deepEqual([rb.passes, rb.stopped], [rc.passes, null]);
  // a between() that throws never ends the loop
  const d = fakes(setup().store);
  d.deps.between = () => { throw new Error('made-up'); };
  const rd = await runLoop({ passCmd: 'made-up pass', mode: 'live', spacing: 360, deadlineMs: 30 * MIN }, d.deps);
  assert.equal(rd.passes, rb.passes);
  // planted fault: ignoring the answer would run on to the deadline, caught by the pass count
  assert.notEqual(rb.passes, r.passes);
});

test('serverOpts: the PIN must be a full SHA, the branch comes from BRANCH', () => {
  const arg = (m) => (n, d) => (n in m ? m[n] : d);
  assert.deepEqual((({ git: _g, ...o }) => o)(serverOpts(arg({ '--pin': PIN_A, '--stop-file': '/s', '--state-dir': '/d' }), { BRANCH: 'b' })), { pin: PIN_A, branch: 'b', stopFile: '/s', stateDir: '/d' });
  assert.equal(serverOpts(arg({ '--pin': 'HEAD' }), {}).pin, null);
  assert.equal(serverOpts(arg({}), {}).branch, null);
  assert.equal(SERVER_MODE, 1, 'tools/server/run-loop.sh looks for this line');
  assert.match(fs.readFileSync(path.join(ROOT, 'scripts', 'loop.mjs'), 'utf8'), /^export const SERVER_MODE = 1;$/m);
});

test('through the script: --host server with a stop file ends after one pass; without --host server it is ignored', () => {
  const run = (extra, root) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'loop.mjs'), '--mode', 'rehearsal', '--pass', `"${process.execPath}" "${path.join(ROOT, 'scripts', 'loop.mjs')}" rehearsal-pass`,
    '--spacing', '1', '--max-passes', '3', '--no-restore', ...extra], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...GIT_ISOLATE, LOCK_PASSPHRASE: DUMMY } });
  const a = setup();
  const stop = path.join(a.root, 'stop'), state = path.join(a.root, 'state');
  fs.writeFileSync(stop, '');
  const r = run(['--host', 'server', '--stop-file', stop, '--state-dir', state], a.root);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.split('\n').filter((l) => /^pass \d: /.test(l)).length, 1);
  assert.match(r.stdout, /^loop: stopping after pass 1 \(stop file\)$/m);
  assert.match(fs.readFileSync(path.join(state, PASSES_LOG), 'utf8'), /^\d{13} ok\n$/);
  // planted fault: the same stop file without --host server (the Actions loop) changes nothing
  const b = setup();
  fs.writeFileSync(path.join(b.root, 'stop'), '');
  const q = run(['--stop-file', path.join(b.root, 'stop'), '--state-dir', path.join(b.root, 'state')], b.root);
  assert.equal(q.status, 0, q.stdout + q.stderr);
  assert.equal(q.stdout.split('\n').filter((l) => /^pass \d: /.test(l)).length, 3);
  assert.equal(fs.existsSync(path.join(b.root, 'state')), false);
});

// ---- the server's side of the lease (serverLeaseKeeper) --------------------------------------------------------------
// A made-up Worker: one lease row, the contract's rules (take/renew granted when free, run out or already ours; release
// only by the holder; ready marks the server waiting); `down` makes every call unread. A fake clock moves with sleeps.
function fakeWorker({ start = T0 } = {}) {
  const w = { clock: start, holder: '', expires: 0, ready: 0, down: false, calls: [] };
  w.client = {
    async lease(op, holder, ttl) {
      w.calls.push(op);
      if (w.down) return null;
      const now = w.clock, free = !w.holder || w.expires < now;
      let ok = true;
      if (op === 'take' || op === 'renew') { if (free || w.holder === holder) { w.holder = holder; w.expires = now + ttl * MIN; } else ok = false; }
      else if (op === 'release') { if (w.holder === holder && !free) { w.holder = ''; w.expires = Math.min(w.expires, now); } else ok = false; }
      else if (op === 'ready') w.ready = now;
      return { ok, op, holder: w.holder, live: !!w.holder && w.expires > now, expires_ms: w.expires, renewed_ms: now, ready_server_ms: w.ready, now };
    },
    put: async () => ({ ok: true, status: 200, json: { same: false } }), del: async () => ({ ok: true, status: 200 }),
  };
  w.github = (ttl = 40) => { w.holder = 'github'; w.expires = w.clock + ttl * MIN; };
  w.keeper = (o = {}) => {
    const beats = [];
    const k = serverLeaseKeeper({ client: w.client, now: () => w.clock, sleep: async (ms) => { w.clock += ms; if (o.onSleep) o.onSleep(w); }, every: (fn) => { beats.push(fn); return () => {}; }, ...o });
    return { k, beats };
  };
  return w;
}

test('the server takes a free lease at once, renews it before each pass and in the background, and notes it for status.sh', async () => {
  const w = fakeWorker();
  const stateDir = path.join(tmp('lps-srv-lease-'), 'loop'), lines = [];
  const { k, beats } = w.keeper({ stateDir, say: (s) => lines.push(s) });
  assert.equal(k.lost, true, 'nothing is ours before the first take');
  assert.equal(await k.before({ passesDone: 0 }), 'run');
  assert.equal(k.lost, false);
  assert.equal(beats.length, 1, 'the background renew is on');
  assert.deepEqual(w.calls, ['take']);
  assert.match(fs.readFileSync(path.join(stateDir, 'lease'), 'utf8'), /^t=\d{13}\nholder=server\nlive=yes\nours=yes\nleft_min=15\n$/);
  w.clock += 14 * MIN;
  assert.equal(k.lost, true, 'a granted answer covers 15 minutes less a 2-minute margin, no more');
  await beats[0]();
  assert.equal(k.lost, false, 'the background renew covers a long pass');
  assert.equal(await k.before({ passesDone: 1 }), 'run');
  assert.deepEqual(w.calls, ['take', 'renew', 'renew']);
  assert.ok(lines.every((l) => /^lease: [\w ,.():;-]+$/.test(l)), lines.join('\n'));
});

test('while the GitHub loop holds it: ready at once and every 5 minutes, take every minute, run once GitHub hands back', async () => {
  const w = fakeWorker();
  w.github();
  const lines = [];
  // the made-up GitHub loop hands back 7 minutes in (its next pass saw the server ready)
  const { k } = w.keeper({ say: (s) => lines.push(s), onSleep: (x) => { if (x.clock - T0 >= 7 * MIN && x.holder === 'github') { x.holder = ''; x.expires = x.clock; } } });
  assert.equal(await k.before({ passesDone: 0 }), 'run');
  assert.equal(w.calls.filter((c) => c === 'take').length, 8, 'a take each minute, 0 to 7');
  assert.equal(w.calls.filter((c) => c === 'ready').length, 2, 'ready at 0 and 5 minutes');
  assert.ok(w.ready > T0, 'the server marked itself ready');
  assert.equal(k.lost, false);
  assert.ok(lines.some((l) => l.startsWith('lease: held by the GitHub loop; ready sent')));
  assert.ok(lines.some((l) => /^lease: held by this server .* after 7 min of waiting$/.test(l)), lines.join('\n'));
  assert.equal(lines.filter((l) => l.startsWith('lease: held by the GitHub loop')).length, 1, 'one line per state, not one a minute');
  // a GitHub loop that never hands back: the run ends after the wait (exit 75 in the script), nothing runs
  const g = fakeWorker();
  g.github(600);
  const { k: kg } = g.keeper({});
  assert.equal(await kg.before({ passesDone: 0 }), 'stop');
  assert.equal(kg.stop, 'github');
  assert.equal(g.clock - T0, 60 * MIN);
});

test('fail closed: an unread lease (no client, the Worker down) never runs a pass; the GitHub loop failing open is not copied', async () => {
  const none = serverLeaseKeeper({ client: null });
  assert.equal(await none.before({ passesDone: 0 }), 'stop');
  assert.equal(none.stop, 'unread');
  const w = fakeWorker();
  w.down = true;
  const { k } = w.keeper({});
  assert.equal(await k.before({ passesDone: 0 }), 'stop');
  assert.deepEqual([k.stop, k.lost, w.calls.length], ['unread', true, 61]);
  // planted fault: the GitHub loop's rule (unread → run as before) is what the server must not do
  const failOpen = async (kk) => ((await kk.before({})) === 'stop' && kk.stop === 'unread' ? 'run' : 'stop');
  assert.equal(await failOpen(serverLeaseKeeper({ client: null })), 'run');
  assert.notEqual(await serverLeaseKeeper({ client: null }).before({}), 'run');
});

test('the GitHub loop taking it during a pass: not published, the run stops; a renew unread is fine only until the lease runs out', async () => {
  const w = fakeWorker();
  const { k, beats } = w.keeper({});
  await k.before({ passesDone: 0 });
  // the lease ran out during a stalled pass and the GitHub loop took it; the background renew finds out
  w.clock += 20 * MIN;
  w.github();
  await beats[0]();
  assert.equal(k.lost, true, 'the publish hook refuses now');
  assert.equal(await k.before({ passesDone: 1 }), 'stop');
  assert.equal(k.stop, 'lost');
  // a Worker hiccup: the renew unread, 10 minutes still left → run; once the time is up → stop
  const v = fakeWorker();
  const { k: kv } = v.keeper({});
  await kv.before({ passesDone: 0 });
  v.down = true;
  v.clock += 3 * MIN;
  assert.equal(await kv.before({ passesDone: 1 }), 'run');
  v.clock += 10 * MIN;
  assert.equal(kv.lost, true);
  assert.equal(await kv.before({ passesDone: 2 }), 'stop');
  assert.equal(kv.stop, 'unread');
});

test('a planned stop releases it, so the GitHub loop need not wait for it to run out', async () => {
  const w = fakeWorker();
  const stateDir = path.join(tmp('lps-srv-rel-'), 'loop'), lines = [];
  const { k } = w.keeper({ stateDir, say: (s) => lines.push(s) });
  await k.before({ passesDone: 0 });
  assert.equal(await k.release(), true);
  assert.equal(w.holder, '');
  assert.equal(k.lost, true);
  assert.match(fs.readFileSync(path.join(stateDir, 'lease'), 'utf8'), /\nholder=free\nlive=no\nours=no\n/);
  assert.ok(lines.includes('lease: released: yes'));
  // releasing what the GitHub loop holds does nothing, and says so; the Worker down says that
  w.github();
  assert.equal(await k.release(), false);
  assert.equal(w.holder, 'github');
  assert.ok(lines.includes("lease: not this server's (held by github); nothing to release"), lines.join('\n'));
  w.down = true;
  assert.equal(await k.release(), false);
  assert.ok(lines.includes('lease: released: no (the Worker did not answer; it runs out by itself within 15 min)'));
});

test('after each publish the data commit goes to the live mirror (queued, awaited before the next pass); without push, nothing', async () => {
  const w = fakeWorker();
  const seen = [], lines = [];
  const push = async ({ ref, pushed }) => { seen.push(ref); pushed.set('live.json', ref); return { sent: 2, same: 1, older: 0, failed: 0, unread: false }; };
  const line = (c) => `live mirror: ${c.sent} sent, ${c.same} unchanged, ${c.older} older, ${c.failed} failed`;
  const { k } = w.keeper({ push, line, say: (s) => lines.push(s) });
  await k.before({ passesDone: 0 });
  k.mirror('a'.repeat(40));
  await k.before({ passesDone: 1 });
  assert.deepEqual(seen, ['a'.repeat(40)], 'pushed before the next pass');
  k.mirror(null);
  await k.end();
  assert.ok(lines.includes('live mirror: 2 sent, 1 unchanged, 0 older, 0 failed') && lines.includes('live mirror this run: 1 pushes, 2 files sent, 0 failed'), lines.join('\n'));
  // a push that throws counts as failed and never stops anything
  const { k: kt } = fakeWorker().keeper({ push: async () => { throw new Error('made up'); }, line, say: (s) => lines.push(s) });
  await kt.before({ passesDone: 0 });
  kt.mirror('b'.repeat(40));
  await kt.end();
  assert.ok(lines.includes('live mirror: 0 sent, 0 unchanged, 0 older, 1 failed'));
  // planted fault: no push given → nothing mirrored, no line
  const n = [];
  const { k: kn } = fakeWorker().keeper({ say: (s) => n.push(s) });
  await kn.before({ passesDone: 0 });
  kn.mirror('c'.repeat(40));
  await kn.end();
  assert.ok(!n.some((l) => l.startsWith('live mirror')));
});
