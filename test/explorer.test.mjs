// The exact-day reader's explorer fallback (lib/etherscan.mjs makeExplorerLogs, lib/exactfees.mjs exactFeesChain; the owner's
// "yes etherscan", 20 Dec 2026), on made-up pools and a fake Etherscan (MOCKUP · MADE-UP NUMBERS). The probe of 15 Dec 2026
// (diag apr, F2): a thin 1% v4 pool's 17 missing window days never read through the public log node within a pass; Etherscan's
// getLogs read the same days in seconds.
//   - a chunk whose answer reaches the 1,000-row cap is split until none does; a single block at the cap is unread
//   - a failed or partial read leaves the day unread, never 0; rows off the contract or the pool's id: unread
//   - at most 3 calls a second, 40 a pass, the day's cap of every Etherscan call
//   - the pass's cross-check: a pool-day both sources read must match (swap count and fee sums), else the explorer is off
//   - the key never reaches a log line, a category or the stats
//   - the scan (fake world): 17 stuck days of a v4 pool fill within 3 passes through the explorer
// Namespace imports: on the code before (a9b1960) every test fails on its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ES from '../lib/etherscan.mjs';
import * as X from '../lib/exactfees.mjs';
import { SWAP_TOPICS } from '../lib/swaps.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DAY = 86400e3, NOW = Date.UTC(2026, 11, 20, 9, 40), TODAY = Math.floor(NOW / DAY) * DAY, Q96 = 2n ** 96n;
const PM = '0x000000000004444c5dc75cb358380d2e3de08a90';
const KEY = 'MADEUPKEY' + 'q7Zx' + '91wR';
const W = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0');
const L = '0x' + 'dd'.repeat(32), C = '0x' + 'cc'.repeat(20), G = '0x' + 'ee'.repeat(20);
const B0 = 2e6; // the block of today's first moment; a day is 7,200 blocks
const startOf = (k) => B0 - k * 7200; // the first block of the day k days back
const AMT = 10n ** 18n;

// a pool's swaps in [a, b] (the RPC's shape): one at each block b ≡ off (mod every), AMT of token0 in
function swaps(p, a, b) {
  const out = [];
  for (let x = Math.max(a, 1); x <= b; x++) {
    if (x % p.every !== p.off) continue;
    const n = p.many?.(x) ?? 1;
    for (let k = 0; k < n; k++) {
      const data = p.v === 4 ? W(-AMT) + W(AMT * 2n) + W(Q96) + W(10n ** 20n) + W(0) + W(p.fee ?? 3000) : W(AMT) + W(-AMT * 2n) + W(Q96) + W(10n ** 20n) + W(0);
      out.push({ address: p.v === 4 ? PM : p.id, topics: p.v === 4 ? [SWAP_TOPICS.v4, p.id, '0x' + W(7)] : [SWAP_TOPICS.v3, '0x' + W(7), '0x' + W(8)], data: '0x' + data, blockNumber: '0x' + x.toString(16), logIndex: '0x' + k.toString(16), transactionHash: '0x' + W(x * 100 + k + (p.v === 4 ? 1 : 2)) });
    }
  }
  return out;
}
// the fake Etherscan: getLogs by address (v3) or the PoolManager and topic1 (v4); page 1 of `offset`, at most `cap` rows (an
// answer at the cap may be cut, as Etherscan's is); fail(params) → an answer to give instead; calls recorded with their moment
function fakeEs(pools, { cap = 1000, clock = () => 0, fail = () => null, edit = (p, rows) => rows } = {}) {
  const calls = [];
  const getJson = async (url) => {
    const q = new URL(url).searchParams, a = Number(q.get('fromBlock')), b = Number(q.get('toBlock'));
    calls.push({ t: clock(), a, b, q: Object.fromEntries(q) });
    const f = fail(q, calls.length);
    if (f instanceof Error) throw f;
    if (f) return f;
    const addr = q.get('address'), t1 = q.get('topic1'), t0 = q.get('topic0');
    let rows = [];
    for (const p of pools) if (p.v === 4 ? addr === PM && t1 === p.id : addr === p.id) rows.push(...edit(p, swaps(p, a, b)).filter((l) => !t0 || l.topics[0] === t0));
    rows = rows.slice(0, Math.min(cap, Number(q.get('offset')) || cap)).map((l) => ({ ...l, logIndex: l.logIndex === '0x0' ? '0x' : l.logIndex, timeStamp: '0x0' }));
    return rows.length ? { status: '1', message: 'OK', result: rows } : { status: '0', message: 'No records found', result: [] };
  };
  return { getJson, calls };
}
const reader = (getJson, o = {}) => ES.makeExplorerLogs({ getJson, key: KEY, chainId: 1, poolManager: PM, topics: X.FILTER_TOPICS, sleep: async () => {}, busyMs: 0, ...o });

