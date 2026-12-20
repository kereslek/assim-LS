// The GitHub loop's part in the primary lease (lib/lease.mjs, scripts/loop.mjs; docs/DATA.md "Primary lease and live data
// mirror"), run against the real Worker handler (worker/api.mjs) over SQLite and a made-up R2 bucket, with a made-up
// "server" taking the lease beside it: the server holding the lease stops a run before the restore (green, nothing
// published, no successor); a ready server gets it back after a pass; a renew in the background keeps a long pass covered,
// and a lease lost mid-pass stops that pass's publish; anything unread changes nothing (fail open); each publish's data
// commit is mirrored blob by blob; the GitHub watchdog stands down for a live server lease. Made-up data, throwaway keys.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { seal } from '../lib/lock.mjs';
import { makeHandler } from '../worker/api.mjs';
import { liveClient, liveWriteKey } from '../lib/livesig.mjs';
import { GITHUB_TTL_MIN, READY_MS, gitRunner, leaseDecision, leaseKeeper, mirrorLine, pushTree, serverPrimary } from '../lib/lease.mjs';
import { MIN, rehearsalPass, runLoop, watchdog } from '../scripts/loop.mjs';
import { fakeR2 } from './fakes/cloud.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const noSql = { skip: !sqlite && 'node:sqlite is not available' };

