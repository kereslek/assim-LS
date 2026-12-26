// The scans' pace on GitHub and its Actions-minutes budget (loop/PACE, loop/pace.mjs, loop.yml, watchdog.yml, the Worker's cron; HANDOVER.md
// 2.3 "Pace on GitHub"): at economy pace no starter can bring the endless loop back, at most three scans a day run, the unit tests
// run once per pinned commit, the guard drops to one scan a day over 2,000 minutes a month, every scheduled workflow fits the
// budget, and the server's loop stays at full pace. loop.yml runs here step by step in a small emulator (test/fakes/actions.mjs)
// against made-up scripts and a made-up GitHub on 127.0.0.1. Each check also runs against planted faults.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as P from '../loop/pace.mjs';
import * as W from '../worker/api.mjs';
import { watchdogDecision } from '../scripts/loop.mjs';
import { staleMaxMs, STALE_MAX_MS, carryStale } from '../lib/pools.mjs';
import { fetchVolumes } from '../lib/feehist.mjs';
import { parseJob, runJob } from './fakes/actions.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const MIN = 60e3, H = 60 * MIN, D = 24 * H, at = (s) => Date.parse(s + ':00Z');
const LOOP = read('.github/workflows/loop.yml');

// ---- the switch, the slots, the decision ----------------------------------------------------------------------------------
test('loop/PACE: one word, notes with #; anything but `full` is economy; the file says economy or full', () => {
  assert.equal(P.readPace('full\n'), 'full'); assert.equal(P.readPace('# full\neconomy\n'), 'economy'); assert.equal(P.readPace('# notes\n\n  full  \n'), 'full');
  for (const x of ['', null, 'Full', 'fast', 'full economy', 'full\neconomy', '<html>404</html>']) assert.equal(P.readPace(x), 'economy', String(x));
  const words = read('loop/PACE').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  assert.ok(words.length === 1 && ['economy', 'full'].includes(words[0]), 'the switch holds one of the two words');
});

test('the slots, and who scans when: due once a slot, never by a successor, never within 3.5 hours; by hand always; over the budget once a day', () => {
  assert.equal(P.slotStart(at('2026-12-27T04:59')), at('2026-12-26T21:00')); assert.equal(P.slotStart(at('2026-12-27T05:00')), at('2026-12-27T05:00'));
  assert.equal(P.slotAfter(at('2026-12-27T21:00')), at('2026-12-28T05:00')); assert.equal(P.slotStart(at('2026-12-27T04:00'), [5]), at('2026-12-26T05:00'));
  const go = (o) => P.decide({ pace: 'economy', by: 'cf-schedule', now: at('2026-12-27T13:10'), lastScan: at('2026-12-27T05:12'), ...o }).go;
  assert.equal(go({}), true);
  assert.equal(go({ lastScan: at('2026-12-27T13:02') }), false, 'this slot has its scan');
  assert.equal(go({ lastScan: at('2026-12-27T10:00') }), false, 'one 3 hours ago'); assert.equal(go({ now: at('2026-12-27T14:00'), lastScan: at('2026-12-27T10:00') }), true);
  for (const by of ['watchdog', 'cf-watchdog', 'cf-schedule', 'schedule', 'anything']) assert.equal(go({ by, now: at('2026-12-27T20:59'), lastScan: at('2026-12-27T13:02') }), false, by);
  assert.equal(go({ by: 'self', lastScan: null }), false, 'an old successor never scans');
  assert.equal(go({ by: 'manual', lastScan: at('2026-12-27T13:09') }), true);
  assert.equal(go({ lastScan: null }), true, 'not known: scan (the starters keep the pace)');
  assert.equal(go({ over: true }), false, 'over the budget: the 05:00 scan was today'); assert.equal(go({ over: true, lastScan: at('2026-12-26T21:12') }), true);
  assert.equal(P.decide({ pace: 'full', by: 'self', now: 0 }).go, true);
  assert.equal(P.nextData(at('2026-12-27T05:02')), at('2026-12-27T13:20')); assert.equal(P.nextData(at('2026-12-27T05:02'), true), at('2026-12-28T05:20'));
});

