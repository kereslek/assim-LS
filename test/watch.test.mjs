// The owner's watch list, "always include" (lib/watch.mjs, docs/DATA.md "Watch list"): requests sealed with the seal tool and
// applied once by the keys step (guests.json, private key); addresses classified on a fake chain (a token, a v3-style pool and
// its venue, a v4 pool id); a watched token outside the ranks joins the universe and its pools are found and kept below the
// floor; a removal drops them; the flag never reaches a guest's file; unread answers stay null, never 0; and no public line
// holds a planted address or ticker. Throwaway lock (dummy passphrase, 1,000 rounds), made-up addresses and tickers only.
import { GIT_ISOLATE } from './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock, readLock, unlock, open } from '../lib/lock.mjs';
import { inboxKeys, inboxOpen, inboxSeal } from '../lib/inbox.mjs';
import { openStore, writeSealed } from '../lib/store.mjs';
import { KEYS_FILE, reopen, readKeysFile, splitPrivate, mergePrivate, privateIn } from '../lib/keyring.mjs';
import { guestStep, parseRequest, guestLine } from '../lib/guests.mjs';
import { sealInput } from '../scripts/seal-input.mjs';
import { selector } from '../lib/keccak.mjs';
import { ETHEREUM as C, PANCAKE_V3, V3_FEES, ZERO, v4PoolId } from '../lib/pools.mjs';
import { lookupV3, lookupV4 } from '../lib/discover.mjs';
import { buildUniverse } from '../lib/universe.mjs';
import {
  WATCH_MAX, WATCH_POOLS_MAX, parseWatch, applyWatch, readWatchList, resolveWatch, groupFound, baseProbes, universeToken, fileWatch, watchSets,
  isWatched, choosePools, provenEmpty, watchLine, readSymbol, entryKey,
} from '../lib/watch.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DUMMY = 'watch list test dummy passphrase, not a secret';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lps-watch-'));
const NOW = Date.parse('2026-11-30T10:00:00Z'), H = 3600e3;
const LOCK = (() => { const dir = tmp(); initLock({ dir, passphrase: DUMMY, iterations: 1000 }); return unlock(readLock(dir), DUMMY); })();
const K = () => ({ ...LOCK });
const PUB = inboxKeys(LOCK.token).publicB64, PRIV = inboxKeys(LOCK.token).privateKey;

