// The aggregator checks (volume-vs-aggregator, fees-vs-aggregator) compare like with like (20 Dec 2026): the aggregator's
// 24 h volume read at the scan right after its own day of swaps (lib/aggregators.mjs dexScreenerPairsNow), and our side
// with each swap at its own moment's market price (lib/checks.mjs aggDay). Before, the pool list's figure (its 24 h ended
// up to the list's 6-hour rebuild, Base's up to 2 days, before the scan's) failed 70 of the 128 pools the check ran on in a
// live pass, the benchmark UNI/WETH 0.3% among them, and blanked 26 gems for this check alone. MOCKUP · MADE-UP NUMBERS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { aggDay, feesVsAggregator } from '../lib/checks.mjs';
import { dexScreenerPairsNow, PAIRS_BATCH } from '../lib/aggregators.mjs';
import { makeBudget, capGetJson } from '../lib/budget.mjs';
import { usdOfPair, summarize } from '../lib/swaps.mjs';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const H = 3600e3, T = 1.8e12;
const E18 = 10n ** 18n;
// a made-up v3 pool, 1% fee, the protocol's 1/6 on both sides; token0 18 decimals, token1 (the quote) 18
const META = { fee: 10000, feeProtocol: 0x66, dex: 'uniswap' };
const swap = (block, side, amt) => ({ v: 3, dex: 'uniswap', pool: '0x' + 'a'.repeat(40), in: side, amountIn: amt, amountOut: 1n, block, logIndex: 0, tx: `0x${block}` });
const timeOf = (b) => T - (1000 - b) * 12e3; // block 1000 is now

test('aggDay: each swap\'s volume and whole fee at its own moment\'s market price; today\'s where the market has none; a swap with no price → null', () => {
  // token0 fell from $2.00 to $1.40 over the day (made-up); today's price $1.40; token1 $1,000 all day
  const path0 = (t) => 2 - (0.6 * (t - (T - 24 * H))) / (24 * H);
  const usdAt = (side, t) => (side === 1 ? 1000 : t >= T - 24 * H ? path0(t) : null);
  const sw = [swap(1000 - 7000, 0, 100n * E18), swap(1000 - 3600, 0, 100n * E18), swap(1000 - 10, 1, E18 / 10n)];
  const r = aggDay(sw, META, { d0: 18, d1: 18, usdAt, timeOf });
  const want = 100 * path0(timeOf(1000 - 7000)) + 100 * path0(timeOf(1000 - 3600)) + 0.1 * 1000;
  assert.ok(Math.abs(r.volUsd - want) < 1e-6, `${r.volUsd} vs ${want}`);
  assert.ok(Math.abs(r.feesUsd - 0.01 * want) < 1e-6, 'the whole fee (LP + protocol): 1% of the volume');
  assert.equal(r.swaps, 3);
  // no swaps read: a real 0 (nothing traded), not a blank
  assert.deepEqual(aggDay([], META, { d0: 18, d1: 18, usdAt, timeOf }), { volUsd: 0, feesUsd: 0, swaps: 0 });
  // a swap whose input has no price at all → null, never 0
  const none = aggDay(sw, META, { d0: 18, d1: 18, usdAt: (side) => (side === 1 ? 1000 : null), timeOf });
  assert.equal(none.volUsd, null); assert.equal(none.feesUsd, null);
  // protocol settings unread: the volume stands, the fees are null (never assumed)
  const noProto = aggDay(sw, { fee: 10000, feeProtocol: null }, { d0: 18, d1: 18, usdAt, timeOf });
  assert.ok(noProto.volUsd > 0); assert.equal(noProto.feesUsd, null);
  assert.equal(aggDay(null, META, { d0: 18, d1: 18, usdAt, timeOf }), null);
  assert.equal(aggDay(sw, META, { d0: null, d1: 18, usdAt, timeOf }), null);
});