// ---- the minutes ------------------------------------------------------------------------------------------------------------
test('the guard: whole minutes per job, 7 days × 30 / 7, the days before 26 Dec at the plan\'s pace, the old heavy days not counted', () => {
  const j = (s, e, o = {}) => ({ status: 'completed', conclusion: 'success', started_at: s, completed_at: e, ...o });
  assert.equal(P.jobMinutes([j('2026-12-27T05:00:00Z', '2026-12-27T05:00:20Z'), j('2026-12-27T05:00:00Z', '2026-12-27T05:10:01Z')], 0), 1 + 11);
  assert.equal(P.jobMinutes([j('2026-12-27T05:00:00Z', '2026-12-27T05:00:00Z', { conclusion: 'skipped' }), { status: 'queued', started_at: '2026-12-27T05:00:00Z' }], at('2026-12-27T09:00')), 0);
  assert.equal(P.jobMinutes([{ status: 'in_progress', started_at: '2026-12-27T05:00:00Z', completed_at: null }], at('2026-12-27T05:07')), 7);
  const late = P.BUDGET.from + 30 * D;
  assert.equal(P.countedFrom(late), late - 7 * D);
  assert.deepEqual(P.projection(466, late), { days: 7, month: 1997, over: false }); assert.equal(P.projection(467, late).over, true);
  // the first day: 60 minutes of a first scan are one day's, not the week's; before the start nothing counts at all
  const first = P.projection(60, P.BUDGET.from + 0.5 * D);
  assert.ok(first.month > 1600 && first.month < 2000 && !first.over, String(first.month));
  assert.equal(P.projection(0, P.BUDGET.from - H).over, false);
  // a real overrun is seen on the first day too: the old loop's 1,400 minutes a day
  assert.equal(P.projection(1400, P.BUDGET.from + 1 * D).over, true);
  // planted fault: the bare 7-day extrapolation of half a day's 60 minutes would have tipped it
  assert.ok((60 / 0.5) * 30 > P.BUDGET.month);
  const u = (m, now) => ({ minutes: m, runs: 9, unread: 0, projection: P.projection(m, now) });
  assert.equal(P.guardLine(u(385, late)), 'github minutes: 385 in 7 days, about 1,650 a month, budget 2,000');
  assert.match(P.guardLine(u(2500, late)), / · OVER: one scan a day/); assert.match(P.guardLine(null), /unread/);
});