const T0 = Date.UTC(2026, 11, 12, 6, 0);
const DUMMY = 'lease test dummy passphrase, not a secret';
const KEY = liveWriteKey({ token: crypto.randomBytes(32) });
const AES = crypto.randomBytes(32);
const PUBLIC_OK = /^[\w .,:;()/'"’\-—–±%×<>=+·]*$/u;
const publicOnly = (lines) => lines.every((l) => PUBLIC_OK.test(l) && !/[0-9a-f]{24,}/i.test(l));

// the Worker over SQLite and a bucket; `down` makes every request fail like a network error
function cloud(clock) {
  const sq = new sqlite.DatabaseSync(':memory:');
  const DB = { prepare(sql) { const st = { args: [], bind(...a) { return { ...st, args: a }; }, async all() { return { results: sq.prepare(sql).all(...this.args), success: true }; } }; return st; } };
  const bucket = fakeR2(clock);
  const h = makeHandler({ now: () => clock.t, fetchImpl: async () => { throw new TypeError('no GitHub here'); } });
  const env = { DB, LIVE: bucket, LIVE_WRITE_KEY: KEY.toString('hex') };
  const c = { sq, bucket, env, down: false, requests: 0 };
  c.fetchImpl = async (url, o = {}) => {
    c.requests++;
    if (c.down) throw new TypeError('fetch failed');
    return h.fetch(new Request(url, { method: o.method || 'GET', headers: o.headers, ...(o.body != null ? { body: o.body } : {}) }), env);
  };
  c.client = (key = KEY) => liveClient({ base: 'https://assim-ls-api.made-up.workers.dev', key, fetchImpl: c.fetchImpl, now: () => clock.t });
  c.row = () => sq.prepare("SELECT * FROM lease WHERE name = 'loop'").get();
  return c;
}
function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-lease-'));
  initLock({ dir: path.join(root, 'lock'), passphrase: DUMMY, iterations: 1000 });
  return openStore({ lockDir: path.join(root, 'lock'), outDir: path.join(root, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
}
// a run's dependencies: a clock that moves with passes and sleeps; spies on the restore, the keys step and the token sync
function run(clock, keeper, { passSec = 40, during = null } = {}) {
  const st = store();
  const lines = [], markers = [], published = [], standby = [], called = { restore: 0, guests: 0, apiAuth: 0 };
  const deps = {
    store: st, say: (s) => lines.push(s), now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, marker: (v) => markers.push(v),
    restore: () => { called.restore++; }, guests: () => { called.guests++; }, apiAuth: async () => { called.apiAuth++; },
    sealedLog: () => ({ lines: 1, errors: 0, categories: {} }),
    // as scripts/loop.mjs main() wires it: refused once the lease went to the server, mirrored after a real publish
    publish: () => { if (keeper?.lost) throw new Error('refusing: the lease went to the server during this pass'); published.push(clock.t); keeper?.mirror?.(null); },
    runPass: async (cmd, { pass }) => {
      clock.t += passSec * 1000;
      if (during) await during(pass);
      const code = rehearsalPass({ env: { LOOP_PASS: String(pass) }, store: st, t: clock.t });
      return { ok: code === 0, code, timedOut: false };
    },
    lease: keeper,
  };
  return { deps, lines, markers, published, standby, called };
}
const opts = { passCmd: 'node made-up-pass.mjs', mode: 'live', by: 'self', dryRun: false, spacing: 360, deadlineMs: 320 * MIN, maxPasses: 3 };
// a manual heartbeat: the keeper's every() hands its function here; tick() runs it once
function beats() { const b = { fn: null, ms: null, cancelled: 0 }; b.every = (fn, ms) => { b.fn = fn; b.ms = ms; return () => { b.cancelled++; b.fn = null; }; }; b.tick = () => b.fn?.(); return b; }

test('the decision: run, server, handback or unread, from the lease\'s answer alone', () => {
  const L = (o) => ({ ok: true, holder: 'github', live: true, expires_ms: T0 + 40 * MIN, ready_server_ms: 0, now: T0, ...o });
  assert.equal(leaseDecision(L()), 'run');
  assert.equal(leaseDecision(L({ ready_server_ms: T0 - 14 * MIN }), { passesDone: 1 }), 'handback');
  assert.equal(leaseDecision(L({ ready_server_ms: T0 - 14 * MIN }), { passesDone: 0 }), 'run', 'a run does one pass before it hands back');
  assert.equal(leaseDecision(L({ ready_server_ms: T0 - 16 * MIN }), { passesDone: 3 }), 'run', 'a server not seen for 15 minutes is not ready');
  assert.equal(leaseDecision(L({ ok: false, holder: 'server', live: true })), 'server');
  assert.equal(leaseDecision(L({ ok: false, holder: 'server', live: false })), 'unread', 'refused yet not held: odd, so fail open');
  assert.equal(leaseDecision(L({ ok: false, holder: 'github' })), 'unread');
  for (const x of [null, undefined, {}, { ok: 'yes', holder: 'github', now: T0 }, { ok: true, holder: 'github' }, 'ok']) assert.equal(leaseDecision(x), 'unread');
  assert.equal(READY_MS, 15 * MIN); assert.equal(GITHUB_TTL_MIN, 40);
  assert.equal(serverPrimary({ holder: 'server', live: true }), true);
  assert.equal(serverPrimary({ holder: 'server', live: false }), false);
  assert.equal(serverPrimary({ holder: 'github', live: true }), false);
  assert.equal(serverPrimary(null), false);
});

test('the server holds the lease: the run stops before the restore, green, nothing published, no successor', noSql, async () => {
  const clock = { t: T0 };
  const c = cloud(clock);
  assert.equal((await c.client().lease('take', 'server', 15)).ok, true);
  const standby = [], lines = [];
  const kp = leaseKeeper({ client: c.client(), say: (s) => lines.push(s), standby: (v) => standby.push(v), every: beats().every });
  const r = run(clock, kp);
  const res = await runLoop(opts, r.deps);
  assert.equal(res.passes, 0); assert.equal(res.exitCode, 0); assert.equal(res.standby, 'server');
  assert.deepEqual(r.called, { restore: 0, guests: 0, apiAuth: 0 }, 'not even the restore, the keys step or the token sync');
  assert.equal(r.published.length, 0);
  assert.equal(r.markers.at(-1), 'no', 'no successor');
  assert.deepEqual(standby, ['yes'], 'the workflow skips its last publish');
  assert.equal(kp.stop, 'server');
  assert.ok(lines.includes('lease: held by the server; server is primary: yes (no pass)'));
  assert.equal(c.row().holder, 'server', 'the server keeps it');
  assert.ok(publicOnly(lines), lines.join('\n'));
});

test('the server ready: the GitHub run finishes its pass, releases, and the server takes it at once', noSql, async () => {
  const clock = { t: T0 };
  const c = cloud(clock);
  const server = c.client();
  const lines = [], standby = [];
  const b = beats();
  const keeper = leaseKeeper({ client: c.client(), say: (s) => lines.push(s), standby: (v) => standby.push(v), every: b.every });
  // the server comes up during the first pass: GitHub holds, so it says ready and waits
  const r = run(clock, keeper, { during: async (pass) => { if (pass === 1) { assert.equal((await server.lease('take', 'server', 15)).ok, false); assert.equal((await server.lease('ready', 'server')).ok, true); } } });
  const res = await runLoop(opts, r.deps);
  await keeper.end();
  assert.equal(res.passes, 1, 'the pass it was in, then no more');
  assert.equal(r.published.length, 1, 'that pass was published');
  assert.equal(keeper.stop, 'handback');
  assert.ok(lines.includes('lease: the server is ready; released: yes; handed back to the server'), lines.join('\n'));
  assert.equal(r.markers.at(-1), 'no'); assert.deepEqual(standby, ['yes']);
  assert.equal(b.fn, null, 'the heartbeat stopped');
  assert.equal(c.row().holder, '');
  assert.equal((await server.lease('take', 'server', 15)).ok, true, 'the server takes it straight away');
  // a server already ready when the run starts: one pass, then back
  const clock2 = { t: T0 };
  const c2 = cloud(clock2);
  await c2.client().lease('ready', 'server');
  const k2 = leaseKeeper({ client: c2.client(), say: () => {}, every: beats().every });
  const r2 = run(clock2, k2);
  const res2 = await runLoop(opts, r2.deps);
  assert.equal(res2.passes, 1); assert.equal(k2.stop, 'handback');
  // planted fault: a decision that hands back before any pass leaves a stuck "ready" server with no data at all; caught here
  const early = (L, o) => (leaseDecision(L, { passesDone: 1 }) === 'handback' ? 'handback' : leaseDecision(L, o));
  assert.equal(early({ ok: true, holder: 'github', live: true, ready_server_ms: T0, now: T0 }, { passesDone: 0 }), 'handback');
  assert.notEqual(early({ ok: true, holder: 'github', live: true, ready_server_ms: T0, now: T0 }, { passesDone: 0 }), leaseDecision({ ok: true, holder: 'github', live: true, ready_server_ms: T0, now: T0 }, { passesDone: 0 }));
});

test('a long pass stays covered by the background renew; a lease lost mid-pass is not published and stops the run', noSql, async () => {
  const clock = { t: T0 };
  const c = cloud(clock);
  const b = beats();
  const lines = [];
  const keeper = leaseKeeper({ client: c.client(), say: (s) => lines.push(s), every: b.every });
  // a 90-minute pass (a pool-list rebuild) with the heartbeat every 10 minutes: GitHub keeps it throughout
  const r = run(clock, keeper, { passSec: 0, during: async (pass) => { if (pass === 1) for (let i = 0; i < 9; i++) { clock.t += 10 * MIN; await b.tick(); } } });
  const res = await runLoop({ ...opts, maxPasses: 2 }, r.deps);
  await keeper.end();
  assert.equal(res.passes, 2); assert.equal(r.published.length, 2); assert.equal(keeper.stop, null);
  assert.equal(b.ms, 10 * MIN);
  assert.equal(c.row().holder, 'github'); assert.ok(c.row().expires_ms > clock.t);
  assert.equal(b.cancelled, 1, 'the heartbeat ends with the run');
  // without the heartbeat the same pass loses the lease to a waiting server, which takes it once it expires
  const clock2 = { t: T0 };
  const c2 = cloud(clock2);
  const server = c2.client();
  const b2 = beats();
  const l2 = [];
  const k2 = leaseKeeper({ client: c2.client(), say: (s) => l2.push(s), every: b2.every });
  const r2 = run(clock2, k2, { passSec: 0, during: async (pass) => {
    if (pass !== 2) return;
    clock2.t += 50 * MIN;                                       // the heartbeat did not run (a stalled runner): the lease expired
    assert.equal((await server.lease('take', 'server', 15)).ok, true);
    await b2.tick();                                            // the next renew finds the server holding it
  } });
  const res2 = await runLoop(opts, r2.deps);
  await k2.end();
  assert.equal(res2.passes, 2);
  assert.equal(r2.published.length, 1, 'pass 2 ran but was not published');
  assert.ok(r2.lines.includes('publish failed: refusing: the lease went to the server during this pass'), r2.lines.join('\n'));
  assert.ok(l2.includes('lease: taken by the server during the last pass (not published); server is primary: yes'));
  assert.equal(k2.stop, 'server'); assert.equal(c2.row().holder, 'server');
  assert.equal(r2.markers.at(-1), 'no');
});

test('fail open: no LIVE_API or key, the Worker down, refusing or unconfigured: the loop runs exactly as before', noSql, async () => {
  for (const [what, make] of [
    ['no client', () => null],
    ['the Worker down', (c) => { c.down = true; return c.client(); }],
    ['a wrong key (401)', (c) => c.client(crypto.randomBytes(32))],
    ['no key bound (503)', (c) => { delete c.env.LIVE_WRITE_KEY; return c.client(); }],
    ['no database bound (503)', (c) => { delete c.env.DB; return c.client(); }],
  ]) {
    const clock = { t: T0 };
    const c = cloud(clock);
    const lines = [], standby = [];
    const keeper = leaseKeeper({ client: make(c), say: (s) => lines.push(s), standby: (v) => standby.push(v), every: beats().every });
    const r = run(clock, keeper);
    const res = await runLoop(opts, r.deps);
    assert.equal(res.passes, 3, what); assert.equal(res.ok, 3, what); assert.equal(r.published.length, 3, what);
    assert.deepEqual(r.called, { restore: 1, guests: 4, apiAuth: 4 }, what);
    assert.equal(keeper.stop, null, what); assert.deepEqual(standby, [], what);
    assert.equal(lines.filter((l) => l.startsWith('lease: unread')).length, 1, `${what}: said once`);
  }
  // planted fault: a keeper that stops on an unread lease (fail closed) would leave the data stale while Cloudflare is down
  const closed = (L, o) => (leaseDecision(L, o) === 'unread' ? 'server' : leaseDecision(L, o));
  assert.notEqual(closed(null), leaseDecision(null));
});

// ---- the mirror ---------------------------------------------------------------------------------------------------------
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-mirror-'));
  spawnSync('git', ['init', '-q', dir]);
  const git = gitRunner(dir);
  const commit = (files) => {
    const lines = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, text]) => {
      const r = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: text, encoding: 'utf8' });
      return `100644 blob ${r.stdout.trim()}\t${n}`;
    });
    const tree = spawnSync('git', ['mktree'], { cwd: dir, input: lines.join('\n') + '\n', encoding: 'utf8' }).stdout.trim();
    return spawnSync('git', ['commit-tree', tree, '-m', 'made up'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@example.com', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@example.com' } }).stdout.trim();
  };
  return { dir, git, commit };
}
const sealed = (o, t) => JSON.stringify(seal(o, AES, { t }));

