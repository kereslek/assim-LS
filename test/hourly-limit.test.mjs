// DefiLlama's hourly prices refused (20 Dec 2026): a real pass asked 115 Ethereum tokens' hourly prices and read 6 (109 left
// for later, HTTP 400). The probe (scripts/diag.mjs hourly) found the cause: DefiLlama's chart takes at most 500 points a call
// (coins × span; "Requested 1920 data points exceeds the maximum of 500"), while lib/history.mjs hourlyHistory asked 8 coins ×
// 240 points on every first read, read those first, and split each refusal in halves until the pass's 12 calls were gone. An
// unknown or malformed coin is only left out of a 200 answer. These tests fake that DefiLlama (made-up keys and prices) and
// each fails on the reader before (checked on 1eb4a68):
//   1. the 20 Dec pass: 100 tokens read on from a few hours ago and 15 first reads, 12 calls: every call within 500 points and
//      never past now, every incremental token answered, the first reads' complete pairs after them, the rest left for later
//   2. one coin that 400s its batch is singled out by halving (capped) and reported refused; the batch's others answered; a
//      coin DefiLlama doesn't know is reported unknown, with no split
//   3. a lower maximum named in the answer is read on with, without splitting
//   4. the cache asks a coin answered without (or refused alone) again only 12 hours on, a coin with points every 2 hours
//   5. the scan (fake world, whose DefiLlama refuses a call over 500 points): the public line counts asked, answered, refused,
//      unknown and cached tokens; a coin DefiLlama leaves out is marked in the cache and not asked on the next pass
// Planted faults (each caught, checked by hand): the plan ignoring maxPoints; the first reads first; the last point asked an hour
// past now; the cache ignoring the mark.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as H from '../lib/history.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { initLock } from '../lib/lock.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const NOW = Math.floor(Date.UTC(2026, 11, 20, 16, 7, 12) / 1000);
const key = (i) => `ethereum:0x${(0x1000 + i).toString(16).padStart(40, '0')}`;
const refuse = (body) => { const e = new Error('HTTP 400'); e.status = 400; e.body = JSON.stringify({ message: body }); return e; };
// DefiLlama's chart as the probe found it: coins × span over maxPoints → 400 naming the maximum; a coin in `bad` → a plain 400 for
// its whole call (the case a coin breaking its batch would be); a coin in `unknown` left out of the answer; one point an hour
// asked, its timestamp a little after the hour, none after now
function fakeLlama({ now = NOW, maxPoints = 500, bad = new Set(), unknown = new Set() } = {}) {
  const urls = [];
  const getJson = async (u) => {
    urls.push(u);
    const q = new URL(u), keys = decodeURIComponent(q.pathname.split('/chart/')[1]).split(','), start = Number(q.searchParams.get('start')), span = Number(q.searchParams.get('span'));
    if (keys.length * span > maxPoints) throw refuse(`Requested ${keys.length * span} data points exceeds the maximum of ${maxPoints}`);
    if (keys.some((k) => bad.has(k))) throw refuse('Invalid coin');
    const pts = Array.from({ length: span }, (_, i) => start + i * 3600).filter((t) => t <= now).map((t) => ({ timestamp: t + 20, price: 2 + Math.sin(t / 9000) / 50 }));
    return { coins: Object.fromEntries(keys.filter((k) => !unknown.has(k)).map((k) => [k, { prices: pts }])) };
  };
  const shape = (u) => { const q = new URL(u); return { coins: decodeURIComponent(q.pathname.split('/chart/')[1]).split(',').length, start: Number(q.searchParams.get('start')), span: Number(q.searchParams.get('span')) }; };
  return { getJson, urls, shape };
}