// a made-up GitHub: runs with jobs, live.json's envelope head, the run list by workflow
async function gitHub({ runs = [], liveT = null, good = {}, down = false } = {}) {
  const seen = [], posts = [];
  const srv = http.createServer((q, r) => {
    let body = '';
    q.on('data', (d) => { body += d; });
    q.on('end', () => {
      seen.push(q.url);
      const send = (x, c = 200) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(typeof x === 'string' ? x : JSON.stringify(x)); };
      if (down) return send('{}', 503);
      const u = new URL(q.url, 'http://x'), p = u.pathname.replace('/repos/made-up/repo', '');
      if (q.method === 'POST') { posts.push([p, JSON.parse(body)]); r.writeHead(204); return r.end(); }
      if (p === '/actions/runs') { const from = Date.parse(u.searchParams.get('created').replace('>=', '')), page = Number(u.searchParams.get('page')); return send({ workflow_runs: runs.filter((x) => x.t >= from).slice((page - 1) * 100, page * 100).map((x) => ({ id: x.id })) }); }
      const m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(p);
      if (m) { const x = runs.find((y) => String(y.id) === m[1]); return send({ jobs: x.jobs || [{ status: 'completed', conclusion: 'success', started_at: new Date(x.t).toISOString(), completed_at: new Date(x.t + x.min * MIN).toISOString() }] }); }
      if (p === '/contents/live.json') return liveT == null ? send('{}', 404) : send(`{"lock":1,"t":${liveT},"iv":"AAAA","ct":"AAAA"}`);
      const w = /^\/actions\/workflows\/([\w-]+\.yml)\/runs$/.exec(p);
      if (w) return send({ workflow_runs: good[w[1]] ? [{ run_started_at: new Date(good[w[1]]).toISOString() }] : [] });
      return send('{}', 404);
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, seen, posts, gh: P.api({ token: 'made-up', repo: 'made-up/repo', base }), close: () => new Promise((ok) => { srv.closeAllConnections?.(); srv.close(ok); }) };
}

test('plan: the public line, over the budget only the 05:00 slot scans; the API unread changes nothing; a failed read is not a scan', async () => {
  const now = P.BUDGET.from + 20 * D + 13 * H + 5 * MIN, last = P.BUDGET.from + 20 * D + 5 * H + 3 * MIN; // 13:05, the last scan at 05:03
  const runs = (n, min) => Array.from({ length: n }, (_, i) => ({ id: i + 1, t: now - i * H, min }));
  const run = async (o, by = 'cf-schedule') => { const g = await gitHub({ liveT: last, ...o }), said = []; const p = await P.plan({ pace: 'economy', by, gh: g.gh, now, say: (s) => said.push(s) }); await g.close(); return { ...p, said, seen: g.seen }; };
  const ok = await run({ runs: runs(105, 3) });
  assert.equal(ok.said[0], 'github minutes: 315 in 7 days, about 1,350 a month, budget 2,000');
  assert.deepEqual([ok.go, ok.over, ok.every_h, ok.list_skip], [true, false, 8, 'gecko']); assert.equal(ok.next_s, (P.BUDGET.from + 20 * D + 21 * H + 20 * MIN - now) / 1000);
  assert.ok(ok.seen.length < 110, 'one request a run, two pages, one file');
  const over = await run({ runs: runs(105, 5) });
  assert.deepEqual([over.go, over.over, over.every_h], [false, true, 24]); assert.match(over.said.join('\n'), /scan now: no \(this slot has its scan\); the next one from 05:00 UTC/);
  assert.equal((await run({ runs: runs(105, 5) }, 'manual')).go, true);
  // days older than the week, and anything before the start, are never asked for
  assert.equal((await run({ runs: [...runs(5, 2), { id: 99, t: now - 8 * D, min: 5000 }] })).over, false);
  const down = await run({ down: true });
  assert.deepEqual([down.go, down.over], [true, false]); assert.match(down.said[0], /unread/);
  for (const r of [ok, over, down]) assert.ok(r.said.every((s) => !/0x|made-up|token/i.test(s)));
  // planted fault: a plan that ignores the guard scans at 13:05 all the same
  assert.equal(P.decide({ pace: 'economy', by: 'cf-schedule', now, lastScan: last, over: false }).go, true);
});

test('the copies\' fallback: nothing while the last good ones are under 26 hours old, else a backup (which starts the off-site copy)', async () => {
  const now = at('2026-12-28T15:40');
  const run = async (good, dryRun = false) => { const g = await gitHub({ good }); const r = await P.copies({ gh: g.gh, ref: 'made-up-branch', now, dryRun, say: () => {} }); await g.close(); return [r, g.posts]; };
  assert.deepEqual(await run({ 'backup.yml': now - 3 * H, 'offsite.yml': now - 3 * H }), [{ 'backup.yml': 'fresh', 'offsite.yml': 'fresh' }, []]);
  assert.deepEqual(await run({ 'backup.yml': now - 27 * H, 'offsite.yml': now - 27 * H }), [{ 'backup.yml': 'started', 'offsite.yml': 'follows' }, [['/actions/workflows/backup.yml/dispatches', { ref: 'made-up-branch', inputs: { by: 'loop' } }]]]);
  assert.deepEqual((await run({ 'backup.yml': now - 3 * H, 'offsite.yml': now - 40 * H }))[1], [['/actions/workflows/offsite.yml/dispatches', { ref: 'made-up-branch', inputs: { mode: 'run' } }]]);
  assert.deepEqual(await run({}, true), [{ 'backup.yml': 'due', 'offsite.yml': 'due' }, []]);
});

// ---- the Worker's cron: the same rules -------------------------------------------------------------------------------------
test('the Worker keeps the same switch and slots as loop/pace.mjs, with a longer gap than the run\'s own check', () => {
  assert.deepEqual([...W.PACE.slots], [...P.ECONOMY.slots]);
  assert.ok(W.PACE.gapMs >= P.ECONOMY.scanGapMs + 20 * MIN, 'a run the Worker starts is never found too early by its own check');
  for (let t = at('2026-12-26T00:00'); t < at('2026-12-29T00:00'); t += 7 * MIN) assert.equal(W.slotStart(t), P.slotStart(t));
  for (const x of ['full', '# a\nfull\n', 'economy', '', 'x', 'full full']) assert.equal(W.readPace(x), P.readPace(x));
  assert.match(W.PACE.url, /^https:\/\/raw\.githubusercontent\.com\/kereslek\/assim-LS\/claude\/ecstatic-dirac-wkrqja\/loop\/PACE$/);
  assert.ok(LOOP.includes(`cf-watchdog, ${W.PACE.by}]`), 'loop.yml takes the name the Worker starts it by');
});

// ---- every way a loop run starts, over a week of made-up time ------------------------------------------------------------------
// The Worker every 10 minutes (its lease rule and slotDue), watchdog.yml at 05:29, 13:29 and 21:29 (watchdogDecision with staleMin; lookLate: GitHub's cron late by so much), and
// a successor where loop.yml would dispatch one. Each run bills ceil(minutes): 1 when it stands down, 11 for a scan, 25 when the
// scan rebuilds the list (every 6th). server(t): the home server holds the lease (and publishes). rules: planted faults.
function week({ pace = 'economy', server = () => false, days = 7, starts = [], over = false, scanMin = 11, rules = {} } = {}) {
  const R = { slotDue: W.slotDue, idleMs: W.LIVE.idleMs, decide: P.decide, staleMin: null, lookLate: 0, successor: (p) => p === 'full', ...rules };
  const t0 = at('2027-01-04T00:00'), runs = [], queue = starts.map((s) => ({ ...s }));
  let live = t0 - 3 * H, leaseEnd = t0 - 3 * H, busy = 0, sent = -Infinity;
  const start = (t, by) => {
    const d = R.decide({ pace, by, now: t, lastScan: live, over }), end = t + (d.go ? (pace === 'full' ? 325 : runs.filter((r) => r.go).length % 6 === 5 ? 25 : scanMin) : 1) * MIN;
    runs.push({ t, by, go: d.go, min: Math.round((end - t) / MIN) });
    busy = end;
    if (d.go) { live = pace === 'full' ? end : t; leaseEnd = end + 40 * MIN; if (R.successor(pace)) queue.push({ t: end, by: 'self' }); }
  };
  for (let t = t0; t < t0 + days * D; t += MIN) {
    if (server(t)) { live = t; leaseEnd = t + 15 * MIN; }
    if (t < busy) continue;
    const q = queue.findIndex((x) => x.t <= t);
    if (q >= 0) { start(t, queue.splice(q, 1)[0].by); continue; }
    if ((t - t0) % (10 * MIN) === 0 && !server(t) && t - leaseEnd > R.idleMs && t - sent >= W.LIVE.rateMs) {
      const last = runs.length ? runs.at(-1).t : t0 - 3 * H;
      if (pace === 'full' || R.slotDue(t, last)) { sent = t; start(t, 'cf-schedule'); continue; }
    }
    const day = (t - t0) % D;
    if ([5, 13, 21].some((h) => day === ((h * H + 29 * MIN + R.lookLate) % D)) && !server(t) && watchdogDecision({ active: 0, live: 'present', t: live, now: t, staleMin: R.staleMin ?? P.staleMin(pace, t) }).dispatch) start(t, 'watchdog');
  }
  const scans = runs.filter((r) => r.go), month = (runs.reduce((a, r) => a + r.min, 0) / days) * 30;
  let gap = 0;
  for (let i = 1; i < scans.length; i++) gap = Math.max(gap, (scans[i].t - scans[i - 1].t) / H);
  return { runs, scans: scans.length / days, month, gap, idle: runs.length - scans.length };
}

test('a week of starters: three evenly spaced scans a day, no wasted run; a successor, a flood of starts, an old Worker or a lost one never make it more', () => {
  const w = week();
  assert.equal(w.scans, 3); assert.equal(w.idle, 0); assert.ok(w.gap <= 8.2, String(w.gap)); assert.ok(w.month < 1300, String(w.month));
  assert.deepEqual([...new Set(w.runs.map((r) => new Date(r.t).toISOString().slice(11, 15)))].sort(), ['05:0', '13:0', '21:0']);
  // the old loop's last successor, a hand-back, and a start every hour: the scans stay at three a day
  const flood = week({ starts: Array.from({ length: 168 }, (_, i) => ({ t: at('2027-01-04T00:00') + i * H, by: i % 2 ? 'self' : 'watchdog' })) });
  assert.ok(flood.scans <= 3.2, String(flood.scans));
  // a Worker that still has the old rule (idle over an hour → start, every 30 minutes at most), until its deploy: the run's own
  // check keeps the scans at three a day; each start it did not need costs its one minute
  const old = week({ rules: { slotDue: () => true } });
  assert.ok(old.scans <= 3.2 && old.runs.filter((r) => !r.go).every((r) => r.min === 1) && old.month < 2600, `${old.scans} scans, ${old.month} min`);
  // the Worker's cron gone (its GitHub token refused, 25 Dec 2026): watchdog.yml makes every scan
  const lost = week({ rules: { idleMs: Infinity } });
  assert.ok(lost.scans >= 2.8 && lost.scans <= 3, String(lost.scans)); assert.ok(lost.gap <= 8.2, String(lost.gap)); // all three, half an hour late
  assert.ok(week({ rules: { idleMs: Infinity, staleMin: 600 } }).gap > 8.2, 'planted: the limit of 10 hours skipped slots');
  // GitHub's cron hours late (26 Dec 2026: the 05:29 look came at 11:48): no run without a scan, and the Worker still makes every slot
  for (let l = 0; l < 8 * H; l += 20 * MIN) {
    const late = week({ rules: { lookLate: l } });
    assert.ok(late.idle === 0 && late.scans === 3 && late.gap <= 8.2, `${l / H} h late: ${late.idle} idle, gap ${late.gap}`);
    const alone = week({ rules: { lookLate: l, idleMs: Infinity } });
    assert.ok(alone.idle === 0 && alone.scans >= 2.7, `${l / H} h late, the Worker lost: ${alone.idle} idle, ${alone.scans} scans`);
  }
  const old300 = week({ rules: { lookLate: 6 * H + 19 * MIN, staleMin: 300 } });
  assert.ok(old300.idle > 0 && old300.gap > 8.5, `planted: the fixed 300 minutes, ${old300.idle} idle, gap ${old300.gap}`);
  // over the budget: one scan a day
  const slow = week({ over: true });
  assert.ok(slow.scans <= 1.2 && slow.month < 560, /* the looks after the two skipped slots bill a minute each */ `${slow.scans}, ${slow.month}`);
});

test('a server holding the lease: GitHub stands by; when it disappears GitHub scans within two hours of the next due moment, at economy pace', () => {
  assert.equal(week({ server: () => true }).runs.length, 0);
  const gone = at('2027-01-06T09:30'), w = week({ server: (t) => t < gone });
  assert.ok(w.runs.every((r) => r.t > gone)); assert.ok(w.runs[0].t - gone <= 5 * H, 'the 13:00 slot'); assert.ok(w.scans <= 3);
  // it comes and goes every two hours for a week: never more than three scans a day
  const flap = week({ server: (t) => Math.floor(t / (2 * H)) % 2 === 0 });
  assert.ok(flap.scans <= 3 && flap.month < 1300, `${flap.scans}, ${flap.month}`);
});

test('full pace is the loop as before; planted faults in the rules bring thousands of minutes and are caught', () => {
  assert.ok(week({ pace: 'full' }).month > 40_000);
  const caught = (rules) => week({ rules }).month > 2000 || week({ rules }).scans > 3.2;
  assert.ok(caught({ successor: () => true, decide: () => ({ go: true }) }), 'a successor in economy mode');
  assert.ok(caught({ staleMin: 20, decide: () => ({ go: true }), slotDue: () => true }), 'a stale limit of 20 minutes and the old idle rule');
  assert.ok(caught({ slotDue: () => true, decide: ({ lastScan, now }) => ({ go: now - lastScan > H }) }), 'the slot forgotten');
  // each guard holds alone: a dispatched successor stands down by itself
  assert.equal(caught({ successor: () => true }), false);
});

// ---- loop.yml, run step by step --------------------------------------------------------------------------------------------
const SHA1 = 'a'.repeat(40), SHA2 = 'b'.repeat(40);
// One made-up runner over several runs: the caches live on. files(): the pinned code and the loop folder, made up.
function runner(yml = LOOP) {
  const cache = new Map(), rec = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lps-pace-')), 'rec'), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-pace-bin-'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash\necho "gh $*" >> "${rec}"\n`, { mode: 0o755 });
  let id = 0;
  async function run({ by = 'cf-schedule', mode = 'live', pace = 'economy', pin = SHA1, liveT = Date.now() - 9 * H, runs = [], loop = {}, testsPass = true } = {}) {
    fs.writeFileSync(rec, '');
    const g = await gitHub({ liveT, runs });
    const checkout = (w, dir) => {
      const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
      const note = (what) => `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(rec)}, ${what} + '\\n');\n`;
      if (w.path !== 'pinned') {
        put('loop/PIN', pin + '\n'); put('loop/PACE', `# made up\n${pace}\n`); put('loop/pace.mjs', read('loop/pace.mjs'));
        put('loop/lists.mjs', note("`lists ${process.argv.slice(2).join(' ')}`") + `if (process.argv[2] === 'save') { fs.mkdirSync(process.argv[4], { recursive: true }); fs.writeFileSync(process.argv[4] + '/lists.json', process.env.PLAIN_LISTS ? '{"v":1}' : '{"lock":1,"t":1}'); }\n`);
        return;
      }
      assert.equal(w.ref, pin);
      put('loop/PIN', 'x\n'); put('test/a.test.mjs', note("'tests'") + (testsPass ? '' : "throw new Error('made-up failure');\n"));
      put('scripts/publish-data.mjs', note("`publish ${process.argv.slice(2).join(' ')}`"));
      put('scripts/loop.mjs', note("`loop ${process.argv.slice(2).join(' ')} | every=${process.env.SCAN_EVERY_H} skip=${process.env.POOLS_SKIP}`") // 'live-push'
        + `if (process.argv[2] !== 'live-push') { fs.mkdirSync('out/loop', { recursive: true }); fs.mkdirSync('out/data', { recursive: true }); fs.mkdirSync('out/cache', { recursive: true });
fs.writeFileSync('out/cache/x.json', '{}'); fs.writeFileSync('out/data/live.json', '{}'); fs.writeFileSync('out/loop/successor', 'yes\\n'); fs.writeFileSync('out/loop/alarm', ${JSON.stringify(loop.alarm ?? 'ok')});
${loop.standby ? "fs.writeFileSync('out/loop/standby', 'yes');" : ''} const n = fs.readFileSync(${JSON.stringify(rec)}, 'utf8').split('loop --mode').length - 1; process.exit(n <= ${loop.failFirst ?? 0} ? 1 : 0); }\n`);
    };
    const r = await runJob(yml, { checkout, cache, ctx: { inputs: { mode, by }, github: { run_id: String(++id), token: 'made-up' }, secrets: {} },
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_API_URL: g.base, GITHUB_REPOSITORY: 'made-up/repo', RETRY_S: '0', ...(loop.plainLists ? { PLAIN_LISTS: '1' } : {}) } });
    await g.close();
    const did = fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean);
    return { ...r, did, n: (p) => did.filter((l) => l.startsWith(p)).length };
  }
  return { run, cache };
}
const SELF = 'gh workflow run loop.yml', COPY = 'gh workflow run backup.yml';