// made-up world: a token no rank lists, its pools, and contracts that are not what they seem
const A = (b) => '0x' + b.repeat(20);
const TOK = A('7e'), TOK_SYM = 'MADEUPWX';           // the watched token (planted: must never reach a public line)
const OTHER = A('2b'), OTHER_SYM = 'MADEUPYZ';       // a second made-up token (bytes32 symbol)
const POOL = A('5a'), PCS = A('6b'), FOREIGN = A('3c'), VAULT = A('4d'), EOA = A('11');
const WETH = C.quotes[0].address, USDC = C.quotes[2].address;
const QUOTES = new Set(C.quotes.map((q) => q.address));
const V4KEY = { currency0: ZERO, currency1: TOK, fee: 3000, tickSpacing: 60, hooks: ZERO }, V4ID = v4PoolId(V4KEY);
const V4HOOKED = { currency0: TOK, currency1: OTHER, fee: 0x800000, tickSpacing: 1, hooks: A('ee') }, V4HID = v4PoolId(V4HOOKED);
const V4NONE = '0x' + 'ab'.repeat(32);
const W = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0');
const strAbi = (s) => W(32) + W(Buffer.byteLength(s)) + Buffer.from(s).toString('hex').padEnd(64, '0');
const b32 = (s) => Buffer.from(s).toString('hex').padEnd(64, '0');
const S = Object.fromEntries(['token0()', 'token1()', 'fee()', 'decimals()', 'symbol()', 'getPool(address,address,uint24)', 'getSlot0(bytes32)', 'poolKeys(bytes25)'].map((s) => [s, selector(s)]));
const arg = (data, i) => data.slice(10 + 64 * i, 74 + 64 * i);
const addrArg = (data, i) => '0x' + arg(data, i).slice(24);
// v3-style pools: [address, t0, t1, fee, factory]
const V3 = [[POOL, TOK, WETH, 10000, C.v3Factory], [PCS, TOK, USDC, 2500, PANCAKE_V3.factory], [FOREIGN, TOK, WETH, 3000, A('99')]];
// one answer: hex (no 0x) | null (a revert) | undefined (no code: empty answer)
function answer(t, data) {
  const sel = data.slice(0, 10);
  if (sel === S['getPool(address,address,uint24)']) {
    const p = V3.find(([, t0, t1, fee, f]) => f === t && t0 === addrArg(data, 0) && t1 === addrArg(data, 1) && fee === Number(BigInt('0x' + arg(data, 2))));
    return t === C.v3Factory || t === PANCAKE_V3.factory ? W(p ? p[0] : 0) : undefined;
  }
  if (t === C.v4StateView && sel === S['getSlot0(bytes32)']) { const id = '0x' + arg(data, 0); return [V4ID, V4HID].includes(id) ? W(2n ** 96n) + W(0) + W(0) + W(3000) : W(0).repeat(4); }
  if (t === C.v4PositionManager && sel === S['poolKeys(bytes25)']) return data.slice(10, 60) === V4ID.slice(2, 52) ? W(V4KEY.currency0) + W(V4KEY.currency1) + W(3000) + W(60) + W(ZERO) : W(0).repeat(5);
  const pool = V3.find(([a]) => a === t);
  if (pool) return sel === S['token0()'] ? W(pool[1]) : sel === S['token1()'] ? W(pool[2]) : sel === S['fee()'] ? W(pool[3]) : null;
  if (t === VAULT) return sel === S['token0()'] ? W(TOK) : sel === S['token1()'] ? W(WETH) : sel === S['fee()'] ? W(500) : sel === S['decimals()'] ? W(18) : sel === S['symbol()'] ? strAbi('MADEUP-VAULT') : null;
  if (t === TOK) return sel === S['decimals()'] ? W(18) : sel === S['symbol()'] ? strAbi(TOK_SYM) : null;
  if (t === OTHER) return sel === S['decimals()'] ? W(9) : sel === S['symbol()'] ? b32(OTHER_SYM) : null;
  if (QUOTES.has(t)) return sel === S['decimals()'] ? W(C.quotes.find((q) => q.address === t).decimals) : null;
  return undefined; // an address with no code (an EOA): every call "succeeds" with no data
}
// a fake multicall; unread(call) → that call comes back null (nobody answered); counts its posts
function fakeMc({ unread = () => false } = {}) {
  const mc = async (calls) => { mc.posts++; return calls.map((c) => { if (unread(c)) return null; const r = answer(c.target.toLowerCase(), c.data); return r === undefined ? { ok: true, data: '0x' } : r === null ? { ok: false, data: '0x' } : { ok: true, data: '0x' + r }; }); };
  mc.posts = 0;
  return mc;
}
const CHAIN = { quoteSet: QUOTES, factories: { uniswap: C.v3Factory, pancakeswap: PANCAKE_V3.factory }, stateView: C.v4StateView, positionManager: C.v4PositionManager };
const probe = (addr, want = 'any', extra = {}) => ({ key: `ethereum:${addr}`, addr, want, ...extra });

// ---- requests: sealed, applied once, removed ---------------------------------------------------------------------------
function sealed(obj) {
  const pubDir = tmp(), out = path.join(tmp(), 'made-up-request.json');
  fs.writeFileSync(path.join(pubDir, 'inbox.json'), JSON.stringify({ v: 1, x25519: PUB }));
  sealInput({ text: JSON.stringify(obj), out, pubDir, say: () => {} });
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}
function keysWorld() {
  const dir = tmp(), t = NOW - 2 * H;
  writeSealed('live.json', { v: 1, t, pools: [{ id: 'made-up-pool', pair: 'MADE/UP', checks: [] }] }, LOCK.aes, { outDir: dir });
  for (const n of ['history.json', 'backtest.json', 'snapshots.json']) writeSealed(n, { v: 1, t, pools: {}, health: [], fix: 2 }, LOCK.aes, { outDir: dir });
  writeSealed('log.json', { v: 1, t, lines: [], errors: 0, categories: {} }, LOCK.aes, { outDir: dir });
  guestStep({ keys: K(), outDir: dir, now: t, allowMigrate: true });
  return dir;
}
const guestsOf = (dir) => JSON.parse(open(JSON.parse(fs.readFileSync(path.join(dir, 'guests.json'), 'utf8')), reopen(K(), readKeysFile(dir)).aes));

