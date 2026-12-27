// The simulator's own tests: the rules it must keep, and for each one a planted fault that must be caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import { View, LookAhead } from './view.mjs';
import { assertOpen, ExamLocked, EXAM_FROM, PILOT, HOUR, MONTHS } from './period.mjs';
import { rpc, NODE } from './net.mjs';
import { growth, build, wMedian } from './dataset.mjs';
import { bridgeShare, lineShare, accrue, cdf, inZones } from './fees.mjs';
import { zones, rungs } from './ladder.mjs';
import { simulate, Wallet, quotePool, bestRoute, indexPairs } from './engine.mjs';
import { Policy, rnd } from './policies.mjs';
import { hold, halfHalf, randomPicks } from './baselines.mjs';
import { auditWallet, auditGaps, auditUniverse } from './audit.mjs';
import { followed } from './samples.mjs';
import { makeGrid, FACTORS, imbalance, PILOT10, SCENARIOS, scenarioPolicy, toPolicy } from './grid.mjs';
import { sandwiched, refused, blackout, wash, worstDay, bestPool } from './stress.mjs';
import { draws, range, realityCheck, daily, maxDrawdown, mean } from './stats.mjs';
import { inside } from './validate.mjs';
import { fakeRaw, fakeData, COIN, CAKE } from './fake.mjs';
import { paidBetween, rewardGain, gaugeAt } from './farm.mjs';
import { USDC, WETH } from './coins.mjs';
import { aliveList, aliveAt, joinLives } from './aero.mjs';
import { fingerprint, PROTOCOL } from './protocol.mjs';
import { policyOf } from './trainrun.mjs';
import { judge, kept, compare, patient } from './judge.mjs';
import { finalTable } from './finaltable.mjs';
import { verdict, chances } from './exam.mjs';
import { classify, ROUTERS } from './volume.mjs';
import { sampleParts, recentLogs } from './discover.mjs';
import { logsFrom, LOGS, RECENT, agreed, doubtful } from './net.mjs';
import { settle } from './verify.mjs';
import { execFileSync } from 'node:child_process';
import { makeClock } from './clock.mjs';
import { start as startMonths, runTo, carry, flush } from './months.mjs';

const T = 24 * 20, H0 = 24 * 8, H1 = T - 1;
const { raw: RAW, D } = fakeData({ T });
const pol = (o = {}) => new Policy({ classes: ['major', 'est'], minTvl: 1, rank: 'fees', minScore: -Infinity, payback: null, ...o });
const run = (d, o = {}, p = {}) => simulate(d, { id: 't', start: 10_000, home: 'usdc', policy: pol(p), h0: H0, h1: H1, ...o });

test('the exam period is locked for every reader', async () => {
  assert.doesNotThrow(() => assertOpen(PILOT.to));
  assert.throws(() => assertOpen(EXAM_FROM + HOUR), ExamLocked);
  await assert.rejects(rpc(NODE.base, 'eth_call', [], { at: EXAM_FROM + 1 }), ExamLocked);
  await assert.rejects(rpc(NODE.base, 'eth_call', []), /no time/); // a read that does not say when it is about
  assert.throws(() => fakeData({ T: 48, t0: EXAM_FROM - 24 * HOUR }), ExamLocked);
});

test('a decision cannot read its own hour or a later one', () => {
  const v = new View(D, 50);
  assert.equal(v.pool('sp', 0, 49), D.sp[49]);
  for (const h of [50, 51, T - 1]) { assert.throws(() => v.pool('sp', 0, h), LookAhead); assert.throws(() => v.usd(0, h), LookAhead); assert.throws(() => v.poolAge(0, h), LookAhead); }
  assert.throws(() => v.setClock(49)); assert.equal(Object.keys(v).some((k) => ArrayBuffer.isView(v[k])), false);
  // planted: a policy that peeks one hour ahead stops the run
  assert.throws(() => simulate(D, { id: 'peek', start: 1000, policy: { decide: (view, me, h) => { view.pool('sp', 0, h); return []; } }, h0: H0, h1: H1 }), LookAhead);
});

test('what happens later does not change what was decided earlier', () => {
  const cut = H0 + 100, raw2 = fakeRaw({ T }); // the same past, another future
  for (let h = cut; h < T; h++) for (const id of Object.keys(raw2.states[h])) { const r = [...raw2.states[h][id]]; r[1] += 500; r[0] = BigInt(Math.floor(Number(BigInt('0x' + r[0])) * 1.0253)).toString(16); raw2.states[h][id] = r; }
  const a = run(D), b = run(build(raw2)), upTo = (w) => w.series.filter(([h]) => h < cut).map(([, v]) => v);
  assert.deepEqual(upTo(a), upTo(b)); assert.ok(a.series.at(-1)[1] !== b.series.at(-1)[1]);
});

test('fee counters: wrap at 2^256, and an unread hour is unread, its fees kept for the next read', () => {
  assert.equal(growth('f'.repeat(64), '1' + '0'.repeat(32)), 1 + 2 ** -128);
  const w = fakeData({ T, wrap: true }).D; for (let h = 1; h < T; h++) assert.ok(Math.abs(w.g1[h] / D.g1[h] - 1) < 1e-9);
  const gap = [H0 + 40, H0 + 41, H0 + 42], g = fakeData({ T, missing: gap });
  assert.deepEqual(auditGaps(g.D, g.raw), []);
  assert.ok(Number.isNaN(g.D.sp[H0 + 41]) && Number.isNaN(g.D.g0[H0 + 41]));
  assert.ok(Math.abs(g.D.g0[H0 + 43] - [40, 41, 42, 43].reduce((s, x) => s + D.g0[H0 + x], 0)) < 1e-9 * D.g0[H0 + 43]);
  const a = run(D, {}, { full: true, trigger: 'none', better: null, exitDecay: null }), b = run(g.D, {}, { full: true, trigger: 'none', better: null, exitDecay: null });
  assert.ok(Math.abs(a.led.fees / b.led.fees - 1) < 0.01, 'the same fees with and without the gap');
  // planted: a missing hour taken as zero
  g.D.g0[H0 + 43] = D.g0[H0 + 43]; assert.ok(auditGaps(g.D, g.raw).some((x) => /add up/.test(x)));
  g.D.sp[H0 + 41] = 0; assert.ok(auditGaps(g.D, g.raw).some((x) => /not read but has a value/.test(x)));
});