// the chain's RPC side for exactFeesChain: boundaries in the cache, states that move every block, the log node's answers
// (stuck: never within a pass, 10 s of fake time a chunk)
function world({ pools, stuck = [], clock }) {
  const io = { head: B0 + 5000, spb: 12, clock: null, blockTs: async () => null,
    state: async (ps, b) => new Map(ps.map((x) => [x.id, { setting: 0, sqrtPriceX96: Q96 + BigInt(b), fg: [BigInt(b), 7n] }])),
    logs: async (v, ids, a, z, o = {}) => {
      if (ids.some((i) => stuck.includes(i))) { for (let k = 0; k < 100; k++) { if (o.budget && !o.budget.take()) return null; clock.T += 10e3; } return null; }
      if (o.budget && !o.budget.take()) return null;
      clock.T += 1e3;
      return pools.filter((p) => ids.includes(p.id)).flatMap((p) => swaps(p, a, z));
    } };
  const cache = () => { const c = X.emptyCache(); c.b.set('ethereum', new Map(Array.from({ length: 50 }, (_, k) => [TODAY - k * DAY, startOf(k)]))); return c; };
  return { io, cache };
}
const holds = (ks) => new Map(ks.map((k) => [TODAY - k * DAY, [0, 1]]));
// fake time: sleep(ms) resolves when the clock reaches it, timers in order; run(p) drives the clock until p settles
function fakeTime() {
  let T = 0;
  const q = [];
  const clock = () => T, sleep = (ms) => new Promise((r) => q.push({ at: T + ms, r }));
  const run = async (p) => {
    let done = false;
    p.then(() => { done = true; }, () => { done = true; });
    while (!done) { await new Promise((r) => setImmediate(r)); if (q.length) { q.sort((a, b) => a.at - b.at); const x = q.shift(); T = Math.max(T, x.at); x.r(); } }
    return p;
  };
  return { clock, sleep, run, set: (t) => { T = t; } };
}
const lpOf = (p, n) => (AMT * BigInt(p.fee ?? 3000) / 1000000n) * BigInt(n); // token0 raw LP fees of n swaps

test('explorer: a chunk whose answer reaches the 1,000-row cap is split until none does, and the day is whole; a single block at the cap is unread (planted fault: no split)', async () => {
  const P = { id: C, v: 3, every: 3, off: 1 }; // 2,400 swaps in the day's 7,200 blocks
  const a = startOf(1), b = startOf(0) - 1, truth = swaps(P, a, b).length;
  assert.equal(truth, 2400);
  let es = fakeEs([P]), ex = reader(es.getJson);
  let r = await ex.day(3, C, a, b, { w: null }); // nothing known: the whole day first, 2,400 > 1,000: halves, then quarters
  assert.ok(r.logs && r.logs.length === truth, `${r.logs?.length} of ${truth}`);
  assert.equal(new Set(r.logs.map((l) => `${l.transactionHash}:${l.logIndex}`)).size, truth, 'no row twice');
  assert.equal(es.calls.length, 7, '1 at the cap, 2 halves at the cap, 4 quarters');
  assert.ok(es.calls.every((c, i) => i < 3 || c.b - c.a < 3600), 'only the quarters were taken');
  // the pool's swaps a day known: chunks sized for it (2,400 × 1.5 ÷ 500 → 8), none at the cap, no call wasted
  es = fakeEs([P]); ex = reader(es.getJson);
  r = await ex.day(3, C, a, b, { w: 2400 });
  assert.ok(r.logs.length === truth && es.calls.length === 8, `${es.calls.length} calls`);
  // one block holding more than the cap can carry: unread, never the 1,000 it shows
  const H = { id: G, v: 3, every: 7200, off: 5, many: () => 1200 };
  ex = reader(fakeEs([H]).getJson);
  r = await ex.day(3, G, a, b, { w: 1 });
  assert.deepEqual(r, { unread: 'cap' });
  assert.equal(ex.stats.failed, 1);
  // planted fault: a reader whose cap lies past the answer's (no split; Etherscan still stops at 1,000): the day comes back short
  es = fakeEs([P]); ex = reader(es.getJson, { cap: 5000 });
  r = await ex.day(3, C, a, b, { w: null });
  assert.equal(r.logs.length, 1000, 'the planted fault: 1,000 of 2,400 rows taken as the whole day');
});