test('watch-add and watch-remove: sealed with the seal tool, read as requests, applied once each; keys.json never changes; the line counts only', () => {
  // parsing: the action form (no id, no at), the chain defaulting to Ethereum, mixed case folded; bad shapes are not requests
  const add = parseRequest(sealed({ action: 'watch-add', address: TOK.toUpperCase().replace('0X', '0x') }), PRIV, NOW);
  assert.ok(add && add.lps === 'watch-add' && add.a === TOK && add.c === 'ethereum' && /^[0-9a-f]{32}$/.test(add.id) && add.at === NOW, JSON.stringify(add));
  assert.equal(parseRequest(sealed({ action: 'watch-add', address: V4ID, chain: 'Base' }), PRIV, NOW).c, 'base');
  assert.equal(parseRequest(sealed({ action: 'watch-remove', address: TOK }), PRIV, NOW).c, null, 'a removal without a chain: every entry of that address');
  for (const bad of [{ address: TOK.slice(0, 41) }, { address: 'made-up' }, { address: TOK, chain: 'solana' }, { address: 7 }, {}]) {
    assert.equal(parseRequest(inboxSeal(JSON.stringify({ action: 'watch-add', ...bad }), PUB), PRIV, NOW), null, JSON.stringify(bad));
  }
  assert.throws(() => sealed({ action: 'watch-add', address: 'made-up-not-an-address' }), /refusing: not a valid watch request/, 'the seal tool refuses a bad shape');
  // the keys step applies them in order, once
  const dir = keysWorld(), keysBefore = fs.readFileSync(path.join(dir, KEYS_FILE), 'utf8');
  const e1 = sealed({ action: 'watch-add', address: TOK }), e2 = sealed({ action: 'watch-add', address: POOL, chain: 'ethereum' });
  const r1 = guestStep({ keys: K(), outDir: dir, now: NOW, requests: [e1, e2] });
  assert.deepEqual([r1.watchAdded, r1.watch, r1.bad, r1.handled.length, r1.wrote], [2, 2, 0, 2, true]);
  assert.deepEqual(guestsOf(dir).watch.map((e) => [e.a, e.c]).sort(), [[POOL, 'ethereum'], [TOK, 'ethereum']].sort(), 'both on the list (same time: their order follows the seals)');
  assert.equal(fs.readFileSync(path.join(dir, KEYS_FILE), 'utf8'), keysBefore, 'the watch list never touches keys.json');
  // the same files again: nothing; the same address again (a new request): already on it
  const r2 = guestStep({ keys: K(), outDir: dir, now: NOW + H, requests: [e1, e2, sealed({ action: 'watch-add', address: TOK })] });
  assert.deepEqual([r2.again, r2.watchAdded, r2.watchSame, r2.watch], [2, 0, 1, 2]);
  // the store reads it back, as the pool list and the scan do
  const st = openStore({ keys: K(), outDir: dir });
  assert.deepEqual(readWatchList({ store: st }).entries.map(entryKey).sort(), [`ethereum:${TOK}`, `ethereum:${POOL}`].sort());
  // removed: an address not on the list is refused; the line names nothing
  const r3 = guestStep({ keys: K(), outDir: dir, now: NOW + 2 * H, requests: [sealed({ action: 'watch-remove', address: TOK }), sealed({ action: 'watch-remove', address: EOA })] });
  assert.deepEqual([r3.watchRemoved, r3.watchRefused, r3.watch], [1, 1, 1]);
  assert.deepEqual(guestsOf(dir).watch.map((e) => e.a), [POOL]);
  const line = guestLine(r3, { read: true, files: 2 });
  assert.match(line, /; watch: 1 entry \(1 removed, 1 refused\)$/);
  for (const s of [TOK, TOK.slice(2), POOL, POOL.slice(2), EOA.slice(2), TOK_SYM]) assert.ok(!line.toLowerCase().includes(s.toLowerCase()), 'the public line holds no address');
  // a guest line with no watch list is as it was (no watch part at all)
  assert.ok(!guestLine({ ...r3, watch: 0, watchRemoved: 0, watchRefused: 0 }).includes('watch'));
  // at most WATCH_MAX entries: past it, refused
  let list = [];
  for (let i = 0; i < WATCH_MAX + 1; i++) list = applyWatch(list, { lps: 'watch-add', a: '0x' + i.toString(16).padStart(40, '0'), c: 'ethereum', at: NOW }).list;
  assert.equal(list.length, WATCH_MAX);
  assert.equal(applyWatch(list, { lps: 'watch-add', a: TOK, c: 'ethereum', at: NOW }).did, 'refused');
});