test('share of the hour in range: the bridge agrees with simulated paths', () => {
  assert.equal(lineShare(0, 10, -5, 5), 0.5); assert.equal(lineShare(7, 7, 0, 5), 0); assert.equal(bridgeShare(0, 0, -1000, 1000, 10), 1); assert.equal(bridgeShare(0, 5, 500, 900, 10), 0);
  assert.ok(Math.abs(cdf(1.96) - 0.975) < 1e-4);
  const n = 60, reps = 1500;
  for (const [a, b, lo, hi, s] of [[0, 0, -10, 10, 20], [0, 30, -50, 20, 25], [40, 45, -30, 35, 30]]) {
    let hit = 0;
    for (let r = 0; r < reps; r++) { const x = [0]; for (let i = 1; i <= n; i++) x.push(x[i - 1] + (s / Math.sqrt(n)) * Math.sqrt(-2 * Math.log(1 - rnd(r, i, 1))) * Math.cos(2 * Math.PI * rnd(r, i, 2))); for (let i = 0; i < n; i++) { const y = a + x[i] + ((i + 0.5) / n) * (b - a - x[n]); if (y >= lo && y < hi) hit++; } }
    assert.ok(Math.abs(hit / reps / n - bridgeShare(a, b, lo, hi, s)) < 0.025, `${a} ${b}`);
  }
});

test('fees: none out of range, diluted by the own liquidity', () => {
  const h = H0 + 5, t = D.tick[h];
  assert.deepEqual(accrue(D, 0, h, { lo: t + 5000, hi: t + 6000, L: 1e15 }), [0, 0]);
  const small = accrue(D, 0, h, { lo: t - 9000, hi: t + 9000, L: 1 }), big = accrue(D, 0, h, { lo: t - 9000, hi: t + 9000, L: 1e18 }); // as much as the pool has
  assert.ok(Math.abs(big[0] / (small[0] * 1e18) - 0.5) < 1e-9);
  const w = run(D); assert.ok(w.led.fees > 0 && w.closed.length > 0); assert.deepEqual(auditWallet(D, w), []);
  // planted: fees counted out of range; dilution forgotten
  const out = run(D, { faults: { feesOutOfRange: true } }, { k: 0.2, trigger: 'none', better: null, exitDecay: null }); assert.ok(auditWallet(D, out).some((x) => /never near|more than the pool/.test(x)));
  const nod = run(D, { start: 3_000_000, faults: { noDilution: true } }, { maxShare: 1, trigger: 'none', better: null, k: 3 }); assert.ok(auditWallet(D, nod).some((x) => /more than the pool/.test(x)));
  assert.deepEqual(auditWallet(D, run(D, { start: 3_000_000 }, { maxShare: 1, trigger: 'none', better: null, k: 3 })), []);
});

test('costs: every transaction pays gas, an unread gas price is no free ride', () => {
  const w = run(D); assert.ok(w.led.gas > 0 && w.led.swap > 0);
  assert.ok(auditWallet(D, run(D, { faults: { freeGas: true } })).some((x) => /gas/.test(x))); // planted
  const d2 = fakeData({ T }).D; d2.gasWei.fill(NaN); const x = run(d2); assert.equal(x.pos.length + x.closed.length, 0); assert.ok(x.notes.some((n) => /gas not read/.test(n.note)));
});

test('swaps: fee and impact come from the pool; a bigger swap pays a worse price; no liquidity, no sale', () => {
  indexPairs(D); const h = 100, p = D.pools[0], s2 = D.sp[h] ** 2, out = (x) => quotePool(D, p, h, 0, x) / (x * s2);
  assert.ok(Math.abs(out(1) - 0.9995) < 1e-9); assert.ok(out(1e12) < out(1e10) && out(1e10) < out(1e6));
  const r = bestRoute(D, h, D.usdc, D.pools[2].c0, 1000); assert.equal(r.hops, 2); assert.equal(r.path[0], 0); // through ETH, by the cheaper pool
  // planted: a deserted pool that shows ETH 10% under the market is no route, and an engine that uses it is caught
  const f = fakeRaw({ T }), bait = { ...f.follow[1], id: '0x' + 'd4'.repeat(20), fee: 10000, spacing: 200 }; f.follow.push(bait);
  for (let x = 0; x < T; x++) { const q = [...f.states[x][f.follow[1].id]]; q[0] = BigInt(Math.floor(Number(BigInt('0x' + q[0])) * Math.sqrt(1.1))).toString(16); q[2] = (10n ** 16n).toString(16); f.states[x][bait.id] = q; }
  const b = indexPairs(build(f)), good = bestRoute(b, h, b.usdc, b.eth, 100), lured = bestRoute(b, h, b.usdc, b.eth, 100, { anyPrice: true }); assert.equal(good.path[0], 0); assert.equal(lured.path[0], 3); assert.ok(lured.out > 1.05 * good.out);
  assert.deepEqual(auditWallet(b, run(b)), []); assert.ok(auditWallet(b, run(b, { faults: { anyPrice: true } })).some((x) => /above the market/.test(x)));
  const dead = fakeData({ T, dieAt: H0 + 60 }).D; indexPairs(dead); assert.equal(bestRoute(dead, H0 + 61, dead.pools[2].c0, dead.usdc, 1000).out, 0);
});

test('the books add up every hour; planted errors stop the run', () => {
  const w = run(D, {}, { n: 3, compound: false }), b = w.series.at(-1); assert.ok(Math.abs(b[1] - (10_000 + b[2] + b[3] + b[4] - b[5] - b[6])) < 0.01); assert.ok(w.led.div < 0);
  assert.throws(() => run(D, { faults: { feesTwice: true } }), /books off/); // planted: fees paid out twice at a re-range
  const x = new Wallet(D, { start: 1000, home: 'usdc', h0: H0 }); x.check(H0); x.led.fees += 1; assert.throws(() => x.check(H0), /books off/); // planted: a dollar from nowhere
  x.led.fees -= 1; x.bal.set(D.usdc, 999); assert.throws(() => x.check(H0), /books off/);
});

test('a pool that dies stays in the data and its owner takes the loss', () => {
  const dieAt = H0 + 60, { raw, D: d } = fakeData({ T, dieAt }), only = { classes: ['est'], full: true, trigger: 'none', better: null, exitDecay: null, exitDrain: null, exitDev: null };
  const w = simulate(d, { id: 'x', start: 10_000, policy: pol(only), h0: H0, h1: H1 }); assert.equal(w.pos.length + w.closed.length > 0, true); assert.ok(w.series.at(-1)[1] < 5000, 'lost with the coin');
  // the universe: rebuilt from samples, the dead pool must be in it
  const samples = raw.hours.filter((_, h) => h % 4 === 0).map((t, i) => ({ t, block: i, pools: Object.fromEntries(raw.follow.filter((p) => p.met.length && (p.t0 !== COIN || t < raw.hours[0] + dieAt * 3600)).map((p) => [p.id, { v: 3, n: 5, in0: 0, in1: 5e18, sp: p.t0 === COIN ? 0.044 : 2e4, L: 1 }])) }));
  const meta = { pools: Object.fromEntries(raw.follow.map(({ met, ...p }) => [p.id, p])), tokens: raw.tokens };
  const f = followed('ethereum', samples, meta, {}); assert.equal(f.pools.length, 3); assert.ok(f.pools.find((p) => p.t0 === COIN).met.at(-1) < raw.hours[0] + (dieAt + 24 * 7) * 3600);
  assert.deepEqual(auditUniverse(d, 'ethereum', samples, meta), []);
  const alive = build({ ...raw, follow: raw.follow.filter((p) => p.t0 !== COIN) }); assert.equal(auditUniverse(alive, 'ethereum', samples, meta).length, 1); // planted: dropped because it is gone today
});