test('explorer: should Etherscan refuse a v4 pool\'s id as the only topic, each event is asked with topic0 and topic1 for the rest of the pass, the day still whole; a refused key is no such reason (planted fault: the refusal taken as no records)', async () => {
  const Lp = { id: L, v: 4, every: 300, off: 7 }, a = startOf(1), b = startOf(0) - 1;
  const noTopic1Alone = (q) => (q.get('topic1') && !q.get('topic0') ? { status: '0', message: 'NOTOK', result: 'Error! Invalid topic combination' } : null);
  let es = fakeEs([Lp], { fail: noTopic1Alone }), ex = reader(es.getJson);
  let r = await ex.day(4, L, a, b, { w: 24 });
  assert.equal(r.logs?.length, 24);
  assert.equal(ex.stats.mode, 'each');
  assert.deepEqual(es.calls.map((c) => c.q.topic0 ?? null), [null, ...X.FILTER_TOPICS.v4], 'one refused, then swaps, donations and the setting each');
  assert.equal(ex.need(4, 24), 3, 'a day now costs 3 calls a chunk');
  r = await ex.day(4, L, startOf(2), startOf(1) - 1, { w: 24 });
  assert.ok(r.logs.length === 24 && es.calls.length === 7, 'the next day asked in the new form at once');
  assert.match(X.explorerLine([{ ex: { ...ex.stats, check: 'ok' } }]).line, /each event queried on its own/);
  // a refused key: unread, the form kept
  es = fakeEs([Lp], { fail: () => ({ status: '0', message: 'NOTOK', result: 'Invalid API Key' }) }); ex = reader(es.getJson);
  assert.deepEqual(await ex.day(4, L, a, b, { w: 24 }), { unread: 'Invalid API' });
  assert.equal(ex.stats.mode, 'topic1');
  // planted fault: a reader that takes any status-0 answer as "no records" would hold the day as a read 0
  const lenient = (j) => (j.status === '0' ? { status: '0', message: 'No records found', result: [] } : j);
  es = fakeEs([Lp], { fail: noTopic1Alone }); ex = reader(async (u) => lenient(await es.getJson(u)));
  r = await ex.day(4, L, a, b, { w: 24 });
  assert.deepEqual(r.logs, [], 'the planted fault: the refused form read as an empty day');
});

