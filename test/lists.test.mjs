// The pool lists kept between economy runs (loop/lists.mjs): always sealed, never used as they were (states, balances and prices read
// again; a price nobody gave is null), rebuilt from 44 hours or when the watch list changed, and a failed refresh falls back to a
// rebuild (Ethereum) or to the kept list with its own time (Base). Made-up pools, tokens and keys only.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGG_FLOOR, BRIDGE_MS, KEPT, RETRY_BUILD_MS, blockedBuild, openLists, readKept, refreshList, saveLists, writeKept } from '../loop/lists.mjs';
import { ECONOMY } from '../loop/pace.mjs';
import { CHAINS } from '../lib/chains.mjs';
import { ZERO } from '../lib/pools.mjs';
import { isEnvelope } from '../lib/lock.mjs';

const H = 3600e3, NOW = Date.UTC(2026, 11, 27, 13, 1);
const KEY = crypto.randomBytes(32);
const A = (c) => '0x' + c.repeat(40).slice(0, 40), ID = (c) => '0x' + c.repeat(64).slice(0, 64);
const WETH = CHAINS.ethereum.c.quotes.find((q) => q.address === ZERO).priceAs;
const W = (...xs) => ({ ok: true, data: '0x' + xs.map((x) => BigInt(x).toString(16).padStart(64, '0')).join('') });
const Q96 = 2n ** 96n;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lps-lists-'));
const T1 = A('a1'), T2 = A('b2'), T3 = A('c3');
// a list as scripts/pools.mjs writes it: big numbers as strings, the watch list inside
const list = (chain, t) => ({
  t, chain, block: 100, watch: { read: true, entries: [{ c: 'ethereum', a: T3 }], tokens: [T3], pools: [] },
  v3: [{ v: 3, dex: 'uniswap', id: A('01'), t0: T1, t1: WETH, fee: 3000, slot0: null, liquidity: '5', bal0: '1', bal1: '1', tvl: 999, createdAt: 1700000000, aggReserveUsd: 10, aggVolumeUsd24h: 1 },
    { v: 3, dex: 'pancakeswap', id: A('02'), t0: T2, t1: WETH, fee: 2500, liquidity: '5', bal0: '1', bal1: '1', tvl: 999, aggReserveUsd: null, aggVolumeUsd24h: null }],
  v4: [{ v: 4, dex: 'uniswap', id: ID('0a'), t0: ZERO, t1: T3, fee: 3000, tickSpacing: 60, hooks: ZERO, liquidity: '7', aggReserveUsd: 500_000, aggVolumeUsd24h: 5, slot0: { sqrtPriceX96: '1', tick: 0, protocolFee: 0, lpFee: 3000 } },
    { v: 4, dex: 'uniswap', id: ID('0b'), t0: ZERO, t1: T3, fee: 500, tickSpacing: 10, hooks: ZERO, liquidity: '7', aggReserveUsd: 300_000, aggVolumeUsd24h: 5 }],
  tokens: [...CHAINS[chain].c.quotes.map((q) => ({ address: q.address, decimals: q.decimals, symbol: q.symbol, usd: 1, quote: true })),
    { address: T1, decimals: 18, symbol: 'AAA', usd: 7, quote: false }, { address: T2, decimals: 18, symbol: 'BBB', usd: 7, quote: false }, { address: T3, decimals: 18, symbol: 'CCC', usd: 7, quote: false }],
});
// the chain now: pool 01 holds 1,000 T1 and 2 WETH, pool 02 1 T2 and 1 WETH; dead: calls nobody answers
const chainNow = ({ dead = () => false } = {}) => async (calls) => calls.map((c) => {
  if (dead(c)) return null;
  const sel = c.data.slice(0, 10), pool = c.data.includes(A('01').slice(2)) ? 1 : 2;
  if (c.data.startsWith('0x70a08231')) return W(BigInt(c.target === T1 ? 1000 : c.target === T2 ? 1 : pool === 1 ? 2 : 1) * 10n ** 18n); // balanceOf
  if (sel === '0x3850c7bd') return W(Q96, 0, 0, 1, 1, 0, 1); // slot0()
  if (sel === '0x1a686502') return W(9); // liquidity()
  if (c.data.length > 74 - 2 && c.data.slice(0, 10) === '0xc815641c') return W(Q96, 0, 0, 3000); // getSlot0(bytes32)
  return W(11); // getLiquidity(bytes32)
});
const llama = (price = 2000) => async (url) => ({ coins: Object.fromEntries(url.split('/current/')[1].split(',').map((k) => [k, { price: k.split(':')[1] === WETH || /4200000000000000000000000000000000000006$/.test(k) ? price : 1, timestamp: NOW / 1000 - 60, confidence: 0.99 }])) });
const prices = (m) => async () => ({ usd: new Map(Object.entries(m)), defillama: 1, geckoterminal: 0 });
const pairs = async (g, chain, ids) => ({ got: new Map([[ID('0a'), { reserveUsd: 80_000, volumeUsd24h: 3 }]]), unread: new Set([ID('0b')]), calls: 1, asked: ids });
const deps = (o = {}) => ({ getJson: llama(), mc: chainNow(), tag: '0x64', block: 200, now: NOW, prices: prices({ [T1]: 3, [T2]: 5 }), pairs, ...o });