test('selling everything when the gas of one sale is paid in the next coin', () => {
  const w = new Wallet(D, { id: 'g', start: 10_000, home: 'usdc', h0: H0 }), other = D.coins.findIndex((c) => c.addr === COIN); w.bal = new Map([[D.eth, 1], [other, 100]]); w.led.price += w.count(H0) - w.booked(); const was = w.payGas.bind(w);
  w.payGas = (u, n, h) => { const g = was(u, n, h); const c = [...w.bal.keys()].find((k) => k !== w.home && w.bal.get(k) > 0); if (c != null) { const x = w.bal.get(c) * 0.01; w.add(c, -x); w.led.gas += x * w.usd(c, h); } return g; };
  w.toCash(H0, 'all'); w.check(H0); assert.equal(w.bal.get(D.eth), 0); assert.equal(w.bal.get(other), 0); assert.ok(w.bal.get(w.home) > 1000);
});

test('market price: the pools agree, an off-market pool does not set it, a later price is never used', () => {
  assert.equal(wMedian([[1, 1], [2, 10], [50, 3]]), 2);
  const c = D.pools[2].c0; assert.equal(D.src[c * T + 50], 1);
  const raw = fakeRaw({ T }); for (const p of raw.llama[COIN]) p[1] *= 0.5; // the only pool says twice the market
  const d = build(raw); assert.equal(d.src[c * T + 50], 3); assert.ok(Math.abs(d.usd[c * T + 50] / D.usd[c * T + 50] - 0.5) < 0.01);
  const late = fakeRaw({ T }); late.llama[COIN] = late.llama[COIN].map(([t, x]) => [t + 1800, x]); const l = build(late); assert.ok(Math.abs(l.alt[c * T + 50] / (late.llama[COIN][49][1]) - 1) < 1e-12);
  assert.equal(new Policy({ classes: ['est'], minTvl: 1 }).ranked(new View(d, H0), 1000, new Set()).length, 0); // and such a pool is not bought
});

test('a pool that ends an hour at an absurd price does not make its owner rich', () => {
  const raw = fakeRaw({ T }), id = raw.follow[2].id, at = H0 + 50; raw.states[at][id] = [((2n ** 96n) * 10n ** 9n).toString(16), 414000, ...raw.states[at][id].slice(2)]; // COIN/ETH at a billion squared
  const d = build(raw), w = simulate(d, { id: 'x', start: 10_000, policy: pol({ classes: ['est'], full: true, trigger: 'none', better: null, exitDecay: null, exitDrain: null, exitDev: null }), h0: H0, h1: H0 + 60 }), v = w.series.map((x) => x[1]);
  assert.equal(w.pos.length, 1); assert.ok(Math.max(...v) < 1.2 * v[0], String(Math.max(...v))); assert.deepEqual(auditWallet(d, w).filter((x) => /above|books/.test(x)), []);
});

test('holding: the baselines are what the coins did', () => {
  const e = hold(D, { start: 1000, coin: 'eth', h0: H0, h1: H1 }), g = D.usd[D.eth * T + H1] / D.usd[D.eth * T + H0]; assert.ok(Math.abs(e.series.at(-1)[1] - 1000 * g) < 1e-6);
  assert.equal(hold(D, { start: 1000, coin: 'usdc', h0: H0, h1: H1 }).series.at(-1)[1], 1000);
  const h = halfHalf(D, { start: 1000, h0: H0, h1: H1 }).series.at(-1)[1]; assert.ok(Math.abs(h - (500 + 500 * g)) < 3);
});

test('the same run twice is the same to the cent; random picks differ by seed', () => {
  assert.deepEqual(run(D).series, run(D).series);
  const o = { start: 5000, h0: H0, h1: H1 }; assert.ok(new Set([1, 2, 3, 4, 5, 6].map((k) => randomPicks(D, o, ['major', 'est'], k).series.at(-1)[1])).size > 1);
});

test('fee growth inside a range from the ticks', () => {
  const M = 1n << 256n; assert.deepEqual(inside(5, [100n, 50n], 0, 10, [30n, 10n], [20n, 5n]), [50n, 35n]);
  assert.deepEqual(inside(5, [1n, 1n], 0, 10, [M - 9n, 0n], [0n, 0n]), [10n, 1n]); // wraps
});

test('a bot asks first: a pool the chain says is thin is not entered, the next one is; leaving still sells', () => {
  const o = { rank: 'fees', better: null, n: 2, full: true, trigger: 'none', exitDecay: null }, n = run(D, {}, o), first = D.pools[2], thin = { ...D, thin: undefined, thinOf: undefined, quoteFix: new Map([0, 1].map((s) => [`${first.i}:5:${s}`, [1, 0.5]])) };
  assert.ok(quotePool(D, first, H0, 0, 1e6) > 7 * quotePool(thin, first, H0, 0, 1e6)); assert.ok([...n.closed, ...n.pos].some((q) => q.p === 2)); // half for each time the amount asked about, at most three times
  const w = run(thin, {}, o); assert.deepEqual(auditWallet(D, w), []);
  assert.ok(![...w.closed, ...w.pos].some((q) => q.p === first.i)); assert.ok(w.pos.length > 0); const no = w.notes.filter((x) => /not moved/.test(x.note)); assert.ok(no.length && no.every((x) => x.swaps.length)); assert.ok(no.every((x, i) => !i || x.h - no[i - 1].h >= 1));
  const dumb = run(thin, { faults: { anyPrice: true } }, o); assert.ok(dumb.led.swap > 10 * w.led.swap); // the planted fault: a bot that does not ask
  const off = run({ ...thin, askFirst: false }, {}, o); assert.ok([...off.closed, ...off.pos].some((q) => q.p === 2)); assert.equal(off.notes.filter((x) => /not moved/.test(x.note)).length, 0); // the runs without the rule
  const many = { ...D, quoteFix: new Map([[`${first.i}:${H0}:0`, [[1e5, 0.9], [1e6, 0.5]]]]) }, at = (amt) => quotePool(many, first, H0, 0, amt) / quotePool(D, first, H0, 0, amt); assert.ok(Math.abs(at(1e5) - 0.9) < 1e-9 && Math.abs(at(1e6) - 0.5) < 1e-9 && at(5e5) < 0.9 && at(5e5) > 0.5 && at(5e4) > 0.9 && at(2e6) < 0.5); // every amount asked about gets its own answer
  const old = { ...D, thin: undefined, thinOf: undefined, quoteFix: new Map([[`${first.i}:5:0`, [1, 0.99]]]) }; assert.equal(quotePool(old, first, H0, 0, 1e6), quotePool(D, first, H0, 0, 1e6)); // a good answer says nothing about other hours
});