test('the seal tool\'s inbox mode: a random file name, the shape checked by name, the address never printed', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'lock'));
  fs.writeFileSync(path.join(root, 'lock', 'inbox.json'), JSON.stringify({ v: 1, x25519: PUB }));
  fs.writeFileSync(path.join(root, 'req.json'), JSON.stringify({ action: 'watch-add', address: TOK }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'seal-input.mjs'), '--inbox', '--in', 'req.json'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const name = /^written: (inbox\/[0-9a-f]{16}\.json)$/m.exec(r.stdout)?.[1];
  assert.ok(name, r.stdout);
  assert.match(r.stdout, /^watch request shape: valid$/m);
  for (const s of [TOK, TOK.slice(2), 'watch-add', 'address']) assert.ok(!(r.stdout + r.stderr).toLowerCase().includes(s), 'nothing of the request is printed');
  assert.deepEqual(JSON.parse(inboxOpen(JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')), PRIV)), { action: 'watch-add', address: TOK });
  fs.writeFileSync(path.join(root, 'bad.json'), JSON.stringify({ action: 'watch-add', address: TOK, chain: 'made-up-chain' }));
  const b = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'seal-input.mjs'), '--inbox', '--in', 'bad.json'], { cwd: root, encoding: 'utf8' });
  assert.equal(b.status, 1);
  assert.match(b.stdout, /refusing: not a valid watch request/);
  assert.ok(!b.stdout.includes(TOK.slice(2)) && !b.stdout.includes('made-up-chain'));
  assert.equal(fs.readdirSync(path.join(root, 'inbox')).length, 1, 'nothing written for the refused one');
});

// ---- what each address is ------------------------------------------------------------------------------------------------
test('an address is classified on-chain: a token, a pool (and its venue) resolves to its token, a v4 id, and what is neither', async () => {
  const mc = fakeMc();
  const res = await resolveWatch(mc, 'latest', { ...CHAIN, probes: [probe(TOK), probe(POOL), probe(PCS), probe(FOREIGN), probe(VAULT), probe(EOA), probe(V4ID), probe(V4NONE), probe(OTHER), probe('made-up')] });
  const by = Object.fromEntries(res.map((r) => [r.addr, r]));
  assert.ok(mc.posts <= 3, `at most three multicalls (${mc.posts})`);
  assert.deepEqual([by[TOK].kind, by[TOK].tokens], ['token', [{ address: TOK, decimals: 18, symbol: TOK_SYM }]]);
  // a Uniswap v3 pool: the pool itself, and its non-quote token as a watched token
  assert.deepEqual([by[POOL].kind, by[POOL].venue, by[POOL].pool, by[POOL].tokens.map((t) => t.address)], ['pool', 'uniswap', { v: 3, dex: 'uniswap', id: POOL, t0: TOK, t1: WETH, fee: 10000 }, [TOK]]);
  assert.deepEqual([by[PCS].venue, by[PCS].pool.fee, by[PCS].tokens.map((t) => t.address)], ['pancakeswap', 2500, [TOK]]);
  // a pool no factory the scanner reads gives back: not scanned itself, its token still watched
  assert.deepEqual([by[FOREIGN].kind, by[FOREIGN].venue, by[FOREIGN].pool, by[FOREIGN].tokens.map((t) => t.address)], ['pool', null, null, [TOK]]);
  // a token with pool-like getters (a vault's share token) stays a token
  assert.deepEqual([by[VAULT].kind, by[VAULT].tokens[0].address], ['token', VAULT]);
  assert.equal(by[EOA].kind, 'none', 'no code: neither');
  assert.equal(by['made-up'].kind, 'none');
  // a v4 pool id: its key from the PositionManager, its non-quote currency watched; an uninitialised id is no pool
  assert.deepEqual([by[V4ID].kind, by[V4ID].pool.t1, by[V4ID].pool.tickSpacing, by[V4ID].tokens.map((t) => t.address)], ['pool', TOK, 60, [TOK]]);
  assert.equal(by[V4NONE].kind, 'none');
  // a bytes32 symbol (older tokens) reads too
  assert.deepEqual(by[OTHER].tokens, [{ address: OTHER, decimals: 9, symbol: OTHER_SYM }]);
  assert.equal(readSymbol({ ok: true, data: '0x' + b32('AB\u0001C') }), 'ABC', 'control characters dropped');
  // an initialised v4 id the PositionManager doesn't know: its key from the Initialize events (when given), else unread
  const hooked = await resolveWatch(fakeMc(), 'latest', { ...CHAIN, probes: [probe(V4HID)] });
  assert.equal(hooked[0].kind, null, 'no Initialize reader: unread, never "none"');
  const viaEvent = await resolveWatch(fakeMc(), 'latest', { ...CHAIN, probes: [probe(V4HID)], initKeys: async (ids) => new Map(ids.map((id) => [id, { ...V4HOOKED, block: 1, time: 1 }])) });
  assert.deepEqual([viaEvent[0].kind, viaEvent[0].pool.hooks, viaEvent[0].tokens.map((t) => t.address).sort()], ['pool', A('ee'), [OTHER, TOK].sort()]);
  // grouped per entry; the Base probes: a token watched on Ethereum is looked for there (CoinGecko's Base address, the same
  // address with the same symbol), an entry that is nothing on Ethereum is classified on Base, an unread one waits
  // (OTHER planted as unread on Ethereum)
  const found = groupFound(res).map((f) => (f.key === `ethereum:${OTHER}` ? { ...f, kind: null, tokens: [] } : f));
  const entries = [{ a: TOK, c: 'ethereum' }, { a: EOA, c: 'ethereum' }, { a: V4NONE, c: 'base' }, { a: OTHER, c: 'ethereum' }];
  const bp = baseProbes(entries, found, { baseOf: (a) => (a === TOK ? A('b1') : null) });
  assert.deepEqual(bp.map((p) => [p.key, p.addr, p.want, p.symbol ?? null]), [
    [`ethereum:${TOK}`, A('b1'), 'token', null], [`ethereum:${TOK}`, TOK, 'token', TOK_SYM], [`ethereum:${EOA}`, EOA, 'any', null], [`base:${V4NONE}`, V4NONE, 'any', null]]);
  const sameAddr = await resolveWatch(fakeMc(), 'latest', { ...CHAIN, probes: [{ key: 'k', addr: TOK, want: 'token', symbol: 'MADEUP-OTHER' }, { key: 'k', addr: TOK, want: 'token', symbol: TOK_SYM.toLowerCase() }] });
  assert.deepEqual(sameAddr.map((r) => r.kind), ['none', 'token'], 'the same address on Base counts only with the same symbol');
});