test('1. the 20 Dec pass: 115 due tokens in 12 calls, every call within 500 points and none past now; every token read on from a few hours ago answered, then complete first reads, the rest left for later (the reader before: 400s, a handful read)', async () => {
  const f = fakeLlama();
  const inc = Array.from({ length: 100 }, (_, i) => key(i)), fresh = Array.from({ length: 15 }, (_, i) => key(500 + i));
  // the incremental tokens' last points 2 to 4 hours back, at different hours (the cache's own state); the fresh ones none
  const from = new Map([...inc.map((k, i) => [k, NOW - (2 + (i % 3)) * 3600 - 600]), ...fresh.map((k) => [k, null])]);
  const r = await H.hourlyHistory(f.getJson, [...fresh, ...inc], { now: NOW, from, budget: makeBudget({ calls: 12 }), spacingMs: 0 });
  assert.ok(r.calls <= 12 && f.urls.length === r.calls, `${r.calls} calls`);
  for (const u of f.urls) {
    const s = f.shape(u);
    assert.ok(s.coins * s.span <= 500, `a call within DefiLlama's 500 points: ${s.coins} coins × ${s.span}`);
    assert.ok(s.start + (s.span - 1) * 3600 <= NOW, 'no point asked past now');
    assert.ok(/period=1h/.test(u));
  }
  assert.equal(r.refused.length, 0); assert.equal(r.splits, 0);
  for (const k of inc) {
    const p = r.series.get(k);
    assert.ok(p && p.length >= 2 && p.at(-1).t >= NOW - 3600 && p[0].t <= from.get(k), `${k.slice(-4)}: read on from its last point to the last hour`);
  }
  assert.ok(f.urls.slice(0, 3).every((u) => f.shape(u).span <= 6), 'the incremental reads first, many coins a call');
  const full = fresh.filter((k) => (r.series.get(k)?.length || 0) >= 31 * 24);
  assert.ok(full.length >= 6, `${full.length} complete first reads (31 days of hours)`);
  assert.deepEqual(new Set(r.skipped), new Set(fresh.filter((k) => !r.series.has(k))), 'the first reads the budget left: skipped, asked on a later pass');
  assert.equal(r.series.size + r.skipped.length, 115, 'every token answered or left for later; none refused');
});

test('1b. without a budget, every token is read, about 1.5 calls a first read and one call for 40 read on; a 31-day first read alone is 2 calls', async () => {
  const f = fakeLlama();
  const inc = Array.from({ length: 80 }, (_, i) => key(i)), fresh = Array.from({ length: 10 }, (_, i) => key(500 + i));
  const from = new Map([...inc.map((k) => [k, NOW - 3 * 3600]), ...fresh.map((k) => [k, null])]);
  const r = await H.hourlyHistory(f.getJson, [...inc, ...fresh], { now: NOW, from, spacingMs: 0 });
  assert.equal(r.series.size, 90); assert.equal(r.calls, 2 + 15, `${r.calls} calls: 2 for the 80 read on (40 a call), 3 for each pair of first reads`);
  assert.ok(fresh.every((k) => r.series.get(k).length === 31 * 24 + 1), '745 hours each, no gaps at the chunks\' seams');
  const one = await H.hourlyHistory(fakeLlama().getJson, [key(900)], { now: NOW, spacingMs: 0 });
  assert.equal(one.calls, 2);
});

test('2. a coin that 400s its whole call is singled out by halving (at most maxSplits) and reported refused; the others are answered; a coin DefiLlama leaves out is unknown, with no split', async () => {
  const BAD = key(20), UNK = key(2000), good = Array.from({ length: 40 }, (_, i) => key(i)).filter((k) => k !== BAD);
  const f = fakeLlama({ bad: new Set([BAD]) });
  const keys = [...good.slice(0, 20), BAD, ...good.slice(20)]; // one full batch of 40, the bad coin in its middle
  const r = await H.hourlyHistory(f.getJson, keys, { now: NOW, from: NOW - 3 * 3600, spacingMs: 0 });
  assert.ok(good.every((k) => r.series.has(k)), 'the batch\'s other coins answered');
  assert.deepEqual(r.refused, [BAD]); assert.equal(r.why, 'HTTP 400');
  assert.ok(r.splits <= H.HOURLY.maxSplits && r.calls <= 1 + 2 * H.HOURLY.maxSplits, `${r.splits} splits, ${r.calls} calls`);
  assert.deepEqual(r.absent, []);
  // capped: with 2 splits allowed, the part still refused is unread this pass (not refused: its good coins are asked again)
  const capped = await H.hourlyHistory(fakeLlama({ bad: new Set([BAD]) }).getJson, keys, { now: NOW, from: NOW - 3 * 3600, spacingMs: 0, maxSplits: 2 });
  assert.equal(capped.splits, 2); assert.deepEqual(capped.refused, []);
  assert.ok(capped.unread.includes(BAD) && capped.unread.length > 1 && capped.unread.length <= 10 && capped.series.size === 40 - capped.unread.length);
  // unknown: a 200 answer without it
  const g = fakeLlama({ unknown: new Set([UNK]) });
  const u = await H.hourlyHistory(g.getJson, [...good, UNK], { now: NOW, from: NOW - 3 * 3600, spacingMs: 0 });
  assert.deepEqual(u.absent, [UNK]); assert.equal(u.splits, 0); assert.equal(u.calls, 1); assert.deepEqual(u.refused, []);
});