test('zones: fees of a spike far from the price are not given to a range near it', () => {
  // a small pool walked swap by swap with the contract's own rule: a tick's outside counter flips when it is crossed
  const ts = [-3000, -400, -100, 120, 500, 2500], M = (1n << 256n) - 1n, U = 1n << 128n; let tick = 0, g = 5n * U; const out = new Map(ts.map((t) => [t, t <= tick ? 1n * U : 0n]));
  const real = new Map(), move = (to) => { const up = to > tick; while (tick !== to) { if (!up && out.has(tick)) out.set(tick, (g - out.get(tick)) & M); if (up) tick++; else tick--; g += U; const at = up ? tick - 1 : tick; real.set(at, (real.get(at) || 0) + 1); if (up && out.has(tick)) out.set(tick, (g - out.get(tick)) & M); } };
  const snap = () => [ts.map((t) => [out.get(t).toString(16), '0']), ['0', tick, '0', g.toString(16), '0']];
  move(30); move(-20); const [a, r0] = snap(); real.clear();
  move(60); move(-150); move(2900); move(10); const [b, r1] = snap(); // a wild hour: far up and back
  const z = zones(ts, a, b, r0, r1), sum = (lo, hi) => [...real].filter(([t]) => t >= lo && t < hi).reduce((s, x) => s + x[1], 0), edge = [-1e9, ...ts, 1e9];
  assert.deepEqual(z.z, ts); z.g0.forEach((x, i) => assert.ok(Math.abs(x - sum(edge[i], edge[i + 1])) < 1e-9, `zone ${i}`));
  const E = { zn: [z.z.length], zt: Int32Array.from([...z.z, 0, 0]), zg0: Float64Array.from([...z.g0, 0, 0]), zg1: new Float64Array(9) };
  assert.ok(sum(2500, 1e9) > 300); assert.equal(inZones(E, 0, -20, 10, -887200, 887200, 40)[0], sum(-3000, 2500)); // a full range is not paid for the far spike either: its own liquidity would have thinned it away
  assert.equal(inZones(E, 0, -20, 2600, -887200, 887200, 40)[0], sum(-3000, 1e9)); // unless the price ends there
  assert.equal(inZones(E, 0, -20, 10, -100, 500, 40)[0], sum(-100, 500)); // edges on rungs: exact
  const all = sum(-1e9, 1e9), near = inZones(E, 0, -20, 10, -200, 200, 40)[0]; assert.ok(all / sum(-200, 200) > 5, 'the counter alone would give over five times too much'); assert.ok(near / sum(-200, 200) > 0.6 && near / sum(-200, 200) < 1.6, String(near / sum(-200, 200)));
  // a rung cleared or set anew within the hour is dropped, its zones joined, nothing invented
  const y = zones(ts, a, b.map((x, i) => (i === 3 ? null : x)), r0, r1); assert.equal(y.z.length, 5); assert.ok(Math.abs(y.g0.reduce((s, x) => s + x, 0) - all) < 1e-9);
  const n = zones(ts, a, b.map((x, i) => (i === 2 ? [((g + 9n * U) & M).toString(16), '0'] : x)), r0, r1); assert.ok(n.g0.every((x) => x >= 0 && x <= all));
  assert.deepEqual(rungs([-500, -90, -10, 5, 40, 700], 0, 0.01, [0.1, 1]), [-90, -10, 5, 40]);
});

test('CAKE farms: paid by time in range and by the staked liquidity, at the rate of the moment, nothing after a period ends', () => {
  const farm = { change: H0 + 80, end: H0 + 160, again: H0 + 200 }, { D: d } = fakeData({ T, farm }), F = d.farm, P = d.pools[1].i, at = (h) => P * T + h;
  assert.equal(F.coin[P], d.pools[3].c0); assert.ok(Math.abs(F.paid[at(H0 + 10)] - 108) < 1e-4 && Math.abs(F.paid[at(farm.change + 5)] - 36) < 1e-4); assert.equal(F.paid[at(farm.end + 5)], 0); assert.equal(F.rate[at(farm.end + 5)], 0);
  const half = { ts: 3600, start: 0, end: 5400, all: 10, cps: 1, p: { a: [10] } }; // a period that ran out half way and the next one 15 minutes later
  assert.equal(paidBetween({ ...half, ts: 0 }, half, 'a'), 3600); assert.equal(paidBetween(half, { ...half, ts: 7200 }, 'a'), 1800); assert.equal(paidBetween(half, { ts: 7200, start: 6300, end: 9999, all: 10, cps: 3, p: { a: [5] } }, 'a'), 1800 + 900 * 1.5);
  const h = H0 + 20, t = d.tick[at(h)], full = { lo: t - 20000, hi: t + 20000 }, a = rewardGain(d, P, h, { ...full, L: 1 }), st = F.paid[at(h)] / F.per[at(h)];
  assert.ok(st > 0.09e18 && st < 0.51e18, 'the staked part, not the pool\'s 1e18'); assert.ok(Math.abs(a / F.per[at(h)] - 1) < 1e-6); assert.ok(Math.abs(rewardGain(d, P, h, { ...full, L: st }) / F.paid[at(h)] - 0.5) < 1e-9); assert.equal(rewardGain(d, P, h, { lo: t + 9000, hi: t + 9500, L: 1 }), 0); assert.equal(rewardGain(d, 0, h, { ...full, L: 1 }), 0);
  const o = { farm: 'sell', trigger: 'exit+12h', better: null, exitDecay: null, exitDrain: null, exitDev: null, k: 0.3, pick: (v, f) => f.i === P, maxShare: 1 }, go = (x = {}, faults = {}) => run(d, { faults }, { ...o, ...x });
  const w = go(), k = go({ farm: 'hold' }), n = go({ farm: 'none' }); for (const x of [w, k, n, go({ trigger: 'none', k: 0.15 }), go({ k: 3 })]) assert.deepEqual(auditWallet(d, x), []);
  assert.ok(w.led.reward > 0 && w.led.rewardSale > 0 && w.sold.get(F.coin[P]) > 0 && w.closed.length > 0); assert.ok(k.led.rewardSale === 0 && k.rew.get(F.coin[P]) > 0 && k.led.rewardPrice !== 0); assert.equal(n.led.reward, 0); assert.ok(w.led.gas > n.led.gas);
  // planted: paid out of range; the whole pool's liquidity for the staked part; the rate as a constant; paid after the end
  for (const [f, say] of [['rewardOutOfRange', /more reward/], ['wholePool', /less reward/], ['constantRate', /more reward/], ['pastEnd', /more reward/]]) assert.ok(auditWallet(d, go(f === 'rewardOutOfRange' ? { trigger: 'none', k: 0.15 } : { k: 3 }, { [f]: true })).some((x) => say.test(x)), f);
  assert.equal(new View(d, h).farm(P, h - 1).rate.toFixed(6), '0.030000'); assert.throws(() => new View(d, h).farm(P, h), LookAhead); assert.ok(d.coins.some((c) => c.addr === CAKE));
});