test('loop.yml at economy pace: one scan, published, caches and sealed lists kept, one sealed copy, no successor; the tests run once per commit', async () => {
  const R = runner();
  const a = await R.run();
  assert.equal(a.failed, false, a.log.join('\n'));
  assert.deepEqual([a.n('tests'), a.n('loop --mode live'), a.n(SELF), a.n(COPY), a.n('lists open'), a.n('lists save')], [1, 1, 0, 1, 1, 1]);
  const cmd = a.did.find((l) => l.startsWith('loop --mode live'));
  assert.match(cmd, /--max-passes 1 --deadline-min 60 .*\| every=8 skip=gecko$/); assert.match(cmd, /--spacing \d{4,5} /);
  assert.ok(a.log.includes('successor dispatched: no (economy pace: one scan a run)'));
  assert.ok(a.did.indexOf(a.did.find((l) => l.startsWith('publish'))) < a.did.indexOf(a.did.find((l) => l.startsWith(COPY))), 'the copy holds what was just published');
  assert.deepEqual([...R.cache.keys()], [`tests-ok-${SHA1}`, 'loop-cache-1', 'loop-lists-1']);
  assert.match(a.log.join('\n'), /^github minutes: \d+ in 7 days, about [\d,]+ a month, budget 2,000/m);
  // the next run of the same commit skips the tests; a new commit runs them; a commit whose tests fail scans nothing and leaves no marker
  const b = await R.run();
  assert.deepEqual([b.n('tests'), b.n('loop --mode live')], [0, 1]);
  const c = await R.run({ pin: SHA2 });
  assert.deepEqual([c.n('tests'), c.n('loop --mode live')], [1, 1]);
  const bad = runner(), d = await bad.run({ testsPass: false });
  assert.deepEqual([d.failed, d.n('loop --mode live'), d.n(COPY), d.n(SELF), [...bad.cache.keys()].some((k) => k.startsWith('tests-ok'))], [true, 0, 0, 0, false]);
});