test('the check on a day the token fell 30%: at each swap\'s own price it agrees with the aggregator; at the pass\'s prices (planted: the old way) it fails', () => {
  // 24 sells of 100 token0, one an hour, the token falling from $2.00 to $1.40; the aggregator values each at its own price
  const px = (h) => 2 - (0.6 * h) / 23;
  const sw = Array.from({ length: 24 }, (_, h) => swap(1000 - (23 - h) * 300, 0, 100n * E18));
  const usdAt = (side, t) => (side === 1 ? 1000 : px(23 - Math.round((T - t) / H)));
  const aggVol = sw.reduce((s, x, h) => s + 100 * px(h), 0);
  const ours = aggDay(sw, META, { d0: 18, d1: 18, usdAt, timeOf });
  const ok = feesVsAggregator({ feesUsd: ours.feesUsd, aggVolumeUsd: aggVol, feeTier: 0.01 });
  assert.equal(ok.ok, true, `ratio ${ok.ratio}`);
  assert.ok(Math.abs(ok.ratio - 1) < 0.01);
  // the old way: the day's fees at the pass's (today's) prices, $1.40 for every swap
  const r = summarize(sw, new Map([[sw[0].pool, META]])).get(sw[0].pool);
  const old = usdOfPair(r.lp, 18, 18, 1.4, 1000) + usdOfPair(r.protocol, 18, 18, 1.4, 1000);
  assert.equal(feesVsAggregator({ feesUsd: old, aggVolumeUsd: aggVol, feeTier: 0.01 }).ok, false, 'the pass\'s prices read the day 18% low');
  // and the check still catches what it is for: a protocol cut left out, a wrong tier, a 2× gap
  assert.equal(feesVsAggregator({ feesUsd: ours.feesUsd * (5 / 6), aggVolumeUsd: aggVol, feeTier: 0.01 }).ok, false, 'LP share only');
  assert.equal(feesVsAggregator({ feesUsd: ours.feesUsd, aggVolumeUsd: aggVol, feeTier: 0.003 }).ok, false, 'a wrong tier');
  assert.equal(feesVsAggregator({ feesUsd: ours.feesUsd, aggVolumeUsd: 2 * aggVol, feeTier: 0.01 }).ok, false, 'the aggregator saw twice our day');
});

const ids = (n, w = 40) => Array.from({ length: n }, (_, i) => '0x' + (i + 1).toString(16).padStart(w, '0'));
const answer = (chainId, part, vol = () => 1000) => ({ schemaVersion: '1.0.0', pairs: part.filter((_, i) => i % 7 !== 6).map((id) => ({ chainId, dexId: 'uniswap', labels: ['v3'], pairAddress: id, baseToken: { address: '0x' + '1'.repeat(40) }, quoteToken: { address: '0x' + '2'.repeat(40), symbol: 'WETH' }, liquidity: { usd: 5e5 }, volume: { h24: vol(id) } })) });

test('dexScreenerPairsNow: 30 pools a call, v3 addresses and v4 ids; a pool it does not list has no figure; a call refused twice leaves its pools unread', async () => {
  const want = [...ids(40), ...ids(25, 64), 'not an id', '0x' + 'A'.repeat(40)];
  const urls = [];
  let refuse = null;
  const getJson = async (url) => {
    urls.push(url);
    const [chainId, list] = url.split('/latest/dex/pairs/')[1].split('/'), part = list.split(',');
    if (refuse && part.includes(refuse)) throw new Error('HTTP 503');
    return answer(chainId, part, (id) => 1000 + parseInt(id.slice(-4), 16));
  };
  const r = await dexScreenerPairsNow(getJson, 'ethereum', want, { spacingMs: 0, waitMs: 0 });
  assert.equal(PAIRS_BATCH, 30);
  assert.equal(urls.length, 3, '66 valid ids (one upper-case address read as its lower case), 3 calls');
  assert.ok(urls.every((u) => u.startsWith('https://api.dexscreener.com/latest/dex/pairs/ethereum/') && u.split('/').pop().split(',').length <= 30));
  assert.equal(r.calls, 3); assert.equal(r.unread.size, 0);
  assert.ok(Number.isFinite(r.t));
  const listed = urls.flatMap((u) => u.split('/').pop().split(',').filter((_, i) => i % 7 !== 6));
  assert.equal(r.got.size, listed.length, 'every listed pool answered');
  assert.ok(!r.got.has('0x' + (7).toString(16).padStart(40, '0')), 'a pool DexScreener does not list: no figure (not unread, never 0)');
  assert.equal(r.got.get(ids(25, 64)[0]).volumeUsd24h, 1001, 'a v4 pool id answers like an address');
  // one batch refused twice: its 30 pools unread, the others answered
  urls.length = 0; refuse = ids(40)[35];
  const r2 = await dexScreenerPairsNow(getJson, 'ethereum', want, { spacingMs: 0, waitMs: 0 });
  assert.equal(r2.unread.size, 30); assert.ok(r2.unread.has(refuse));
  assert.equal(r2.calls, 4, 'the refused call asked again once');
  assert.ok([...r2.unread].every((x) => !r2.got.has(x)));
  // a chain other than Ethereum: its own id in the path, and the answer's other chains left out
  urls.length = 0; refuse = null;
  const r3 = await dexScreenerPairsNow(async (url) => { urls.push(url); return answer('ethereum', url.split('/').pop().split(',')); }, 'base', ids(3), { spacingMs: 0 });
  assert.ok(urls[0].includes('/pairs/base/')); assert.equal(r3.got.size, 0, 'pairs of another chain are not this chain\'s figures');
  // nothing to read: no call
  assert.equal((await dexScreenerPairsNow(getJson, 'ethereum', [], {})).calls, 0);
});