test('Aerodrome gauges: the week\'s coins until they run out; staked, the swap fees are gone', () => {
  const hx = (x) => BigInt(x).toString(16), g = [hx(1000n), hx(0n), hx(2n * 10n ** 18n), 100, hx(50n * 10n ** 18n), 7200]; // 2 a second, 50 left, counter last moved at 100
  assert.deepEqual([gaugeAt(g, 110).add, gaugeAt(g, 110).left], [0.02, 30]); assert.deepEqual([gaugeAt(g, 500).add, gaugeAt(g, 500).left], [0.05, 0]); // runs dry after 25 seconds
  const raw = fakeRaw({ T }), p = raw.follow[1], end = raw.hours[H0 + 100], tok = '0x940181a94a35a4569e4529a3cdfb74e38fd98631'; Object.assign(p, { dex: 'aerodrome', gauge: '0x1' });
  raw.follow.push({ id: '0x' + 'f6'.repeat(20), v: 3, dex: 'uniswap', t0: tok, t1: WETH.ethereum, fee: 3000, spacing: 60, hooks: '0x0000000000000000000000000000000000000000', met: raw.follow[0].met }); raw.tokens[tok] = { sym: 'AERO', d: 18 };
  let c = 0; for (let h = 0; h < T; h++) { const r = raw.states[h], on = h && h <= H0 + 100, st = 4e17; if (on) c += (0.01 * 3600) / st; r[p.id] = [...r[p.id].slice(0, 5), 100000, h < H0 + 50 ? 3000 : 5000, [hx(BigInt(st)), BigInt(Math.round(c * 1e18 * 2 ** 60)) * 2n ** 68n + 0n ? (BigInt(Math.round(c * 1e18 * 2 ** 40)) * 2n ** 88n).toString(16) : '0', hx(10n ** 16n), raw.hours[h], hx(BigInt(Math.max(0, H0 + 100 - h)) * 36n * 10n ** 18n), end]]; r[raw.follow.at(-1).id] = r[raw.follow[2].id]; }
  raw.alive = { '0x1': [[raw.hours[0], 1]] }; const d = build(raw), P = 1, F = d.farm; assert.equal(d.coins[F.coin[P]].addr, tok); assert.ok(Math.abs(F.paid[P * T + H0] - 36) < 1e-3 && Math.abs(F.per[P * T + H0] * 4e17 - 36) < 1e-3); assert.equal(F.paid[P * T + H0 + 120], 0); assert.equal(F.rate[P * T + H0 + 120], 0);
  assert.ok(Math.abs(new View(d, T).fee(P, H0) - 0.003) < 1e-9 && Math.abs(new View(d, T).fee(P, H0 + 60) - 0.005) < 1e-9);
  const o = { farm: 'sell', trigger: 'exit', better: null, exitDecay: null, exitDrain: null, exitDev: null, k: 2, pick: (v, f) => f.i === P, maxShare: 1 }, go = (x, faults = {}) => run(d, { faults, h1: H0 + 90 }, { ...o, ...x });
  const w = go({}), n = go({ farm: 'none' }); assert.deepEqual([...auditWallet(d, w), ...auditWallet(d, n)], []); assert.ok(w.led.reward > 0 && w.led.fees === 0); assert.ok(n.led.reward === 0 && n.led.fees > 0);
  assert.ok(auditWallet(d, go({}, { bothPaid: true })).some((x) => /staked on Aerodrome/.test(x))); // planted: fees and AERO both
  // a killed gauge: who is staked goes on being paid, nobody new gets in; an unread one is not taken for a living one
  const dead = (alive) => { const e = build({ ...raw, alive }); return [e, run(e, { h1: H0 + 90 }, { ...o, trigger: 'none' })]; }, [k, x] = dead({ '0x1': [[raw.hours[0], 1], [raw.hours[H0 + 5], 0]] });
  assert.ok(k.farm.rate[P * T + H0 + 4] > 0 && k.farm.rate[P * T + H0 + 5] === 0 && k.farm.paid[P * T + H0 + 20] > 0); assert.ok(x.pos.concat(x.closed)[0].rewAll > 0); const at = x.led.reward;
  for (const a of [{ '0x1': [[raw.hours[0], 1], [raw.hours[H0], 0]] }, {}, null]) { const [, y] = dead(a); assert.equal(y.led.reward, 0); assert.ok(y.led.fees > 0); } assert.ok(at > 0);
});

test('gauges: a change of life is found to the hour, asked once a day', async () => {
  let n = 0; const born = 5 * 86400 + 7 * 3600, killed = 9 * 86400 + 13 * 3600, ask = async (l, t) => { n++; return l.map((g) => (g === 'c' ? null : g === 'b' ? 1 : t >= born && t < killed ? 1 : 0)); }, o = await aliveList(['a', 'b', 'c'], { from: 0, to: 20 * 86400, ask });
  assert.deepEqual(o.a, [[0, 0], [born, 1], [killed, 0]]); assert.deepEqual(o.b, [[0, 1]]); assert.deepEqual(o.c, []); assert.ok(n <= 32);
  assert.deepEqual([aliveAt(o.a, born - 1), aliveAt(o.a, born), aliveAt(o.a, killed), aliveAt(o.c, 5), aliveAt(undefined, 5)], [0, 1, 0, null, null]);
});