test('explorer: a failed or partial read leaves the day unread, never 0; rows off the contract or the pool\'s id are refused (planted fault: the rows read kept)', async () => {
  const Lp = { id: L, v: 4, every: 300, off: 7 }, a = startOf(1), b = startOf(0) - 1;
  // the second of 3 chunks never answers (each try an HTTP 500): unread
  const midFail = (q) => (Number(q.get('fromBlock')) > a && Number(q.get('fromBlock')) < b - 3000 ? Object.assign(new Error('HTTP 500'), { status: 500 }) : null);
  let ex = reader(fakeEs([Lp], { fail: midFail }).getJson);
  assert.deepEqual(await ex.day(4, L, a, b, { w: 800 }), { unread: 'HTTP' });
  // through the reader: 17 tried days of a v4 pool, Etherscan failing in the middle of each: none held, none 0, each tried again
  const clock = { T: 0 }, P3 = { id: C, v: 3, every: 25, off: 3, w: 300, dex: 'uniswap', fee: 3000 };
  const pools = [{ ...Lp, dex: 'uniswap', fee: null, createdAt: null, w: 800 }, { ...P3, createdAt: null }]; // w 800: 3 chunks a day
  const wd = world({ pools, stuck: [L], clock });
  const start = () => { const c = wd.cache(); c.p.set(L, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 13 }, (_, i) => i + 1)), s0: null }); c.p.set(C, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 30 }, (_, i) => i + 1)), s0: null }); for (let k = 14; k <= 30; k++) c.u.set(`${L}|${TODAY - k * DAY}`, 1); return c; };
  const pass = (cache, explorer) => { const budget = makeBudget({ ms: 60e3, clock: () => clock.T }); return X.exactFeesChain({ chain: 'ethereum', pools, cache, now: NOW, io: { ...wd.io, logs: (v, ids, x, z, o) => wd.io.logs(v, ids, x, z, { budget: o?.budget ?? budget }) }, budget, days: 30, makeJobBudget: (o) => makeBudget({ ...o, clock: () => clock.T }), explorer }); };
  const starts = new Set(Array.from({ length: 50 }, (_, k) => startOf(k)));
  const fails = (q) => (q.get('address') === PM && !starts.has(Number(q.get('fromBlock'))) ? Object.assign(new Error('HTTP 500'), { status: 500 }) : null); // L's chunks past the day's first
  let cache = start();
  const st = await pass(cache, reader(fakeEs(pools, { fail: fails }).getJson, { breaker: 0 }));
  assert.equal(st.ex.check, 'ok', 'the cross-check (the light v3 pool) passed');
  assert.ok(st.ex.failed >= 1 && st.ex.read === 0, JSON.stringify(st.ex));
  assert.equal(cache.p.get(L).d.size, 13, 'no partial day held');
  assert.ok([...cache.p.get(L).d.values()].every((v) => v[0] === 0 && v[1] === 1), 'the held days as they were: nothing written as 0');
  assert.ok([...cache.u].filter(([k]) => k.startsWith(L)).some(([, n]) => n >= 2), 'a failed day is tried again');
  // rows on another contract, or a v4 answer whose topic1 is not the pool's (the filter ignored): refused, the day unread
  const wrongAddr = (p, rows) => rows.map((l, i) => (i === 3 ? { ...l, address: '0x' + '12'.repeat(20) } : l));
  assert.deepEqual(await reader(fakeEs([Lp], { edit: wrongAddr }).getJson).day(4, L, a, b, { w: 24 }), { unread: 'address' });
  const otherId = (p, rows) => rows.map((l, i) => (i === 2 ? { ...l, topics: [l.topics[0], '0x' + 'ab'.repeat(32), l.topics[2]] } : l));
  assert.deepEqual(await reader(fakeEs([Lp], { edit: otherId }).getJson).day(4, L, a, b, { w: 24 }), { unread: 'filter' });
  // planted fault: an explorer that keeps the rows it read when a chunk fails: the day is held short (the gate above is what
  // stops it)
  cache = start();
  const real = reader(fakeEs(pools, { fail: fails }).getJson, { breaker: 0 }), leaky = { ...real, day: async (v, id, x, z, o) => { const r = await real.day(v, id, x, z, o); return r.unread ? { logs: swaps(Lp, x, x + 2399) } : r; } };
  await pass(cache, leaky);
  const short = [...cache.p.get(L).d].filter(([d]) => d <= TODAY - 14 * DAY);
  assert.ok(short.length > 0 && short.every(([, v]) => v[3] === Number(lpOf(Lp, 8))), 'the planted fault: days of 8 of their 24 swaps held as whole');
});