test('unread calls give null, never 0: an entry nobody answered stays unread, its pools keep a null value, never a dropped one', async () => {
  const all = await resolveWatch(fakeMc({ unread: () => true }), 'latest', { ...CHAIN, probes: [probe(TOK), probe(POOL), probe(EOA), probe(V4ID)] });
  assert.deepEqual(all.map((r) => [r.kind, r.tokens.length, r.pool]), [[null, 0, null], [null, 0, null], [null, 0, null], [null, 0, null]], 'unread: never "none", never a token or pool');
  // the second round unread (the factories' getPool): the pool waits for the next list
  const half = await resolveWatch(fakeMc({ unread: (c) => c.data.startsWith(S['getPool(address,address,uint24)']) }), 'latest', { ...CHAIN, probes: [probe(POOL), probe(TOK)] });
  assert.deepEqual(half.map((r) => r.kind), [null, 'token']);
  assert.equal(groupFound(half)[0].kind, null);
  // a symbol nobody answered: unread (the token isn't half-read with a symbol of 0 or "")
  const sym = await resolveWatch(fakeMc({ unread: (c) => c.data.startsWith(S['symbol()']) }), 'latest', { ...CHAIN, probes: [probe(TOK)] });
  assert.equal(sym[0].kind, null);
  assert.equal(readSymbol(null), undefined); assert.equal(readSymbol({ ok: false, data: '0x' }), null);
  // the scan: an unread entry counts as unread, and a watched pool whose value is unread is kept with that value null
  const fw = { read: true, entries: [{ a: TOK, c: 'ethereum' }], found: [{ a: TOK, c: 'ethereum', kind: null, tokens: [], pools: [] }], extra: [] };
  assert.equal(watchSets(fw, [{ a: TOK, c: 'ethereum' }]).unread, 1);
  const ws = watchSets({ ...fw, found: [{ a: TOK, c: 'ethereum', kind: 'token', tokens: [TOK], pools: [] }] }, null);
  const { pick } = choosePools([{ v: 3, id: POOL, t0: TOK, t1: WETH, tvl: null, liquidity: null, bal0: null, bal1: null }], { base: (p) => p.tvl >= 300000, watched: (p) => isWatched(p, ws) });
  assert.equal(pick.length, 1, 'a watched pool whose state was not read stays (missing is never zero)');
  assert.equal(pick[0].tvl, null, 'its value stays null, never 0');
  assert.equal(provenEmpty({ v: 3, liquidity: null, bal0: '0', bal1: '0' }), false, 'an unread liquidity is not "empty"');
  assert.equal(provenEmpty({ v: 3, liquidity: '0', bal0: '0', bal1: '0' }), true);
  assert.equal(watchLine({ entries: null }), 'watch: list unread');
});