test('the mirror: a data commit\'s files go to /live blob by blob; unchanged ones are skipped; status.json follows the branch', noSql, async () => {
  const clock = { t: T0 };
  const c = cloud(clock);
  const g = repo();
  const client = c.client();
  const pushed = new Map();
  const hist = sealed({ h: 1 }, T0 - MIN);
  const one = g.commit({ 'live.json': sealed({ a: 1 }, T0), 'history.json': hist, 'status.json': JSON.stringify({ lock: 'mismatch', since: T0 }), 'README.md': 'not a data file' });
  let r = await pushTree({ client, git: g.git, ref: one, pushed });
  assert.deepEqual(r, { sent: 3, same: 0, older: 0, failed: 0, unread: false });
  assert.deepEqual([...c.bucket.m.keys()].sort(), ['history.json', 'live.json', 'status.json'], 'only allowlisted files');
  r = await pushTree({ client, git: g.git, ref: one, pushed });
  assert.deepEqual(r, { sent: 0, same: 3, older: 0, failed: 0, unread: false }, 'nothing sent twice');
  const requests = c.requests;
  const two = g.commit({ 'live.json': sealed({ a: 2 }, T0 + 6 * MIN), 'history.json': hist });
  r = await pushTree({ client, git: g.git, ref: two, pushed });
  assert.deepEqual(r, { sent: 1, same: 1, older: 0, failed: 0, unread: false });
  assert.equal(c.requests - requests, 2, 'one PUT and the status.json delete');
  assert.ok(!c.bucket.m.has('status.json'), 'the flag went with the branch');
  // a fresh process meets a newer copy in the mirror: counted older, never an error
  const three = g.commit({ 'live.json': sealed({ a: 0 }, T0 - 60 * MIN) });
  r = await pushTree({ client, git: g.git, ref: three, pushed: new Map() });
  assert.equal(r.older, 1); assert.equal(r.failed, 0);
  // the Worker down: counted, never thrown; an unknown ref: unread
  c.down = true;
  r = await pushTree({ client, git: g.git, ref: two, pushed: new Map() });
  assert.equal(r.failed, 3, 'two PUTs and the status.json delete'); assert.equal(r.sent, 0);
  assert.equal((await pushTree({ client, git: g.git, ref: 'f'.repeat(40) })).unread, true);
  assert.equal((await pushTree({ client, git: g.git, ref: '--output=/tmp/x' })).unread, true, 'never an option to git');
  assert.equal(mirrorLine({ sent: 1, same: 6, older: 0, failed: 2 }), 'live mirror: 1 sent, 6 unchanged, 0 older, 2 failed');
  // the keeper queues a push after each publish and reports at the start, on failures and at the end
  c.down = false;
  const lines = [];
  const keeper = leaseKeeper({ client, git: g.git, say: (s) => lines.push(s), every: beats().every });
  keeper.mirror(one); keeper.mirror(two); keeper.mirror(null);
  await keeper.end();
  // a fresh process: the mirror already holds a newer live.json (older), history.json as it is (unchanged), status.json is new
  assert.deepEqual(lines, ['live mirror: 1 sent, 1 unchanged, 1 older, 0 failed', 'live mirror this run: 2 pushes, 1 files sent, 0 failed']);
  assert.ok(publicOnly(lines));
});