test('explorer: at most 3 calls a second, 40 a pass and the day\'s cap of every Etherscan call; a day the caps can\'t cover is left, never tried (planted fault: no spacing)', async () => {
  const ft = fakeTime(), { clock, sleep } = ft;
  const Lp = { id: L, v: 4, every: 300, off: 7 };
  const es = fakeEs([Lp], { clock });
  const ex = reader(es.getJson, { clock, sleep });
  let got = 0, left = null;
  await ft.run((async () => { for (let k = 1; k <= 60; k++) { const r = await ex.day(4, L, startOf(k), startOf(k - 1) - 1, { w: 24 }); if (r.logs) got++; else { left = r; break; } } })());
  assert.equal(es.calls.length, 40, 'a pass\'s cap');
  assert.equal(got, 40);
  assert.deepEqual(left, { left: 'pass cap' });
  assert.equal(ex.can(), false);
  const gaps = es.calls.slice(1).map((c, i) => c.t - es.calls[i].t);
  assert.ok(Math.min(...gaps) >= 1000 / 3 - 1e-9, `the closest calls ${Math.min(...gaps)} ms apart`);
  // four days asked side by side: still spaced
  const es2 = fakeEs([Lp], { clock }), ex2 = reader(es2.getJson, { clock, sleep });
  await ft.run(Promise.all([1, 2, 3, 4].map((k) => ex2.day(4, L, startOf(k), startOf(k - 1) - 1, { w: 24 }))));
  assert.equal(es2.calls.length, 4);
  assert.ok(es2.calls.slice(1).every((c, i) => c.t - es2.calls[i].t >= 1000 / 3 - 1e-9), JSON.stringify(es2.calls.map((c) => c.t)));
  // the day's cap counts every Etherscan call of the day (the API counter): 2,995 made, 5 left
  let today = 2995;
  const es3 = fakeEs([Lp], { clock: () => 0 }), ex3 = reader(async (u) => { today++; return es3.getJson(u); }, { dayUsed: () => today });
  assert.equal(ex3.left(), 5);
  assert.equal(ex3.can(ex3.need(4, 2000)), false, 'a day of 6 chunks is not started');
  for (let k = 1; k <= 9; k++) await ex3.day(4, L, startOf(k), startOf(k - 1) - 1, { w: 24 });
  assert.equal(es3.calls.length, 5);
  assert.equal(ex3.stats.left, 4, 'the days past the cap left');
  // through the reader: 45 tried days of a stuck pool, one pass: the cross-check's call and 39 days, 40 calls in all
  const clk = { T: 0 }, pools = [{ ...Lp, dex: 'uniswap', fee: null, createdAt: null, w: 24 }, { id: C, v: 3, every: 25, off: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 300 }];
  const wd = world({ pools, stuck: [L], clock: clk }), cache = wd.cache();
  cache.p.set(L, { c: 'ethereum', t: NOW, d: new Map(), s0: null });
  cache.p.set(C, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 45 }, (_, i) => i + 1)), s0: null });
  for (let k = 1; k <= 45; k++) cache.u.set(`${L}|${TODAY - k * DAY}`, 1);
  const es4 = fakeEs(pools), ex4 = reader(es4.getJson);
  const budget = makeBudget({ ms: 60e3, clock: () => clk.T });
  const st = await X.exactFeesChain({ chain: 'ethereum', pools, cache, now: NOW, io: { ...wd.io, logs: (v, ids, x, z, o) => wd.io.logs(v, ids, x, z, { budget: o?.budget ?? budget }) }, budget, days: 45, makeJobBudget: (o) => makeBudget({ ...o, clock: () => clk.T }), explorer: ex4 });
  assert.ok(es4.calls.length === 40 && st.ex.calls === 40, `${es4.calls.length} calls`);
  assert.equal(st.ex.read, 39);
  assert.equal(cache.p.get(L).d.size, 39);
  // planted fault: no spacing (perSec past any rate): calls closer than a third of a second
  const es5 = fakeEs([Lp], { clock }), ex5 = reader(es5.getJson, { clock, sleep, perSec: 1e9 });
  await ft.run((async () => { for (let k = 1; k <= 5; k++) await ex5.day(4, L, startOf(k), startOf(k - 1) - 1, { w: 24 }); })());
  assert.ok(es5.calls.slice(1).some((c, i) => c.t - es5.calls[i].t < 1000 / 3), 'the planted fault: calls side by side');
});

// the pass's cross-check, the stuck pool's 17 days, and a faithful vs a lossy Etherscan
async function crossPass(edit, { xcPools = undefined } = {}) {
  const clock = { T: 0 };
  const Lp = { id: L, v: 4, every: 300, off: 7, dex: 'uniswap', fee: null, createdAt: null, w: 24 };
  const Cp = { id: C, v: 3, every: 25, off: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 300 };
  const pools = [Lp, Cp], wd = world({ pools, stuck: [L], clock }), cache = wd.cache();
  cache.p.set(L, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 13 }, (_, i) => i + 1)), s0: null });
  cache.p.set(C, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 30 }, (_, i) => i + 1)), s0: null });
  for (let k = 14; k <= 30; k++) cache.u.set(`${L}|${TODAY - k * DAY}`, 1 + (k % 3));
  const es = fakeEs(pools, { edit }), ex = reader(es.getJson);
  const budget = makeBudget({ ms: 60e3, clock: () => clock.T });
  const st = await X.exactFeesChain({ chain: 'ethereum', pools, cache, now: NOW, io: { ...wd.io, logs: (v, ids, x, z, o) => wd.io.logs(v, ids, x, z, { budget: o?.budget ?? budget }) }, budget, days: 30, makeJobBudget: (o) => makeBudget({ ...o, clock: () => clock.T }), explorer: ex, xcPools });
  return { st, cache, es, Lp };
}