// ---- discovery and the scan's choice ------------------------------------------------------------------------------------
test('a watched token below rank 2000 joins the universe, its candidate pools are found, and the scan keeps them below the floor', async () => {
  // CoinGecko ranks 100-2000: the watched coin is ranked 2,450, so the universe leaves it out
  const markets = [{ id: 'made-up-ranked', symbol: 'mur', market_cap_rank: 400, current_price: 1 }, { id: 'made-up-watched', symbol: 'madeupwx', market_cap_rank: 2450, current_price: 3 }];
  const list = [{ id: 'made-up-ranked', platforms: { ethereum: A('2c') } }, { id: 'made-up-watched', platforms: { ethereum: TOK } }];
  const uni = buildUniverse(markets, list, { exclude: [...QUOTES] });
  assert.deepEqual(uni.tokens.map((t) => t.address), [A('2c')], 'outside ranks 100-2000: not in the universe by rank');
  const [r] = await resolveWatch(fakeMc(), 'latest', { ...CHAIN, probes: [probe(TOK)] });
  const t = universeToken(r.tokens[0], { markets, list });
  assert.deepEqual([t.address, t.id, t.rank, t.decimals, t.w], [TOK, 'made-up-watched', 2450, 18, 1], 'joins with its own rank (the age-rank check still applies)');
  assert.deepEqual(universeToken({ address: OTHER, decimals: 9, symbol: OTHER_SYM }, { markets, list }).rank, null, 'a coin CoinGecko does not list: rank null');
  // its candidate pools: each quote × fee tier through the factories, as discovery does for any universe token
  const tokens = [...uni.tokens.map((x) => x.address), t.address], q3 = C.quotes.filter((q) => q.v3).map((q) => q.address);
  const u3 = await lookupV3(fakeMc(), 'latest', { factory: C.v3Factory, fees: V3_FEES, tokens, quotes: q3, dex: 'uniswap' });
  const p3 = await lookupV3(fakeMc(), 'latest', { factory: PANCAKE_V3.factory, fees: PANCAKE_V3.fees, tokens, quotes: q3, dex: 'pancakeswap' });
  const u4 = await lookupV4(fakeMc(), 'latest', { stateView: C.v4StateView, tokens, quotes: C.quotes.filter((q) => q.v4).map((q) => q.address) });
  assert.deepEqual([u3.pools.map((p) => p.id), p3.pools.map((p) => p.id), u4.pools.map((p) => p.id), u3.unread + p3.unread + u4.unread], [[POOL], [PCS], [V4ID], 0]);
  // the list file keeps what the list found; the scan keeps the watched pools below the floor and flags them
  const fw = fileWatch({ read: true, entries: [{ a: TOK, c: 'ethereum', at: NOW }], found: groupFound([r]), extra: [TOK] });
  assert.deepEqual(fw, { read: true, entries: [{ a: TOK, c: 'ethereum' }], found: [{ a: TOK, c: 'ethereum', kind: 'token', tokens: [TOK], pools: [] }], extra: [TOK] });
  const ws = watchSets(fw, [{ a: TOK, c: 'ethereum', at: NOW }]);
  const pools = [
    { v: 3, id: A('a1'), t0: A('2c'), t1: WETH, tvl: 2e6 },                          // above the floor
    { v: 3, id: POOL, t0: TOK, t1: WETH, tvl: 2e4, liquidity: '5', bal0: '1', bal1: '1' }, // watched, $20k
    { v: 3, id: PCS, t0: TOK, t1: USDC, tvl: 9e3 },                                   // watched, $9k
    { v: 4, id: V4ID, t0: ZERO, t1: TOK, aggReserveUsd: null },                       // watched v4, unlisted
    { v: 3, id: A('a2'), t0: A('2c'), t1: USDC, tvl: 5e4 },                           // not watched, below: left out
    { v: 3, id: A('a3'), t0: TOK, t1: USDC, fee: 500, tvl: 0, liquidity: '0', bal0: '0', bal1: '0' }, // watched, proven empty
  ];
  const floors = (p) => (p.v === 3 ? p.tvl >= 300000 : p.aggReserveUsd >= 100000);
  const c = choosePools(pools, { base: floors, watched: (p) => isWatched(p, ws) });
  assert.deepEqual(c.pick.map((p) => [p.id, p.watch ?? 0]), [[POOL, 1], [PCS, 1], [V4ID, 1], [A('a1'), 0]], 'watched first (by value), then the rest');
  assert.deepEqual([c.found, c.kept], [4, 3]);
  // without a watch list: exactly the floors, in the old order (value, highest first)
  const plain = choosePools(pools, { base: floors });
  assert.deepEqual(plain.pick.map((p) => p.id), [A('a1')]);
  assert.ok(plain.pick.every((p) => !('watch' in p)));
  const many = Array.from({ length: 40 }, (_, i) => ({ v: 3, id: '0x' + (i + 1).toString(16).padStart(40, '0'), t0: TOK, t1: WETH, tvl: 1000 + i }));
  const capped = choosePools(many, { base: floors, watched: (p) => isWatched(p, ws) });
  assert.equal(capped.kept, WATCH_POOLS_MAX, 'at most WATCH_POOLS_MAX below the floors');
  assert.equal(capped.pick[0].tvl, 1039, 'the largest first');
  assert.equal(choosePools(many, { base: floors, watched: (p) => isWatched(p, ws), maxWords: 2500, wordsOf: () => 1000 }).kept, 2, 'within the map budget share');
  const sorted = [...pools].sort((a, b) => (b.tvl ?? b.aggReserveUsd ?? 0) - (a.tvl ?? a.aggReserveUsd ?? 0)).map((p) => p.id);
  assert.deepEqual(choosePools(pools, { base: () => true }).pick.map((p) => p.id), sorted, 'no watch list: the order the scan always had');
});