test('3. a 400 naming a lower maximum is read on with (no split, no coin refused)', async () => {
  const f = fakeLlama({ maxPoints: 200 });
  const keys = Array.from({ length: 40 }, (_, i) => key(i));
  const r = await H.hourlyHistory(f.getJson, keys, { now: NOW, from: NOW - 8 * 3600, spacingMs: 0 });
  assert.equal(r.maxPoints, 200); assert.equal(r.splits, 0); assert.deepEqual(r.refused, []);
  assert.ok(keys.every((k) => r.series.get(k)?.length === 9), 'every coin\'s 9 hours');
  const ok = f.urls.slice(1).map(f.shape);
  assert.ok(ok.every((s) => s.coins * s.span <= 200), 'the calls after the refusal within the maximum it named');
});

test('4. the cache: a coin answered without, or refused alone, is asked again 12 hours on; a coin with points every 2 hours', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-hlim-')), file = path.join(dir, 'h.json'), t0 = NOW * 1000;
  const c = H.makeHourlyCache(file, { now: t0 });
  c.put('ethereum:0xno', [], { no: true });
  c.put('ethereum:0xpts', [{ t: NOW - 3600, price: 2 }], { no: true }); // holds points: the mark does not apply
  c.put('ethereum:0xmiss', []); // unanswered (a timeout): every 2 hours, as before
  c.save();
  const at = (h) => H.makeHourlyCache(file, { now: t0 + h * 3600e3 });
  assert.deepEqual(['ethereum:0xno', 'ethereum:0xpts', 'ethereum:0xmiss'].map((k) => at(2).due(k)), [false, true, true]);
  assert.equal(at(11.9).due('ethereum:0xno'), false);
  assert.equal(at(12).due('ethereum:0xno'), true);
  // answered later: the mark goes with the first points
  const c2 = at(12); c2.put('ethereum:0xno', [{ t: NOW + 11 * 3600, price: 2 }], { no: false }); c2.save();
  assert.equal(H.makeHourlyCache(file, { now: t0 + 14 * 3600e3 }).due('ethereum:0xno'), true);
});

test('planHourly: cheapest first; coins packed only while that saves calls; pairs for the 31-day first reads', () => {
  const starts = new Map([
    ...Array.from({ length: 45 }, (_, i) => [key(i), Math.floor(NOW / 3600) * 3600 - 3600 * (1 + (i % 4))]),
    ...Array.from({ length: 5 }, (_, i) => [key(100 + i), NOW - 744 * 3600]),
  ]);
  const plan = H.planHourly(starts, { now: NOW });
  assert.deepEqual(plan.map((r) => r.keys.length), [40, 5, 2, 2, 1]);
  assert.ok(plan.every((r, i) => i === 0 || Math.floor((NOW - r.start) / 3600) >= Math.floor((NOW - plan[i - 1].start) / 3600)), 'ascending points needed');
  assert.ok(plan[0].start === Math.min(...plan[0].keys.map((k) => starts.get(k))), 'a request reads from its earliest start');
});

test('5. the scan (fake world): the public line "hourly prices: …" counts the tokens, a coin DefiLlama leaves out is marked and not asked again on the next pass; no address or amount in it', () => {
  const DUMMY = 'hourly limit test dummy passphrase, not a secret', T1 = '0x' + '1'.repeat(40); // a made-up token of the fake world
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-hlim-scan-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const pass = () => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fakes', 'fake-scan.mjs')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, FAKE_LLAMA_HOURLY_UNKNOWN: T1 } });
  const lineOf = (r) => r.stdout.split('\n').find((l) => l.startsWith('hourly prices: '));
  const r1 = pass();
  assert.ok(r1.stdout.includes('PASS sealed outputs'), r1.stdout + r1.stderr);
  const l1 = lineOf(r1);
  assert.ok(/^hourly prices: ethereum (\d+) tokens asked, (\d+) answered, 0 refused, 1 unknown to DefiLlama, 0 unanswered, 0 left for later, 0 cached; \d+ calls, 0 splits$/.test(l1 || ''), l1);
  assert.ok(!/0x[0-9a-f]{6,}|\$\d/i.test(l1));
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'cache', 'history-1h.json'), 'utf8'));
  assert.equal(cache.entries[`ethereum:${T1}`]?.no, 1, 'the coin left out is marked');
  const l2 = lineOf(pass());
  const asked1 = Number(/(\d+) tokens asked/.exec(l1)[1]);
  assert.ok(/^hourly prices: ethereum 0 tokens asked, 0 answered, 0 refused, 0 unknown to DefiLlama, 0 unanswered, 0 left for later, (\d+) cached/.test(l2 || '') && Number(/(\d+) cached/.exec(l2)[1]) === asked1, `the next pass: nothing due (the left-out coin waits 12 hours): ${l2}`);
});