test('explorer: the pass\'s cross-check reads one pool-day through both sources; the same swap count and fee sums, or the explorer is not used this pass and the public line says FAIL (planted fault: a lossy explorer)', async () => {
  // faithful: the check passes on the light v3 pool's newest day, and the stuck pool's 17 days fill in one pass, to the unit
  const ok = await crossPass((p, rows) => rows);
  assert.equal(ok.st.ex.check, 'ok');
  const days = [...ok.cache.p.get(L).d].filter(([d]) => d <= TODAY - 14 * DAY);
  assert.equal(days.length, 17, `${days.length} of the 17 stuck days`);
  assert.ok(days.every(([, v]) => v[3] === Number(lpOf(ok.Lp, 24)) && v[4] === 0), 'each day: its 24 swaps\' LP fees, token0 side');
  assert.equal(ok.st.ex.read, 17);
  assert.ok(![...ok.cache.u.keys()].some((k) => k.startsWith(L)), 'the tries forgotten');
  const check = ok.es.calls.find((c) => c.q.address === C);
  assert.ok(check && check.a === startOf(1), 'the check read the newest settled day of the light pool');
  const okLine = X.explorerLine([ok.st], { today: 18, perDay: 3000 });
  assert.equal(okLine.ok, true);
  assert.match(okLine.line, /^exact days via explorer: 17 read, 0 failed, 0 left, 18 calls \(18 today of 3000\); cross-check passed/);
  // lossy (one swap of the light pool's day missing from Etherscan): the check fails, no explorer day is taken, the stuck days
  // go back to the log node (still stuck), and the line is a FAIL
  const bad = await crossPass((p, rows) => (p.id === C ? rows.slice(1) : rows));
  assert.equal(bad.st.ex.check, 'fail');
  assert.equal(bad.st.ex.read, 0);
  assert.equal(bad.st.ex.off, 'distrusted');
  assert.equal(bad.cache.p.get(L).d.size, 13, 'nothing from a distrusted explorer');
  assert.ok(bad.es.calls.every((c) => c.q.address === C), 'the stuck pool was never asked there');
  const badLine = X.explorerLine([bad.st], { today: 1, perDay: 3000 });
  assert.equal(badLine.ok, false);
  assert.match(badLine.line, /cross-check FAIL/);
  assert.ok(!/0x[0-9a-f]{6,}|\$\d/i.test(badLine.line + okLine.line), 'counts only: no id, no amount');
  // no candidate both sources can read (none light enough, none of its days read through the RPC): not used either
  const none = await crossPass((p, rows) => rows, { xcPools: [] });
  assert.equal(none.st.ex.check, 'none');
  assert.equal(none.cache.p.get(L).d.size, 13);
  assert.equal(none.es.calls.length, 0);
  assert.match(X.explorerLine([none.st]).line, /no day both sources read; the explorer not used this pass/);
});

test('explorer: the key never reaches a log line, an error category, the stats or the public line (planted key, every output captured)', async () => {
  const Lp = { id: L, v: 4, every: 300, off: 7 }, a = startOf(1), b = startOf(0) - 1;
  const seen = [], keep = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) { keep[m] = console[m]; console[m] = (...x) => seen.push(x.map(String).join(' ')); }
  try {
    // every way a call can go wrong, each error carrying the URL it was given (the key in it)
    const answers = [
      (u) => { throw new Error(`fetch failed ${u}`); },
      (u) => ({ status: '0', message: 'NOTOK', result: `Invalid API Key ${u}` }),
      (u) => ({ status: '0', message: 'NOTOK', result: `Max rate limit reached ${u}` }),
      (u) => ({ status: '0', message: 'NOTOK', result: `Query Timeout occured ${u}` }),
    ];
    for (const ans of answers) {
      const ex = reader(async (u) => ans(u), { tries: 2 });
      const r = await ex.day(4, L, a, b, { w: 24 });
      seen.push(JSON.stringify(r), JSON.stringify(ex.stats));
      assert.ok(!r.logs, 'unread');
    }
    const ex = reader(fakeEs([Lp]).getJson);
    seen.push(JSON.stringify(await ex.day(4, L, a, b, { w: 24 })).slice(0, 200), JSON.stringify(ex.stats));
    seen.push(X.explorerLine([{ ex: { ...ex.stats, why: { 'fetch failed': 1 }, check: 'ok' } }], { today: 3, perDay: 3000 }).line);
  } finally { for (const m of Object.keys(keep)) console[m] = keep[m]; }
  const all = seen.join('\n');
  assert.ok(all.length > 200);
  assert.ok(!all.includes(KEY) && !all.includes('apikey'), 'the planted key appears nowhere');
  assert.ok(!/https?:/.test(all), 'no URL either');
});