test('watch-remove drops it: its pools leave the scan at once (even above the floor), and the pool list is rebuilt', () => {
  const fw = { read: true, entries: [{ a: TOK, c: 'ethereum' }, { a: POOL, c: 'ethereum' }], extra: [TOK, OTHER],
    found: [{ a: TOK, c: 'ethereum', kind: 'token', tokens: [TOK], pools: [] }, { a: POOL, c: 'ethereum', kind: 'pool', tokens: [OTHER], pools: [POOL] }] };
  const same = watchSets(fw, fw.entries);
  assert.deepEqual([[...same.tokens].sort(), [...same.pools], same.gone.size, same.changed], [[OTHER, TOK].sort(), [POOL], 0, false]);
  const one = watchSets(fw, [{ a: POOL, c: 'ethereum' }]);
  assert.deepEqual([[...one.tokens], [...one.gone], one.removed, one.pending, one.changed], [[OTHER], [TOK], 1, 0, true]);
  const none = watchSets(fw, []);
  assert.deepEqual([none.tokens.size, none.pools.size, [...none.gone].sort(), none.entries, none.changed], [0, 0, [OTHER, TOK].sort(), 0, true]);
  const pools = [{ v: 3, id: A('a4'), t0: TOK, t1: WETH, tvl: 5e6 }, { v: 3, id: A('a5'), t0: TOK, t1: USDC, tvl: 1e4 }, { v: 3, id: A('a6'), t0: A('2c'), t1: WETH, tvl: 4e5 }];
  const c = choosePools(pools, { base: (p) => p.tvl >= 300000, watched: (p) => isWatched(p, none), gone: (p) => none.gone.has(p.t0) || none.gone.has(p.t1) });
  assert.deepEqual(c.pick.map((p) => p.id), [A('a6')], 'a token in the list only because it was watched leaves with all its pools');
  // an entry the list has not looked up yet: pending, and the list is rebuilt; an unread list: the file's own copy stands
  const added = watchSets(fw, [...fw.entries, { a: V4ID, c: 'base' }]);
  assert.deepEqual([added.pending, added.changed], [1, true]);
  assert.deepEqual([watchSets(fw, null).tokens.size, watchSets(fw, null).changed], [2, false]);
  assert.equal(watchSets({ ...fw, read: false }, []).changed, false, 'a list built without the watch list is never rebuilt for it');
  assert.equal(watchSets(undefined, null).entries, 0, 'a pool list from before the watch list');
  assert.match(watchLine({ entries: 1, pending: 1, listRead: false }), /^watch: 1 entry, 0 pools found, 0 kept below the floors, 0 unread, 1 waiting for the next pool list \(the pool list was built without the list\)$/);
});