test('dexScreenerPairsNow within a spent cap: the rest unread at once, no waiting (planted fault: a cap the read ignores)', async () => {
  let n = 0;
  const raw = async (url) => { n++; return answer('ethereum', url.split('/').pop().split(',')); };
  const t0 = Date.now();
  const r = await dexScreenerPairsNow(capGetJson(raw, makeBudget({ calls: 1 })), 'ethereum', ids(90), { spacingMs: 0, waitMs: 5000 });
  assert.equal(n, 1, 'one call within the cap');
  assert.equal(r.unread.size, 60); assert.equal(r.calls, 1);
  assert.ok(Date.now() - t0 < 4000, 'no wait for an answer that cannot come');
  const free = await dexScreenerPairsNow(raw, 'ethereum', ids(90), { spacingMs: 0 });
  assert.equal(free.unread.size, 0, 'without the cap the same read is whole (the cap is what stopped it)');
});

// the whole scan in the multi-chain fake world (test/fakes/fake-chains.mjs FAULT=agg-mix), with a throwaway lock
const DUMMY = 'aggregator checks test dummy passphrase, not a secret';
const A = (c) => '0x' + c.repeat(40), UNI_POOL = '0x1d42064fc4beb5f8aaf85f4617ae8b3b5b8bd801';
test('the scan: the aggregator\'s 24 h read at the scan, not the pool list\'s: a stale list passes, a real 2× gap fails, an unreachable aggregator is not run (fake world; the code before fails all three)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-aggcheck-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', timeout: 240e3, env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, FAULT: 'agg-mix' } });
  assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout + r.stderr);
  const live = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } }).get('live.json');
  const ck = (id, c) => live.pools.find((p) => p.id === id)?.checks.find((x) => x.id === c)?.ok;
  // pool a: the list's figure is 1.6× its day, DexScreener's at the scan is the day: both checks pass
  assert.equal(ck(A('a'), 'volume-vs-aggregator'), true, 'a stale list figure is not the check\'s');
  assert.equal(ck(A('a'), 'fees-vs-aggregator'), true);
  assert.ok(!live.pools.find((p) => p.id === A('a')).w['24h'].gem.why.df.includes('fees-vs-aggregator'));
  // the UNI pool: DexScreener saw twice the day the swaps show: both fail, as a real disagreement must
  assert.equal(ck(UNI_POOL, 'volume-vs-aggregator'), false);
  assert.equal(ck(UNI_POOL, 'fees-vs-aggregator'), false);
  // Base: DexScreener refused, so no figure for the same 24 h: not run (never a pass, and never the list's older figure)
  for (const id of [A('e'), A('f')]) for (const c of ['volume-vs-aggregator', 'fees-vs-aggregator']) assert.equal(ck(id, c), null, `${id.slice(0, 4)} ${c}`);
  // the public log: counts only, one DexScreener call a chain (each Base call asked twice)
  const pub = r.stdout.split('\n');
  const line = pub.find((l) => l.startsWith('aggregator checks: '));
  assert.ok(line && /volume-vs-aggregator \d+ pass \/ \d+ fail \/ \d+ not run; fees-vs-aggregator \d+ pass \/ \d+ fail \/ \d+ not run; DexScreener's 24 h read at the scan: ethereum \d+ of \d+ pools answered, 0 unread .*; base 0 of \d+ pools answered, \d+ unread/.test(line), line);
  assert.ok(!/0x[0-9a-f]{6,}|\$\d/i.test(line), 'no address or amount in the public line');
  assert.equal(Number(/DexScreener requests: (\d+)/.exec(r.stderr)?.[1]), 3);
});