test('the GitHub watchdog stands down for a live server lease and acts as before otherwise', async () => {
  const now = T0;
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[1]?.includes('/runs')) return { status: 0, stdout: JSON.stringify({ workflow_runs: [{ status: 'completed' }] }) };
    if (args[1] === '-H') return { status: 0, stdout: JSON.stringify({ lock: 1, t: now - 45 * MIN, iv: 'AAAA', ct: 'AAAA' }) };
    return { status: 0, stdout: '' };
  };
  const said = [];
  const a = await watchdog({ dryRun: false, repo: 'made-up/repo', branch: 'b', gh, say: (s) => said.push(s), now, lease: async () => ({ ok: true, holder: 'server', live: true, now }) });
  assert.equal(a.dispatched, false); assert.equal(a.primary, 'server');
  assert.equal(calls.length, 0, 'not even the run list is read');
  assert.ok(said.includes('watchdog: the lease is held by the server: server is primary; nothing to do'));
  for (const [what, lease] of [['unread', async () => null], ['throws', async () => { throw new Error('x'); }], ['github holds', async () => ({ holder: 'github', live: true })], ['expired server', async () => ({ holder: 'server', live: false })]]) {
    calls.length = 0;
    const r = await watchdog({ dryRun: false, repo: 'made-up/repo', branch: 'b', gh, say: () => {}, now, lease });
    assert.equal(r.dispatched, true, what);
  }
  assert.ok(publicOnly(said));
});