test('a kept list is brought up to date: states, balances, prices and the aggregator read again; a price nobody gave is null, never the old one', async () => {
  const l = list('ethereum', NOW - 30 * H), r = await refreshList(l, CHAINS.ethereum, deps());
  assert.equal(l.t, NOW); assert.equal(l.block, 200);
  const usd = (a) => l.tokens.find((t) => t.address === a).usd;
  assert.deepEqual([usd(ZERO), usd(WETH), usd(T1), usd(T2), usd(T3)], [2000, 2000, 3, 5, null]);
  assert.equal(l.v3[0].tvl, 1000 * 3 + 2 * 2000, 'valued again at the new balances and prices');
  assert.equal(l.v3[1].tvl, 5 + 2000);
  assert.equal(l.v4[0].aggReserveUsd, 80_000, "the aggregator's reserve now");
  assert.equal(l.v4[1].aggReserveUsd, 300_000, 'nobody answered: the list\'s figure stays');
  assert.equal(l.v3[0].aggReserveUsd, null, 'answered without it: no figure, not the old one');
  assert.equal(l.v3[0].createdAt, 1700000000); assert.deepEqual(l.watch.tokens, [T3], 'the rest as built');
  assert.deepEqual([r.pools, r.unread, r.priced, r.tokens], [4, 0, 2, 3]);
  assert.ok(AGG_FLOOR > 0);
});

test('states mostly unread or a quote token unpriced: refused, so the list is built anew', async () => {
  await assert.rejects(refreshList(list('ethereum', NOW), CHAINS.ethereum, deps({ mc: chainNow({ dead: (c) => c.data.startsWith('0x70a08231') }) })), /^Error: unread: pool states/);
  await assert.rejects(refreshList(list('ethereum', NOW), CHAINS.ethereum, deps({ getJson: async () => { throw new Error('HTTP 500'); } })), /unread: quote prices/);
  // one pool unread the first time only: asked again
  let n = 0;
  const l = list('ethereum', NOW), mc = async (calls, tag) => { n++; const a = await chainNow()(calls, tag); return n === 1 ? a.map((x, i) => (i === 2 ? null : x)) : a; };
  assert.equal((await refreshList(l, CHAINS.ethereum, deps({ mc }))).unread, 0);
  assert.equal(l.v3[0].tvl, 7000);
});