test('months: a wallet carried from one month\'s data to the next ends where one long run does', () => {
  const farm = { change: H0 + 80, end: H0 + 160, again: H0 + 200 }, raw = fakeRaw({ T, farm }), cut = H0 + 120, d = build(raw), from = cut - 168; // the second month knows the week before it
  const part = (a, b, drop = null) => build({ ...raw, hours: raw.hours.slice(a, b), states: raw.states.slice(a, b), farm: { ...raw.farm, hours: raw.farm.hours.slice(a, b) }, follow: raw.follow.filter((p) => p.id !== drop).reverse() }); // other pool and coin numbers
  const o = { classes: ['major', 'est'], minTvl: 1, rank: 'fees', minScore: -Infinity, payback: null, farm: 'hold', n: 2, k: 0.5, better: null, exitDecay: null, maxShare: 1 }, S = { id: 'm', start: 20_000, home: 'usdc', h0: H0 };
  const one = simulate(d, { ...S, h1: H1, policy: new Policy(o) }), r = runTo(startMonths(part(0, cut + 1), { ...S, policy: new Policy(o) }), cut); assert.deepEqual(auditWallet(r.w.D, r.w), []); const held = r.w.pos.length; assert.ok(held > 0);
  const N = part(from, T); carry(r, N); assert.equal(r.w.pos.length, held); runTo(r, H1 - from); assert.deepEqual(auditWallet(N, r.w), []); flush(r);
  assert.equal(r.out.series.length, one.series.length); assert.ok(Math.abs(r.out.series.at(-1)[1] / one.series.at(-1)[1] - 1) < 0.02, `${r.out.series.at(-1)[1]} ${one.series.at(-1)[1]}`); assert.ok(Math.abs(r.out.seams[0][1]) < 20);
  // a pool the next month no longer follows is left before the crossing
  const g = runTo(startMonths(part(0, cut + 1), { ...S, policy: new Policy(o) }), cut), gone = g.w.D.pools[g.w.pos[0].p].id; carry(g, part(from, T, gone)); assert.ok(g.out.closed.some((q) => q.p === gone && q.why === 'no longer followed')); runTo(g, 200); assert.deepEqual(auditWallet(g.w.D, g.w), []);
});

test('stress: worse swaps, refused and late transactions, a day off, wash trading each cost what they should', () => {
  const o = {}, p = { trigger: 'exit', k: 0.5, better: null }, n = run(D, o, p), go = (stress) => { const w = run(D, { stress }, p); assert.deepEqual(auditWallet(D, w), []); return w; }, sw = n.trades.reduce((s, t) => s + t.inV, 0);
  const a = go(sandwiched()); assert.ok(a.led.swap - n.led.swap > 0.007 * sw && a.led.swap - n.led.swap < 0.013 * sw, `${a.led.swap - n.led.swap} of ${sw}`);
  const b = go(refused(3, 1)); assert.ok(b.series.at(-1)[1] !== n.series.at(-1)[1]);
  const base = Math.round(D.hours[0] / 3600), at = worstDay(n.series), c = go(blackout(at + base)); assert.ok(at > 0); assert.ok(c.trades.every((t) => t.h < at || t.h >= at + 24)); assert.ok(n.trades.length > 0);
  const best = bestPool(n.closed.map((q) => ({ ...q, p: D.pools[q.p].id }))), d = go(wash(best)); assert.ok(d.led.fees < 0.7 * n.led.fees);
});

test('the contest is frozen: the grid, the rules and the limits are those written down before the first result', () => {
  assert.equal(fingerprint(), '7aa56ed9be61eaa6', 'something the results depend on was changed after the freeze'); assert.equal(PROTOCOL.tested, 126); assert.ok(PROTOCOL.finalists.length <= 5); assert.equal(PROTOCOL.thirds.flat().length, MONTHS.length);
});

test('the grid: 100 wallets, every value about equally often, pairs evenly mixed', () => {
  const g = makeGrid(); assert.equal(g.length, 100); assert.deepEqual(g, makeGrid());
  for (const [k, f0] of Object.entries(FACTORS)) {
    const { farm, fine, ...levels } = f0.levels, f = { ...f0, levels }, rows = g.filter((x) => x.group === k); assert.equal(rows.length, f.count);
    for (const [n, lv] of Object.entries(f.levels)) for (const v of lv) { if (n === 'farm' || n === 'fine') continue; const c = rows.filter((r) => JSON.stringify(r[n]) === JSON.stringify(v)).length; assert.ok(Math.abs(c - f.count / lv.length) < 1, `${k} ${n}`); }
    const names = Object.keys(f.levels), lines = rows.map((r, i) => Object.fromEntries(names.map((n) => [n, f.levels[n][Math.floor((i * f.levels[n].length) / f.count)]]))); assert.ok(imbalance(rows, names) < 0.2 * imbalance(lines, names));
  }
  const farms = ['none', 'sell', 'hold'].map((x) => g.filter((r) => r.chain === 'base' && r.farm === x).length); assert.ok(Math.max(...farms) - Math.min(...farms) <= 5, String(farms)); assert.ok(g.every((r) => r.chain === 'base' || r.farm === 'none')); assert.ok(g.filter((r) => r.fine).length >= 5 && g.filter((r) => r.fine).every((r) => r.classes.includes('like')));
  assert.equal(new Set(SCENARIOS.map((x) => x.id)).size, 16); for (const x of SCENARIOS) assert.ok(new Policy(scenarioPolicy(x)));
  assert.equal(PILOT10.length, 10); for (const p of PILOT10) assert.ok(new Policy(toPolicy(p)));
});

test('luck: chance alone rarely passes, a real edge does', () => {
  const D30 = draws(30, { reps: 300 }), noise = (k, m = 0) => Array.from({ length: 30 }, (_, i) => m + 0.01 * (rnd('n', k, i) + rnd('m', k, i) - 1));
  const p = Array.from({ length: 12 }, (_, s) => realityCheck(Array.from({ length: 20 }, (_, k) => noise(s * 100 + k)), D30).p); assert.ok(mean(p) > 0.2, String(mean(p)));
  assert.ok(realityCheck([...Array.from({ length: 19 }, (_, k) => noise(k)), noise(99, 0.01)], D30).p < 0.05);
  const r = range([1, 1, 1, 1, 1, 1, 1, 1, 1, 1], draws(10, { reps: 50 })); assert.equal(r.lo, 10); assert.equal(r.pUp, 1);
  assert.deepEqual(daily(Array.from({ length: 49 }, (_, i) => [i, i])), [24, 24]); assert.equal(maxDrawdown([[0, 100], [1, 50], [2, 120], [3, 90]]), 0.5);
});