test('explorer, the scan (fake world): a v4 pool\'s 17 window days the log node never answers fill within 3 passes through the explorer, at the swaps\' own fees; the planted key appears in no output (the code before leaves them unread)', () => {
  const DUMMY = 'explorer scan test dummy passphrase, not a secret', XP = '0x' + 'c'.repeat(64);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-xp-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const pass = (extra = {}) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fakes', 'fake-scan.mjs')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, FAKE_EXPLORER: XP, ...extra } });
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  assert.ok(pass().stdout.includes('PASS sealed outputs'));
  // the cache as the live loop's was (diag apr, 15 Dec 2026): the pool's 13 newest window days held, its 17 older ones tried
  // without a read; every other pool's 30 days held; each day's first block known (the fake chain: 12 s a block)
  const snap = store.get('snapshots.json'), now = Date.now(), today = Math.floor(now / DAY) * DAY, BLOCK = 20001000;
  const ids = [...X.unpackSx(snap.sx).p.keys()];
  assert.ok(ids.includes(XP));
  const c = X.emptyCache();
  c.b.set('ethereum', new Map(Array.from({ length: 34 }, (_, k) => { const t = today - k * DAY; return [t, BLOCK - Math.ceil((now - t) / 12000) - 200]; })));
  for (const id of ids) c.p.set(id, { c: 'ethereum', t: now, d: holds0(today, id === XP ? 13 : 30), s0: today - 30 * DAY });
  for (let k = 14; k <= 30; k++) c.u.set(`${XP}|${today - k * DAY}`, 1);
  store.put('snapshots.json', { ...snap, sx: X.packSx(c, { now }) });
  const window = (sx) => [...(sx.p.get(XP)?.d || [])].filter(([d]) => d >= today - 30 * DAY && d < today);
  let passes = 0, out = '', sx;
  do { const r = pass({ ETHERSCAN_KEY: KEY }); out += r.stdout + r.stderr; passes++; sx = X.unpackSx(store.get('snapshots.json').sx); } while (window(sx).length < 30 && passes < 3);
  const w = window(sx);
  assert.equal(w.length, 30, `${w.length} of the window's 30 days after ${passes} passes`);
  // each filled day: the fake chain's 6 swaps a day of 10 ETH at the pool's 0.3%, all on token0's side
  const filled = w.filter(([d]) => d <= today - 14 * DAY);
  assert.ok(filled.length === 17 && filled.every(([, v]) => v[3] === 6 * 0.03e18 && v[4] === 0), JSON.stringify(filled.slice(0, 2)));
  const line = out.split('\n').find((l) => l.startsWith('exact days via explorer: ') && !/^exact days via explorer: 0 read/.test(l));
  assert.ok(line && /cross-check passed/.test(line) && / 0 failed/.test(line) && !/0x[0-9a-f]{6,}|\$\d/i.test(line), line);
  let sealed = '';
  try { sealed = JSON.stringify(store.get('log.json') ?? ''); } catch { /* no sealed log in this world */ }
  assert.ok(!out.includes(KEY) && !sealed.includes(KEY) && !out.includes('apikey') && !sealed.includes('apikey'), 'the planted key appears in no output, public or sealed');
});
// the days 1..n back held as a read 0 (made-up), the cache's split form
function holds0(today, n) { return new Map(Array.from({ length: n }, (_, i) => [today - (i + 1) * DAY, [0, 1, 0, 0, 0, 0, 0]])); }