test('the watch flag is the owner\'s: it moves to owner.json, a guest\'s live.json never carries it, the owner reads it back', () => {
  const live = { v: 1, t: NOW, ticket: 4321, stopLoss: 0.08, gemAt: 61, pools: [{ id: POOL, pair: `${TOK_SYM}/WETH`, checks: [], watch: 1 }, { id: A('a1'), pair: 'MADE/UP', checks: [] }] };
  const { market, owner } = splitPrivate('live.json', live);
  assert.ok(market.pools.every((p) => !('watch' in p)), 'no flag under the market key');
  assert.deepEqual(owner.watch, [POOL]);
  assert.deepEqual(privateIn('live.json', market), []);
  assert.ok(privateIn('live.json', live).includes('watch'), 'planted: an unsplit flag is caught');
  assert.deepEqual(mergePrivate('live.json', market, owner), live);
  const plain = splitPrivate('live.json', { ...live, pools: [live.pools[1]] });
  assert.ok(!('watch' in plain.owner), 'no watched pool: owner.json keeps its old shape');
  // through the store, once key slots exist: the guest's file (market key) holds no flag, the owner's view does
  const dir = keysWorld(), st = openStore({ keys: K(), outDir: dir });
  st.put('live.json', live);
  const v = reopen(K(), readKeysFile(dir));
  const guestView = JSON.parse(open(JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8')), v.mdek));
  assert.ok(guestView.pools.every((p) => !('watch' in p)));
  assert.equal(st.get('live.json').pools.find((p) => p.id === POOL).watch, 1);
});

// ---- the whole scan, offline ---------------------------------------------------------------------------------------------
test('the scan: a watched token\'s pool far below the floor is scanned and flagged; the public log holds no address or ticker; a removal drops it', () => {
  const dir = tmp(), T4 = '0x' + '4'.repeat(40), SYM4 = 'MADEUPWX';
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...GIT_ISOLATE, LOCK_PASSPHRASE: DUMMY, FAKE_WATCH: '1' };
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', env });
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  const list = (watch) => store.put('guests.json', { v: 1, t: Date.now(), gen: 0, guests: [], done: [], watch });
  list([{ a: T4, c: 'ethereum', at: Date.now() }]);
  const r = run();
  assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout + r.stderr);
  const pub = r.stdout.split('\n').filter((l) => l.trim());
  for (const s of [T4, T4.slice(2), T4.slice(2, 14), SYM4, 'made-up-watched-coin']) assert.ok(!r.stdout.toLowerCase().includes(s.toLowerCase()), `the public log never holds the planted ${s === SYM4 ? 'ticker' : 'address'}`);
  assert.ok(pub.includes('watch: 1 entry, 1 pool found, 1 kept below the floors, 0 unread'), pub.filter((l) => /watch/.test(l)).join('\n'));
  const live = store.get('live.json'), p = live.pools.find((x) => x.id === '0x' + '9'.repeat(40));
  assert.ok(p, 'the watched pool is in live.json');
  assert.ok(p.watch === 1 && p.tvlUsd > 0 && p.tvlUsd < 300000, `flagged, far below the floor ($${Math.round(p.tvlUsd)})`);
  assert.equal(p.checks.find((c) => c.id === 'maps-complete').ok, true, 'it carries the checks as any pool');
  assert.equal(p.checks.find((c) => c.id === 'token-age-rank').ok, false, 'a token no rank lists fails the age-rank check: watching never makes a gem');
  assert.ok(live.pools.filter((x) => x.id !== p.id).every((x) => !('watch' in x)), 'only the watched pool is flagged');
  assert.ok(live.pairs[p.pairKey]?.pools.includes(p.id), 'it sits in its pair, comparable with the pair\'s other pools');
  // removed: the next pass leaves it out at once and sets the pool list's time back (rebuilt on the next pass)
  list([]);
  const r2 = run();
  assert.ok(r2.stdout.includes('PASS sealed outputs'), r2.stdout + r2.stderr);
  assert.ok(!store.get('live.json').pools.some((x) => x.id === p.id), 'the token\'s pool is gone with it');
  assert.equal(fs.statSync(path.join(dir, 'out', 'pools-ethereum.json')).mtimeMs, 0, 'the pool list is rebuilt on the next pass');
  for (const s of [T4.slice(2, 14), SYM4]) assert.ok(!r2.stdout.toLowerCase().includes(s.toLowerCase()));
});