test('loop.yml: a run nobody is due for, an old successor and a week over the budget end in the first step; by hand it scans', async () => {
  const R = runner(), none = (r) => { assert.equal(r.failed, false); assert.deepEqual(r.did, []); assert.ok(r.steps.slice(3).every((s) => !s.ran), 'every later step skipped'); };
  none(await R.run({ by: 'self' }));
  none(await R.run({ liveT: Date.now() - 5 * MIN }));
  const busy = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, t: Math.max(P.BUDGET.from, Date.now()) + 0 * i, min: 100 }));
  const real = Date.now() >= P.BUDGET.from + H; // before the start nothing is counted: the unit test above covers the guard then
  if (real) { const o = await R.run({ runs: busy.map((x, i) => ({ ...x, t: Date.now() - i * MIN })), liveT: P.slotStart(Date.now(), [5]) + MIN }); none(o); assert.match(o.log.join('\n'), /OVER/); }
  assert.equal((await R.run({ by: 'manual', liveT: Date.now() - 5 * MIN })).n('loop --mode live'), 1);
});

test('loop.yml: a short failure is tried once more, a wrong passphrase is not; the server primary: nothing kept, copied or started; plain lists never leave', async () => {
  const f = await runner().run({ loop: { failFirst: 1 } });
  assert.deepEqual([f.failed, f.n('loop --mode live'), f.n(COPY)], [false, 2, 1]);
  const g = await runner().run({ loop: { failFirst: 9 } });
  assert.deepEqual([g.failed, g.n('loop --mode live'), g.n(SELF)], [true, 2, 0]);
  const m = await runner().run({ loop: { failFirst: 9, alarm: 'mismatch' } });
  assert.deepEqual([m.n('loop --mode live'), m.n(COPY)], [1, 0]);
  const R = runner(), s = await R.run({ loop: { standby: true } });
  assert.deepEqual([s.n('loop --mode live'), s.n('publish'), s.n(COPY), s.n(SELF), s.n('lists save')], [1, 0, 0, 0, 0]);
  const L = runner(); await L.run({ loop: { plainLists: true } });
  assert.equal([...L.cache.keys()].some((k) => k.startsWith('loop-lists')), false);
});