// Made-up results of the whole contest: days of a market everybody shares, noise of each wallet's own, and a planted edge.
function results(edge, { days = 274, farmed = 0 } = {}) {
  const one = (g, over = 0, name = g.id) => {
    let v = g.usd; const daily = [[0, v]], ends = MONTHS.map((m) => Math.round((m.to - MONTHS[0].from) / 86400)), months = [];
    for (let d = 1; d <= days; d++) { v += g.usd * (0.004 * (rnd('market', d) - 0.5) + (g.idle ? 0 : 0.002 * (rnd('own', name, d) - 0.5) + over)); daily.push([d * 24, v]); if (ends.includes(d)) months.push([MONTHS[ends.indexOf(d)].id, v]); }
    if (months.length < 9) months.push([MONTHS[8].id, v]); return { g, start: g.usd, end: v, daily, hourly: daily, months, led: {}, closed: [], blind: [] };
  };
  const grid = makeGrid().map((g) => { const r = one(g, edge(g)); r.blind = [1, 2, 3].map((i) => ({ id: `${g.id} blind ${i}`, values: one({ ...g, id: `${g.id} b${i}` }).months })); return r; });
  return [...grid, ...SCENARIOS.map((g) => one(g, g.id === 'S03' ? farmed : 0)), ...PILOT10.map((g) => one({ ...g, pilot: true })), ...['ethereum', 'base'].map((c) => one({ id: `hold ETH (${c})`, chain: c, usd: 25_000, idle: true, baseline: true }, 0))];
}
test('the judge: a planted switch is found and named, the finalists follow the recipe; without an edge the luck test says so', () => {
  assert.equal((MONTHS.at(-1).to - MONTHS[0].from) / 86400, 274);
  const J = judge(results((g) => (g.group === 'est' && g.width === 2 ? 0.0005 : 0), { farmed: 0.0004 }), { reps: 400 }), w = J.est.find((x) => x.switch === 'width');
  assert.ok(w.kept && w.best === '2' && w.wins === 3); const v = w.values.find((x) => x.value === '2'); assert.ok(v.luck < 0.02 && v.all > 40, JSON.stringify(v)); assert.equal(kept(J.est).width, 2);
  const [e, s, f, x, l] = J.finalists; assert.deepEqual([e.id, s.id, f.id, x.id, l.id], ['E', 'S', 'F', 'X', 'L']); assert.equal(e.width, 2); assert.equal(e.usd, 25_000); assert.equal(s.usd, 5000); assert.notEqual(x.chain, e.chain);
  assert.equal(f.pool, SCENARIOS.find((q) => q.id === 'S03').pool); assert.equal(f.width, 2); assert.equal(f.farm, 'sell'); for (const g of [e, s, x, l]) assert.ok(new Policy(toPolicy(g))); assert.ok(new Policy(scenarioPolicy(f)));
  assert.equal(J.luck.settings, PROTOCOL.tested); assert.ok(J.luck.vsEth.p < 0.05); const best = J.grid.reduce((a, b) => (b.per1k > a.per1k ? b : a)); assert.equal(best.beats, 1);
  const N = judge(results(() => 0), { reps: 400 }); assert.ok(N.luck.vsEth.p > 0.05, String(N.luck.vsEth.p)); assert.ok(Math.min(...N.est.flatMap((y) => y.values.map((z) => z.luck))) > 0.02);
  const sold = { ...J.grid[0], trades: [{ h: MONTHS[3].from / 3600 + 5, inV: 100, cost: 53 }, { h: MONTHS[3].from / 3600 + 9, inV: 100, cost: 2 }], daily: J.grid[0].daily.map(([h, v]) => [h + MONTHS[0].from / 3600, v]) }, [eased] = patient([sold]); assert.ok(Math.abs(eased.end - sold.end - 50) < 1e-9 && eased.months[2][1] === sold.months[2][1] && Math.abs(eased.months[3][1] - sold.months[3][1] - 50) < 1e-9 && eased.daily[1][1] === sold.daily[1][1]);
  assert.deepEqual(compare(J, J).changed, []); assert.ok(compare(J, J).finalists.every((x) => x.same)); const C = compare(J, N); assert.ok(C.finalists.find((x) => x.id === 'F').there === N.finalists.some((x) => x.id === 'F') && C.changed.some((x) => x.group === 'est') && !C.finalists.find((x) => x.id === 'E').same);
  const F = [J.grid[0], J.grid[1]], t = finalTable(F, J.ba, { wash: [{ ...F[0], end: F[0].end - 0.1 * F[0].start }] }); assert.ok(Math.abs(t.rows[0].gain - t.rows[0].stress.wash - 0.1) < 1e-9); assert.equal(t.rows[1].stress.wash, null); assert.ok(Math.abs(t.rows[0].thirds.reduce((a, b) => a + b, 0) / 1000 - t.rows[0].gain) < 1e-9);
});