const kept = (o = {}) => ({ v: 1, kind: 'pool-lists', t: NOW - 8 * H, lists: { ethereum: { builtAt: NOW - 16 * H, list: list('ethereum', NOW - 8 * H) }, base: { builtAt: NOW - 16 * H, list: list('base', NOW - 8 * H) }, ...o } });
async function opened(k, { refresh, block = 200, plain = null } = {}) {
  const dir = tmp(), outDir = path.join(tmp(), 'out'), said = [];
  if (plain) fs.writeFileSync(path.join(dir, KEPT), plain); else if (k) writeKept(dir, k, KEY);
  const calls = [];
  const out = await openLists({ dir, outDir, keys: [crypto.randomBytes(32), KEY], now: () => NOW, say: (s) => said.push(s), getJson: null, chainDeps: async () => (block ? { mc: null, tag: '0x1', block } : null), retryMs: 0,
    refresh: async (l, CH, d) => { calls.push(CH.id); if (refresh) await refresh(l, CH, d); l.t = d.now; return { pools: 4, unread: 0, priced: 2, tokens: 3, aggregator: 1 }; } });
  const read = (id) => { const f = path.join(outDir, `pools-${id}.json`); return fs.existsSync(f) ? { ...JSON.parse(fs.readFileSync(f, 'utf8')), mtime: fs.statSync(f).mtimeMs } : null; };
  return { out, said, dir, outDir, calls, eth: read('ethereum'), base: read('base') };
}
const quiet = (said) => said.every((s) => !/0x[0-9a-f]{6}|\$|AAA|BBB|CCC/i.test(s));

test('open: a list under 44 hours old is written for the pass with a fresh time; an older one, a missing one or an unsealed file leaves the build to the pass', async () => {
  const a = await opened(kept());
  assert.deepEqual(a.out, { ethereum: 'refreshed', base: 'refreshed' });
  assert.equal(a.eth.t, NOW); assert.equal(a.eth.listBuiltAt, NOW - 16 * H);
  assert.ok(Date.now() - a.eth.mtime < 60e3, "the live pass's 6-hour test passes: straight to the scan");
  assert.ok(quiet(a.said), a.said.join('\n'));
  const old = await opened(kept({ ethereum: { builtAt: NOW - 45 * H, list: list('ethereum', NOW - 8 * H) } }));
  assert.equal(old.out.ethereum, 'old'); assert.equal(old.eth, null); assert.ok(old.base, "Base's stays there should its rebuild break");
  assert.ok(ECONOMY.listMaxAgeMs > 40 * H && ECONOMY.listMaxAgeMs <= 48 * H, 'every 6th scan rebuilds; the scan drops a Base list over 2 days old');
  assert.equal((await opened(null)).eth, null);
  const plain = await opened(null, { plain: JSON.stringify(kept()) });
  assert.equal(plain.eth, null); assert.match(plain.said[0], /refusing: the kept lists are not sealed/);
  assert.equal((await opened(kept({ ethereum: null }))).eth, null, 'none kept: the watch list changed');
});

test('open: a refresh that fails twice: Ethereum is left to the pass, Base is used as kept with its own time', async () => {
  const fail = await opened(kept(), { refresh: async (l) => { l.tokens = []; l.t = 1; throw new Error('unread: quote prices'); } });
  assert.deepEqual(fail.out, { ethereum: 'failed', base: 'as kept' });
  assert.equal(fail.calls.length, 4, 'each asked twice');
  assert.equal(fail.eth, null);
  assert.equal(fail.base.t, NOW - 8 * H, 'its own time: the scan leaves it out from 2 days'); assert.ok(fail.base.tokens.length > 3, 'nothing of the half refresh stays');
  assert.ok(quiet(fail.said));
  assert.equal((await opened(kept(), { block: null })).out.ethereum, 'failed');
});