test('loop.yml at full pace: the long loop, its copies and its successor, as before; a rehearsal starts nothing', async () => {
  const a = await runner().run({ pace: 'full', by: 'self' });
  assert.deepEqual([a.n('loop --mode live'), a.n(SELF), a.n('lists')], [1, 1, 0]);
  assert.match(a.did.find((l) => l.startsWith('loop --mode live')), /--spacing 360 --deadline-min 320 --pass-timeout-min 50 --list-file out\/pools-ethereum\.json --list-max-age-min 360 --list-timeout-min 90 \| every= skip=$/);
  const r = await runner().run({ mode: 'rehearsal', by: 'manual' });
  assert.deepEqual([r.n(SELF), r.n(COPY), r.n('lists')], [0, 0, 0]);
});

test('planted faults in loop.yml are caught: a successor at economy pace, tests skipped for a new commit, the due check dropped', async () => {
  const swap = (a, b) => { assert.ok(LOOP.includes(a), a); return LOOP.replaceAll(a, b); };
  const f1 = await runner(swap(`          if [ "$PACE" != full ]; then echo 'successor dispatched: no (economy pace: one scan a run)'; exit 0; fi\n`, '')).run();
  assert.equal(f1.n(SELF), 1, 'seen by the no-successor check');
  // the marker's key without the commit, and the text check gone: a new commit's tests are skipped
  const R2 = runner(swap('key: tests-ok-${{ steps.pin.outputs.sha }}', 'key: tests-ok-any').replace('[ "$(cat tests-ok/sha 2>/dev/null)" = "$SHA" ]', '[ -s tests-ok/sha ]'));
  await R2.run(); assert.equal((await R2.run({ pin: SHA2 })).n('tests'), 0, 'seen by the new-commit check');
  // either of the two alone still runs them
  const R3 = runner(swap('key: tests-ok-${{ steps.pin.outputs.sha }}', 'key: tests-ok-any'));
  await R3.run(); assert.equal((await R3.run({ pin: SHA2 })).n('tests'), 1);
  const f4 = await runner(swap("if: env.GO == 'yes'\n        working-directory: pinned\n        env:", "if: env.MODE == 'live'\n        working-directory: pinned\n        env:")).run({ by: 'self' });
  assert.ok(f4.failed || f4.n('loop --mode live') > 0, 'seen by the nothing-ran check');
});