test('scripts/loop.mjs wires it: live mode on GitHub only, the publish refused after a loss, green on a stop, cf-watchdog counted', () => {
  const src = fs.readFileSync(new URL('../scripts/loop.mjs', import.meta.url), 'utf8');
  assert.match(src, /if \(!dryRun && arg\('--host', ''\) !== 'server'\) \{/);
  assert.match(src, /client = liveClient\(\{ base: process\.env\.LIVE_API, key: liveWriteKey\(keys\) \}\)/);
  assert.match(src, /if \(lease\?\.lost\) throw new Error\('refusing: the lease went to the server during this pass'\);/);
  assert.match(src, /if \(!d\) lease\?\.mirror\(pr\?\.commit\);/);
  assert.match(src, /if \(lease\.stop\) res\.exitCode = 0;/);
  assert.match(src, /by === 'watchdog' \|\| by === 'cf-watchdog'/);
  // the start check comes before the restore, and each later check before its pass
  const i = src.indexOf("if (deps.lease && (await deps.lease.before({ passesDone: 0 })) === 'stop')"), j = src.indexOf('if (restore) {\n    const r0 = now();');
  assert.ok(i > 0 && j > i, 'the lease is read before the restore');
  assert.match(src, /if \(deps\.lease && i > 0 && \(await deps\.lease\.before\(\{ passesDone: i \}\)\) === 'stop'\) \{ marker\('no'\); break; \}\n {4}i\+\+;/);
});