test('save: sealed only, the build time carried; a changed watch list keeps none, a run without a list keeps the kept one', async () => {
  const a = await opened(kept()), said = [], say = (s) => said.push(s);
  assert.equal(saveLists({ dir: a.dir, outDir: a.outDir, key: KEY, now: NOW, say }), true);
  const raw = fs.readFileSync(path.join(a.dir, KEPT), 'utf8');
  assert.ok(isEnvelope(JSON.parse(raw)) && raw.startsWith('{"lock":1'));
  for (const s of [T1, T3, 'AAA', 'watch', 'builtAt']) assert.equal(raw.includes(s), false, 'nothing readable');
  let k = readKept(a.dir, [KEY]);
  assert.equal(k.lists.ethereum.builtAt, NOW - 16 * H, 'the age counts from the build, not from the refresh'); assert.equal(k.lists.ethereum.list.t, NOW);
  // a list the pass built itself: its own time is the build
  fs.writeFileSync(path.join(a.outDir, 'pools-ethereum.json'), JSON.stringify(list('ethereum', NOW + 1000)));
  saveLists({ dir: a.dir, outDir: a.outDir, key: KEY, now: NOW, say });
  assert.equal(readKept(a.dir, [KEY]).lists.ethereum.builtAt, NOW + 1000);
  // the scan set its time to 1970 (the watch list changed): none kept, so the next run builds it
  fs.utimesSync(path.join(a.outDir, 'pools-ethereum.json'), new Date(0), new Date(0));
  saveLists({ dir: a.dir, outDir: a.outDir, key: KEY, now: NOW, say });
  k = readKept(a.dir, [KEY]);
  assert.equal(k.lists.ethereum, null); assert.ok(k.lists.base);
  // no list this run (the pass failed before it was built): the kept one stands with its age
  const b = await opened(null); writeKept(b.dir, kept(), KEY);
  assert.equal(saveLists({ dir: b.dir, outDir: b.outDir, key: KEY, now: NOW, say }), true);
  assert.equal(readKept(b.dir, [KEY]).lists.ethereum.builtAt, NOW - 16 * H);
  assert.ok(quiet(said), said.join('\n'));
  assert.throws(() => readKept(a.dir, [crypto.randomBytes(32)]), /does not open/);
  assert.equal(saveLists({ dir: tmp(), outDir: tmp(), key: KEY, now: NOW, say }), false);
});

test('a rebuild that cannot work never costs the scan: the kept list goes on while no coin list can be had, or after a rebuild that left none', async () => {
  const dir = tmp(), f = path.join(dir, 'u.json'), uni = (days) => { fs.writeFileSync(f, JSON.stringify({ v: 1, t: NOW - days * 24 * H, markets: [{}], list: [] })); return f; };
  assert.equal(blockedBuild({ file: uni(44.9), out: true, now: NOW }).why, null, 'still served from the cache');
  assert.match(blockedBuild({ file: uni(45.1), out: true, now: NOW }).why, /coin list/);
  assert.equal(blockedBuild({ file: uni(45.1), out: false, now: NOW }).why, null, 'CoinGecko can be asked');
  assert.match(blockedBuild({ file: path.join(dir, 'none.json'), out: true, now: NOW }).why, /coin list/);
  const run = async ({ age, blocked = null, failedAt }) => {
    const outDir = tmp(), keep = tmp();
    writeKept(keep, { v: 1, kind: 'pool-lists', t: NOW, lists: { ethereum: { builtAt: NOW - age, list: list('ethereum', NOW - age), ...(failedAt ? { failedAt } : {}) }, base: null } }, KEY);
    const r = await openLists({ dir: keep, outDir, keys: [KEY], now: () => NOW, say: () => {}, getJson: null, blocked, chainDeps: async () => ({ mc: null, tag: '0x1', block: 1 }), refresh: async (l) => { l.t = NOW; return { pools: 1, unread: 0, priced: 1, tokens: 1, aggregator: 1 }; }, pause: async () => {} });
    saveLists({ dir: keep, outDir, key: KEY, now: NOW, say: () => {} });
    return { r: r.ethereum, kept: readKept(keep, [KEY]).lists.ethereum };
  };
  assert.equal((await run({ age: 72 * H, blocked: 'x' })).r, 'refreshed');
  assert.equal((await run({ age: BRIDGE_MS + H, blocked: 'x' })).r, 'old', 'never past 10 days');
  const a = await run({ age: 72 * H });
  assert.equal(a.r, 'old'); assert.equal(a.kept.failedAt, NOW, 'the pass left no list: remembered');
  const b = await run({ age: 72 * H, failedAt: NOW - H });
  assert.equal(b.r, 'refreshed'); assert.equal(b.kept.failedAt, NOW - H, 'the time of the failure stays'); assert.equal(b.kept.builtAt, NOW - 72 * H);
  assert.equal((await run({ age: 72 * H, failedAt: NOW - RETRY_BUILD_MS - H })).r, 'old', 'tried again later');
});