// ---- the whole budget -------------------------------------------------------------------------------------------------------
// The billed minutes of one run of each scheduled workflow (measured 18-25 Dec 2026, rounded up), and the monthly total of the crons as
// the files have them plus three scans a day with a sealed and an off-site copy each. A cron added or quickened past the plan fails here.
const RUN_MIN = { 'backtest.yml': 48, 'live-audit.yml': 27, 'restore-drill.yml': 2, 'leak.yml': 2, 'prune.yml': 1, 'site-check.yml': 1, 'watchdog.yml': 1, 'backup-trim.yml': 1 };
function cronRuns(expr) { // runs a 30-day month of a 5-field cron
  const [m, h, dom, mon, dow] = expr.split(/\s+/), n = (f, lo, hi) => { const s = new Set(); for (const p of f.split(',')) { const [r, step] = p.split('/'), [a, b] = r === '*' ? [lo, hi] : r.split('-').map(Number); for (let x = a; x <= (b ?? (step ? hi : a)); x += Number(step || 1)) s.add(x); } return s.size; };
  assert.equal(mon, '*');
  return n(m, 0, 59) * n(h, 0, 23) * (dow !== '*' ? n(dow, 0, 6) * (30 / 7) : dom !== '*' ? n(dom, 1, 31) : 30);
}
const crons = (yml) => [...yml.matchAll(/^ {4}- cron: '([^']+)'/gm)].map((m) => m[1]);
function monthly(files) {
  // 90 scans, 15 of them rebuilding the pool list (measured 25 Dec 2026: 10 and 25 minutes, one more for a day's work at 8-hour gaps),
  // each with a sealed copy and an off-site one
  let sum = 75 * 11 + 15 * 25 + 90 * (1 + 1.6);
  for (const [f, y] of Object.entries(files)) for (const c of crons(y)) { assert.ok(RUN_MIN[f], `${f}: a schedule with no measured minutes`); sum += cronRuns(c) * RUN_MIN[f]; }
  return sum;
}
test('the schedules together: at most about 1,750 minutes a month; the loop, the copies and the probes have no cron; a quicker cron is caught', () => {
  const dir = path.join(ROOT, '.github', 'workflows'), files = Object.fromEntries(fs.readdirSync(dir).map((f) => [f, read(`.github/workflows/${f}`)]));
  const m = monthly(files);
  assert.ok(m > 1000 && m <= 1750, `${Math.round(m)} minutes a month`);
  for (const f of ['loop.yml', 'backup.yml', 'offsite.yml', 'probes.yml', 'pools.yml', 'site.yml']) assert.deepEqual(crons(files[f]), [], f);
  assert.ok(!/^ {2}push:/m.test(files['probes.yml']) && !/^ {2}push:/m.test(files['pools.yml']));
  assert.equal(cronRuns('29 5,13,21 * * *'), 90); assert.equal(cronRuns('7-59/20 * * * *'), 2160); assert.equal(cronRuns('41 6 1,15 * *'), 2);
  // planted faults: the daily live audit back, the watchdog every 20 minutes
  assert.ok(monthly({ ...files, 'live-audit.yml': files['live-audit.yml'].replace('43 6 8,22 * *', '43 6 * * *') }) > 1750);
  assert.ok(monthly({ ...files, 'watchdog.yml': files['watchdog.yml'].replace('29 5,13,21 * * *', '7-59/20 * * * *') }) > 1750);
});