test('the exam: passes only what beats holding ETH, its blind twins and chance; a finalist without twins gets no verdict', () => {
  const run = (id, chain, over, o = {}) => { let v = 1000; const usd = 1000, daily = [[0, v]]; for (let d = 1; d <= 91; d++) { v += usd * (0.01 * (rnd('m', d) - 0.5) + (o.eth ? 0 : 0.006 * (rnd('x', id, d) - 0.5)) + over); daily.push([d * 24, v]); } return { g: { id, chain, ...o }, start: usd, end: v, daily, hourly: daily, months: [['2026-06', daily[31][1]], ['2026-07', daily[61][1]], ['2026-08', v]], led: {}, later: [] }; };
  const base = ['ethereum', 'base'].map((c) => run(`hold ETH (${c})`, c, 0, { eth: true })), F = [run('A', 'base', 0.004), run('B', 'ethereum', -0.002), run('C', 'base', 0.0001), run('D', 'base', 0.004)];
  const T = F.flatMap((f) => Array.from({ length: 20 }, (_, i) => run(`${f.g.id} blind ${i + 1}`, f.g.chain, f.g.id === 'D' ? 0.008 : 0, { twinOf: f.g.id }))), V = Object.fromEntries(verdict(F, base, T).map((v) => [v.id, v]));
  assert.ok(V.A.passes && V.A.p < 0.05); assert.ok(!V.B.passes && !V.B.beatsEth); assert.ok(!V.C.passes && V.C.p > 0.05); assert.ok(!V.D.passes && V.D.beatsEth && !V.D.beatsTwins); // D: good, but no better than picking blindly
  const both = [...T, ...Array.from({ length: 20 }, (_, i) => run(`A any pool ${i + 1}`, 'base', 0.008, { twinOf: 'A', anyPool: true }))]; assert.ok(!verdict(F, base, both)[0].passes); // two kinds of twins: both medians count
  assert.throws(() => verdict(F, base, T.filter((x) => x.g.twinOf !== 'C')), /no blind twins/);
  const B = draws(91, { reps: 400 }), noise = Array.from({ length: 5 }, (_, k) => Array.from({ length: 91 }, (_, i) => rnd('q', k, i) - 0.5)), c = chances(noise, B), rc = realityCheck(noise, B); assert.equal(c[rc.which], rc.p); assert.ok(c.every((x) => x >= rc.p));
});
test('the exam\'s months: another name, the same rules; locked without the word; Base\'s samples watch 200 seconds before and after its blocks got faster', () => {
  const ask = (env, code) => execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, SIM_EXAM: '', ...env }, cwd: new URL('.', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(), say = "import { RUN, RUN_FIRST, EXAM_FROM, EXAM_TO, assertOpen } from './period.mjs'; console.log(RUN.length, RUN[0].from === EXAM_FROM, RUN.at(-1).to === EXAM_TO, (RUN[0].from - RUN_FIRST) / 86400); assertOpen(RUN.at(-1).to);";
  assert.equal(ask({ SIM_PERIOD: 'dry' }, say), '3 false false 37'); assert.throws(() => ask({ SIM_PERIOD: 'exam' }, say)); assert.equal(ask({ SIM_PERIOD: 'exam', SIM_EXAM: 'open' }, say), '3 true true 37'); assert.throws(() => ask({ SIM_PERIOD: 'other' }, say));
  assert.equal(ask({ SIM_PERIOD: 'dry' }, "import { fingerprint } from './protocol.mjs'; console.log(fingerprint());"), fingerprint());
  const clock = makeClock({}), t = Date.UTC(2026, 8, 1) / 1000, p = sampleParts('base', t, clock); assert.equal(p.length, 1); assert.equal(p[0][1] - p[0][0], 99); assert.equal(p[0][1], clock('base', t));
  const fast = (c, x) => (x >= 1000 ? 5000 + (x - 1000) * 5 : 5000 - Math.floor((1000 - x) / 2)), q = sampleParts('base', 2000, fast); assert.equal(q.length, 10); assert.equal(q[0][0], 10000 - 999); assert.equal(q.at(-1)[1], 10000); assert.ok(q.every(([a, b], i) => b - a === 99 && (!i || a === q[i - 1][1] + 1)));
  const now = 1e9; assert.equal(logsFrom('base', now - 86400 * 5, now), RECENT); assert.equal(logsFrom('base', now - 86400 * 40, now), LOGS.base); assert.equal(logsFrom('ethereum', now, now), LOGS.ethereum);
  assert.equal(sampleParts('ethereum', 86400, () => 777).length, 1); assert.deepEqual(joinLives([[0, 0], [5, 1]], [[3, 1], [9, 0], [12, 1]]), [[0, 0], [5, 1], [9, 0], [12, 1]]); assert.deepEqual(joinLives(null, [[1, 1]]), [[1, 1]]); assert.deepEqual(joinLives([[0, 1]], undefined), [[0, 1]]);
});
test('a sample read in one go: never from an answer that may be cut off, and a node that refuses is left alone', async () => {
  const t = Date.now() / 1000 - 86400, parts = [[1, 100], [101, 200]], log = { a: 1 }, by = (r) => async () => r; assert.deepEqual(await recentLogs('base', t, parts, by([log, log])), [log, log]); assert.equal(await recentLogs('base', t, [[1, 100]], by([log])), null); assert.equal(await recentLogs('ethereum', t, parts, by([log])), null);
  assert.equal(await recentLogs('base', t, parts, by(Array(1000).fill(log))), null); assert.equal(await recentLogs('base', t, parts, by(null)), null); assert.equal(await recentLogs('base', t, parts, by([]))  , null); assert.equal(await recentLogs('base', t, parts, by([log])), null); // the third refusal ended it
});
test('blind twins of a scenario: among its pair, and among all pools of its class', () => {
  const f = { ...SCENARIOS.find((x) => x.id === 'S14'), id: 'F' }, a = policyOf({ ...f, id: 'F blind 3', twinOf: 'F', seed: 3 }), b = policyOf({ ...f, id: 'F any pool 3', twinOf: 'F', seed: 3, anyPool: true }), o = policyOf(f);
  assert.equal(a.rank, 'random'); assert.equal(a.seed, 3); assert.equal(typeof a.pick, 'function'); assert.equal(b.pick, null); assert.ok(b.minTvl > 0); assert.equal(o.rank, 'net'); for (const k of ['k', 'farm', 'trigger', 'n', 'home', 'maxShare']) assert.ok(a[k] === o[k] && b[k] === o[k], k);
});
test('who trades: a bot that buys and sells the same is told from many small traders and from arbitrage', () => {
  const R = [...ROUTERS][0], bot = Array.from({ length: 40 }, (_, i) => ({ from: 'b', to: R, usd: i % 2 ? 100 : -100 })), crowd = Array.from({ length: 40 }, (_, i) => ({ from: 'u' + i, to: R, usd: rnd('c', i) < 0.5 ? 100 : -100 })), arb = Array.from({ length: 20 }, (_, i) => ({ from: 'a' + (i % 10), to: '0xprivate', usd: 100 }));
  const x = classify([...bot, ...crowd]); assert.ok(Math.abs(x.repeated - 0.5) < 1e-9 && Math.abs(x.balanced - 0.5) < 1e-9 && x.private === 0); const y = classify([...crowd, ...arb]); assert.ok(y.balanced === 0 && Math.abs(y.private - 1 / 3) < 1e-9); assert.equal(classify(crowd).repeated, 0);
});
test('a second opinion: the stored value stands when a node agrees with it, is replaced only when the second node says the same twice', async () => {
  assert.deepEqual(settle([1, 'a'], [1, 'a'], null), { value: [1, 'a'], right: true, sure: true }); assert.deepEqual(settle([1], [2], [2]), { value: [2], right: false, sure: true }); assert.deepEqual(settle([1], [2], [1]), { value: [1], right: true, sure: true }); assert.equal(settle([1], [2], [3]).sure, false); assert.equal(settle([1], [2], null).sure, false);
  assert.ok(doubtful('base', Date.UTC(2026, 11, 14) / 1000) && !doubtful('base', Date.UTC(2026, 5, 1) / 1000) && !doubtful('ethereum', Date.UTC(2026, 11, 14) / 1000));
  let n = 0; const v = (x) => ({ ok: true, data: x }), truth = ['1', '2', '3', '4'], ask = async (l, node) => l.map((c) => (node === 'good' ? (c === 3 ? v('g' + n++) : v(truth[c])) : v(c === 1 && n++ % 2 ? 'later' : c === 3 ? 'x' + n++ : truth[c]))); const o = await agreed([0, 1, 2, 3], ask, 'bad', 'good');
  assert.deepEqual(o.slice(0, 3).map((x) => x?.data), ['1', '2', '3']); assert.equal(o[3], null); // nobody says the same twice: not read
  assert.deepEqual((await agreed([0, 1], async (l, node) => (node === 'good' ? l.map((c) => v(truth[c])) : l.map(() => null)), 'bad', 'good')).map((x) => x?.data), ['1', '2']); // the first node silent: the second one twice
});