test('the workflow files stay readable YAML: no plain one-line value with a colon and a space in it (GitHub would refuse the whole file)', () => {
  const dir = path.join(ROOT, '.github', 'workflows');
  const bad = (y) => { let deep = null; return y.split('\n').filter((l) => {
    const ind = /^ */.exec(l)[0].length;
    if (deep !== null && (ind > deep || !l.trim())) return false; // inside a | block
    deep = /:\s*[|>][-+]?\s*(#.*)?$/.test(l) ? ind : null;
    const m = /^ *(?:- )?[\w-]+: +([^'"\[{|>#&*!%@`].*)$/.exec(l);
    return !!m && /: /.test(m[1].replace(/\s#.*$/, ''));
  }); };
  for (const f of fs.readdirSync(dir)) assert.deepEqual(bad(read(`.github/workflows/${f}`)), [], f);
  // planted fault: the step name that broke loop.yml while this was built
  assert.equal(bad(LOOP.replace('(full pace, backup.yml now', '(full pace: backup.yml now')).length, 1);
});

test('watchdog.yml: after each slot, its stale limit from the pace, the copies\' fallback; the limit fits the slots', () => {
  const y = read('.github/workflows/watchdog.yml'), steps = parseJob(y).steps;
  assert.ok(crons(y).length === 1 && cronRuns(crons(y)[0]) <= 90);
  const [cm, ch] = crons(y)[0].split(' ');
  assert.deepEqual(ch.split(',').map(Number), [...P.ECONOMY.slots], 'one look after each slot'); assert.ok(Number(cm) >= 20 && Number(cm) <= 45, 'after the Worker had its chance');
  assert.match(y, /stale=\$\(node loop\/pace\.mjs stale-min\)/); assert.match(y, /STALE_MIN: \$\{\{ steps\.pin\.outputs\.stale \}\}/);
  assert.ok(steps.some((s) => /pace\.mjs copies --dry-run/.test(s.run || '')));
  // whenever GitHub makes the look: a slot that had its scan (up to an hour into it) never starts a run, a missed slot does
  const fits = (limit) => { for (let l = 25 * MIN; l < 8 * H; l += 5 * MIN) for (const h of P.ECONOMY.slots) {
    const slot = at('2026-12-27T00:00') + h * H, now = slot + l, stale = (scan) => (now - scan) / MIN > limit(now);
    if ([0, 20, 60].some((m) => m * MIN <= l && stale(slot + m * MIN)) || ![8, 7].every((g) => stale(slot - g * H))) return false;
  } return true; };
  assert.ok(fits((now) => P.staleMin('economy', now))); assert.equal(P.staleMin('full', at('2026-12-27T14:00')), 20);
  for (const m of [600, 300, 20]) assert.equal(fits(() => m), false, `planted: a fixed ${m} minutes`);
});

// ---- the server, and the scan at 8-hour gaps ---------------------------------------------------------------------------------
test('the server\'s loop never reads the pace: a pass every 6 minutes for 24 hours; a slowed server is caught', () => {
  const fullPace = (sh) => /^LOOP_FLAGS=\(--spacing 360 /m.test(sh) && /^SERVER_FLAGS=\(--deadline-min 1440\)$/m.test(sh) && !/PACE|pace\.mjs|SCAN_EVERY_H|--max-passes|POOLS_SKIP/.test(sh);
  const sh = read('tools/server/run-loop.sh');
  assert.ok(fullPace(sh));
  assert.ok(!/PACE|SCAN_EVERY_H/.test(read('scripts/loop.mjs')) && !/PACE|SCAN_EVERY_H/.test(read('tools/server/server.env.example') + read('tools/server/secrets.env.example')));
  // planted faults
  assert.equal(fullPace(sh.replace('--spacing 360', '--spacing 28800')), false);
  assert.equal(fullPace(sh.replace('SERVER_FLAGS=(--deadline-min 1440)', 'SERVER_FLAGS=(--deadline-min 1440 --max-passes 1)')), false);
  assert.equal(fullPace(sh + '\n. loop/PACE\n'), false);
});

test('the scan at an 8-hour gap: the last scan\'s entry stands in for one missed read (10 hours), not for two; at full pace 2 hours as before', () => {
  assert.equal(staleMaxMs(0), STALE_MAX_MS); assert.equal(staleMaxMs(NaN), 2 * H); assert.equal(staleMaxMs(8), 10 * H); assert.equal(staleMaxMs(24), 26 * H); assert.equal(staleMaxMs(0.1), 2.1 * H);
  const now = at('2026-12-27T13:05'), prev = (t, stale) => ({ t, pools: [{ id: 'x', ...(stale ? { stale } : {}) }] });
  const c = (p, everyH) => carryStale([], { chosen: ['x'], prev: p, now, maxAgeMs: staleMaxMs(everyH) });
  assert.deepEqual(c(prev(now - 8 * H), 8), [{ id: 'x', stale: now - 8 * H }], 'kept, marked with its own time');
  assert.deepEqual(c(prev(now - 8 * H, now - 16 * H), 8), [], 'missed twice: gone, never shown as current');
  assert.deepEqual(c(prev(now - 8 * H), 0), [], 'planted: the old 2-hour limit loses it');
  const scan = read('scripts/scan.mjs');
  assert.match(scan, /maxAgeMs: staleMaxMs\(EVERY_H\)/); assert.match(scan, /everyH: EVERY_H/);
  assert.match(LOOP, /SCAN_EVERY_H: \$\{\{ steps\.pace\.outputs\.every_h \}\}/);
});

test('few scans a day: the daily candle top-ups go to the pools furthest behind first (no pool starves), and D1 gets every hour since the last scan', async () => {
  const day0 = at('2026-12-27T00:00'), entry = (behind) => ({ t: day0 - behind * D, b: 0, days: new Map([[day0 - behind * D, [1, 1]]]) });
  const pools = [['big', 9e6, 2], ['mid', 5e6, 2], ['small', 3e5, 6], ['tiny', 1e5, 4]].map(([id, tvl, behind]) => ({ id, tvl, network: 'eth', t0: '0x' + '1'.repeat(40), t1: '0x' + '2'.repeat(40), behind }));
  const order = async (list) => {
    const asked = [], cache = new Map(list.map((p) => [p.id, entry(p.behind)]));
    await fetchVolumes(async (url) => { asked.push(list.find((p) => url.includes(`/${p.id}/`))?.id); throw new Error('HTTP 404'); }, list, { cache, now: day0 + 5 * H, spacingMs: 0, pause: async () => {} });
    return asked;
  };
  assert.deepEqual(await order(pools), ['small', 'tiny', 'big', 'mid']);
  assert.deepEqual(await order(pools.map((p) => ({ ...p, behind: 2 }))), ['big', 'mid', 'small', 'tiny'], 'all alike (full pace): the largest first, as before');
  // D1: the pass's own hours reach back to the last scan
  const src = read('lib/d1.mjs');
  assert.match(src, /from: to - passHours \* HOUR, to/); assert.match(src, /passHours: LIMITS\.passHours \+ Math\.max\(0, Math\.min\(24, Math\.ceil\(everyH\) \|\| 0\)\)/);
});
