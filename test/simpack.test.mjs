// The simulator's data as SQLite parts (tools/simstore): made-up files in every shape the collector writes go in and come back
// byte for byte; any one value changed in a part is found; what the packer does not know is kept word for word; later files go
// into later parts. And the made-up wallets' results, with the cuts for D1. No network, nothing real.
import './gitenv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ENCODE, Odd, kindOf, monthOf, readText, safePath, toBlob, toHex } from '../tools/simstore/codec.mjs';
import { check, codeOf, finished, indexOf, pack, partFiles, sqlite, unpack, verify, withPart } from '../tools/simstore/pack.mjs';
import { D1_ROWS_A_DAY, TABLES, d1Days, mapsOf, readRun, saveRun } from '../tools/simstore/results.mjs';
import { QUESTIONS, RUN_QUESTIONS, open } from '../tools/simstore/examples.mjs';
import { MONTHS } from '../tools/sim/period.mjs';

const DB = await sqlite().catch(() => null), opt = { skip: DB ? false : 'needs node:sqlite' }, quiet = { log: () => {} };
const DAY0 = Date.UTC(2026, 7, 24) / 1000, H = 3600, D = 86400, iso = (t) => new Date(t * 1000).toISOString().slice(0, 10);
let seed = 1; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647, hex = (n) => Array.from({ length: n }, (_, i) => Math.floor(rnd() * (i ? 16 : 15) + (i ? 0 : 1)).toString(16)).join('');
const addr = (i) => '0x' + String(i).padStart(2, '0').repeat(20), POOLS = [addr(10), addr(22), addr(33), addr(44), '0x' + 'ab'.repeat(32)], COINS = [addr(71), addr(72), addr(73), '0x' + '0'.repeat(40)];
const put = (d, f, j) => { const p = path.join(d, f), text = JSON.stringify(j); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, f.endsWith('.gz') ? zlib.gzipSync(text) : text); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lps-simp-'));

// Three days, 24 to 26 August 2026: two of one simulator month and one of the next.
function data(chain = 'base') {
  seed = 7; const d = tmp(), pool = (t) => [hex(24), Math.floor(rnd() * 1e5) - 5e4, t % 5 ? hex(15) : '0', hex(35), hex(63), 102, null];
  for (let h = 0; h < 72; h++) {
    const t = DAY0 + h * H, f = `state/${chain}/${iso(t)}/${String(h % 24).padStart(2, '0')}`; if (h === 30) continue; // an hour nobody could read
    put(d, `${f}-0.json.gz`, { t, block: 50_000_000 + h * 1800, ts: t - 1, l1: chain === 'base' ? 3_000_000_000 + h : null, rows: { [POOLS[0]]: pool(h), [POOLS[1]]: h < 40 ? 0 : pool(h), [POOLS[2]]: h === 5 ? null : pool(h), [POOLS[4]]: [...pool(h).slice(0, 6), 500] } });
    if (h === 5 || h > 60) put(d, `${f}-1.json.gz`, { t, block: 50_000_000 + h * 1800, ts: t, l1: 5, rows: { [POOLS[2]]: pool(h), [POOLS[3]]: [...pool(h), h % 2 ? [hex(12), hex(40), '0', t - 60, hex(20), t + 500] : ['0', '0', hex(3), t, '0', 0]] } });
    if (h % 2 === 0) put(d, `discover/${chain}/${t}.json.gz`, { t, block: 50_000_000 + h * 1800, logs: 9, pools: Object.fromEntries([POOLS[3], addr(99), POOLS[0]].map((id, i) => [id, { v: i ? 3 : 4, dex: 'uniswap', n: i + 1, in0: rnd() * 1e24, in1: i ? 0 : 540389442143143100, sp: rnd() * 1e-8, L: Math.round(rnd() * 1e18), ...(i ? {} : { fee: 3000 }) }])) });
  }
  for (let k = 0; k < 3; k++) {
    const day = DAY0 + k * D, f = `ladder/${chain}/${iso(day)}`;
    put(d, `${f}/plan.json.gz`, { [POOLS[0]]: { r: 0.13, z: [-600, 0, 60] }, [POOLS[1]]: { r: 0.1, z: [] }, [POOLS[4]]: { r: 2, z: [7] } }); put(d, `${f}/plan-2026-07.json.gz`, { [POOLS[2]]: { r: 0.05, z: [-10, 10] } });
    const cur = Array.from({ length: 6 }, () => [hex(34), hex(30)]);
    for (let j = 0; j <= 24; j++) { if (j % 7 === 3) cur[j % 6] = [hex(34), '0']; if (j === 11) continue; const x = (i) => (i === 1 && j > 5 && j < 9 ? null : [...cur[i]]), n = String(j).padStart(2, '0'); put(d, `${f}/${n}.json.gz`, { [POOLS[0]]: [x(0), x(1), x(2)], [POOLS[4]]: [x(3)] }); if (j < 20) put(d, `${f}/${n}-2026-07.json.gz`, { [POOLS[2]]: [x(4), x(5)] }); }
    put(d, `daily/${chain}/${iso(day)}.json.gz`, { bal: { [POOLS[2]]: [1.5e24, 0], [POOLS[0]]: [123, 7.25e30] }, sup: { [COINS[2]]: 1e26, [COINS[0]]: 5 } });
    put(d, `gas/${chain}/${iso(day)}.json.gz`, Object.fromEntries(Array.from({ length: 24 }, (_, i) => [day + i * H, [5_000_000 + i, i === 3 ? null : 1_000_000]])));
    if (chain === 'base') put(d, `farm/${chain}/${iso(day)}.json.gz`, Object.fromEntries(Array.from({ length: 24 }, (_, i) => [day + i * H, { ts: day + i * H - 1, all: 3002, cps: 0.0233811611 + i / 1e6, start: day, end: day + 130_000, p: { [POOLS[1]]: i ? [9, 910699632516856, hex(41), day] : 0, ...(i > 4 ? { [POOLS[0]]: [0, 0, '0', day] } : {}) } }])));
  }
  for (const c of COINS.slice(0, 3)) put(d, `llama/${chain}/${c}.json.gz`, { t: c, spans: [[DAY0, DAY0 + 3 * D]], pts: c === COINS[2] ? [] : [[DAY0 + 11, 0.1 + 0.2], [DAY0 + H, 3]] });
  put(d, `meta-${chain}.json`, { pools: { [POOLS[3]]: { v: 3, dex: 'aerodrome', t0: COINS[0], t1: COINS[1], fee: 100, spacing: 1, hooks: COINS[3], gauge: true }, [POOLS[0]]: { v: 3, dex: 'uniswap', t0: COINS[0], t1: COINS[1], fee: 500, spacing: 10, hooks: COINS[3] }, [addr(99)]: { v: 3, none: 'other factory' } }, tokens: { [COINS[0]]: { sym: 'AAA', d: 18 }, [COINS[1]]: { sym: 'BBB', d: 6 } } });
  put(d, `follow-${chain}-2026-07.json`, { pools: [{ id: POOLS[0], v: 3, met: [DAY0, DAY0 + 2 * H] }, { id: POOLS[3], v: 3, met: [] }], left: { 'too small': 3 } }); put(d, `births-${chain}.json`, { done: {}, at: { [POOLS[0]]: DAY0 - 9 * D } });
  put(d, chain === 'base' ? 'farm-base.json' : 'eth-midnights.json', { a: 1 }); put(d, `progress-${chain}.json`, { done: { '2026-08': 9 } }); put(d, 'old-x.json', {}); fs.writeFileSync(path.join(d, 'half.json.tmp'), '{');
  return d;
}
const walk = (d, at = '') => fs.readdirSync(path.join(d, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d, path.join(at, e.name)) : [path.join(at, e.name)])).sort();
const same = (a, b) => { const l = walk(a).filter(kindOf); assert.deepEqual(walk(b), l); for (const f of l) { assert.equal(readText(path.join(b, f)), readText(path.join(a, f)), f); assert.ok(fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(path.join(b, f))), 'zipped alike too: ' + f); } return l.length; };

test('every shape of file goes into rows and comes back byte for byte, on both chains', opt, async () => {
  for (const chain of ['base', 'ethereum']) {
    const d = data(chain), out = tmp(), back = tmp(), r = await pack({ dir: d, out, all: true, code: 'c0de', made: '2026-12-26T00:00:00.000Z', ...quiet });
    assert.deepEqual(r.done, [`sim-${chain}-2026-07-01.sqlite.gz`, `sim-${chain}-2026-08-01.sqlite.gz`, `sim-${chain}-lists-01.sqlite.gz`]);
    assert.deepEqual(Object.values(r.index.parts).map((p) => p.raw), [0, 0, 0], 'no shape was unknown');
    assert.deepEqual(await unpack({ parts: out, to: back, ...quiet }), { files: same(d, back), bad: 0 }); assert.deepEqual({ ...(await verify({ parts: out, dir: d, ...quiet })), files: 0 }, { files: 0, bad: 0, same: walk(back).length, differ: 0, absent: 0 });
    withPart(DB, path.join(out, r.done[0]), (db, M) => {
      assert.deepEqual([M.format, M.part, M.chain, M.grp, M.code, M.made, Number(M.from_t), Number(M.to_t), Number(M.from_block)], ['assim-sim/1', r.done[0], chain, '2026-07', 'c0de', '2026-12-26T00:00:00.000Z', DAY0, DAY0 + 47 * H, 50_000_000]);
      for (const [t, n] of Object.entries(JSON.parse(M.rows))) assert.equal(db.prepare(`SELECT count(*) n FROM ${t}`).get().n, n, t);
      assert.equal(db.prepare('SELECT count(*) n FROM file').get().n, Number(M.files)); assert.equal(db.prepare('SELECT sym FROM coin WHERE addr = ?').get(COINS[1]).sym, 'BBB'); assert.equal(db.prepare('SELECT count(*) n FROM followed').get().n, 2);
    });
    for (const x of [d, out, back]) fs.rmSync(x, { recursive: true });
  }
});

test('one value changed in any table and column of a part is found, and that file is not handed out', opt, async () => {
  const d = data(), out = tmp(), made = (await pack({ dir: d, out, all: true, ...quiet })).done, tried = new Set(), t = tmp();
  // for questions only, not part of what is rebuilt: who the pools are, and the followed pools (their file is kept word for word)
  const free = new Set(['pool.v', 'pool.dex', 'pool.coin0', 'pool.coin1', 'pool.fee', 'pool.spacing', 'pool.hooks', 'pool.more', 'coin.sym', 'coin.decimals', 'followed.list', 'followed.pid', 'followed.met', 'file.fid', 'file.bytes']), seen = new Set();
  for (const part of made) {
    const plain = zlib.gunzipSync(fs.readFileSync(path.join(out, part))), f = path.join(t, 'x.sqlite'), g = f + '.gz';
    const tables = withPart(DB, path.join(out, part), (db) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'manifest'").all().map((x) => [x.name, db.prepare(`PRAGMA table_info(${x.name})`).all()]));
    for (const [table, cols] of tables) for (const { name: col, type } of cols) {
      const k = `${table}.${col}`, key = cols.filter((c) => c.pk).map((c) => c.name); seen.add(k); if (tried.has(k) || free.has(k)) continue;
      fs.writeFileSync(f, plain); const db = new DB(f), row = db.prepare(`SELECT * FROM ${table} WHERE ${col} IS NOT NULL LIMIT 1 OFFSET (SELECT count(*) / 2 FROM ${table} WHERE ${col} IS NOT NULL)`).get(); if (!row) { db.close(); continue; } // nothing here: another part has it
      const v = row[col], w = type === 'BLOB' ? Buffer.from([...v, 1]) : type === 'TEXT' ? v + ' ' : type === 'REAL' ? v * 1.0000001 + 1e-9 : v + 7_000_000;
      const n = db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${key.map((c) => `${c} = ?`).join(' AND ')}`).run(k === 'file.key_order' ? v.replace(/\[(\d+),(\d+)/, '[$2,$1') : k === 'file.more' ? v.replace(/\d{10}/, '1') : k === 'file.kind' ? 'raw' : w, ...key.map((c) => row[c])); assert.equal(Number(n.changes), 1, k); db.close();
      fs.writeFileSync(g, zlib.gzipSync(fs.readFileSync(f), { level: 1 })); const got = [], r = check(DB, g, (p) => got.push(p)); assert.ok(r.bad.length >= 1, `not found: ${k}`); assert.ok(!got.some((p) => r.bad.includes(p))); tried.add(k);
    }
  }
  assert.deepEqual([...seen].filter((k) => !tried.has(k) && !free.has(k)), [], 'every column was tried'); assert.ok(tried.size > 80, String(tried.size));
  // a row gone, a row too many, a file name that would lead out of the directory
  const bad = (sql) => { const f = path.join(t, 'y.sqlite'); fs.writeFileSync(f, zlib.gunzipSync(fs.readFileSync(path.join(out, made[0])))); const db = new DB(f); db.exec(sql); db.close(); fs.writeFileSync(f + '.gz', zlib.gzipSync(fs.readFileSync(f))); return check(DB, f + '.gz').bad.length; };
  assert.ok(bad('DELETE FROM pool_hour WHERE pid = 1 AND t = (SELECT min(t) FROM pool_hour)') >= 1); assert.ok(bad('DELETE FROM hour_read WHERE t = (SELECT min(t) FROM hour_read)') >= 1); assert.ok(bad('INSERT INTO pool_day SELECT max(pid), min(day), 1, 1 FROM pool, (SELECT min(day) AS day FROM pool_day)') >= 1); assert.equal(bad("UPDATE file SET path = '../x.json' WHERE fid = (SELECT fid FROM file WHERE kind = 'list' LIMIT 1)"), 1);
  for (const p of ['../a', '/a', 'a/../b', 'a//b', 'a/.b', '']) assert.equal(safePath(p), false, p);
  for (const x of [d, out, t]) fs.rmSync(x, { recursive: true });
});

test('a shape nobody told the packer about is kept word for word and counted; the rest of the part is untouched', opt, async () => {
  const d = data(), out = tmp(), back = tmp(), day = iso(DAY0), S = `state/base/${day}/07-0.json.gz`, s = JSON.parse(readText(path.join(d, S)));
  put(d, S, { ...s, extra: 1 }); const nine = `state/base/${day}/08-0.json.gz`, x = JSON.parse(readText(path.join(d, nine))); x.rows[POOLS[0]].push([1], 2); put(d, nine, x);
  put(d, `gas/base/${day}.json.gz`, { [DAY0]: [1.5, 2] }); put(d, `ladder/base/${day}/09.json.gz`, { [POOLS[0]]: [null] }); put(d, `aero/base/${day}.json.gz`, { new: 'kind' }); put(d, `ladder/base/${iso(DAY0 + D)}/plan.json.gz`, { [POOLS[0]]: { r: 1, z: 'odd' } });
  fs.writeFileSync(path.join(d, `daily/base/${day}.json.gz`), zlib.gzipSync('{"bal": {}, "sup":{}}')); // written with a space: read well, rebuilt differently, so found by the check after the first try
  const r = await pack({ dir: d, out, all: true, ...quiet }); assert.equal(r.index.parts['sim-base-2026-07-01.sqlite.gz'].raw, 7 + 24, 'seven files, and the 24 hours of the odd plan'); assert.equal((await unpack({ parts: out, to: back, ...quiet })).bad, 0); same(d, back);
  assert.throws(() => ENCODE.state({ t: 1 }, { t: 2, block: 1, ts: 1, l1: 1, rows: {} }, {}), Odd); for (const h of ['00', '0x1', 'A', '', 5]) assert.throws(() => toBlob(h), Odd); for (const h of ['0', '1', 'f00', '100', hex(64)]) assert.equal(toHex(toBlob(h)), h);
  for (const q of [d, out, back]) fs.rmSync(q, { recursive: true });
});

test('a month goes in once it is marked done; later only what is new goes into the next part, and the later part wins', opt, async () => {
  const d = data(), out = tmp(), back = tmp(), go = (o = {}) => pack({ dir: d, out, ...quiet, ...o }), mark = (m) => put(d, `done/base-${m}.json`, { chain: 'base', month: m });
  assert.deepEqual((await go()).done, [], 'nothing is marked yet'); mark('2026-08'); assert.deepEqual((await go()).done, ['sim-base-2026-08-01.sqlite.gz']); assert.deepEqual((await go()).done, []);
  // the run of the month before still adds to the first day of the marked one: held back until that month is marked too
  const first = `daily/base/${iso(DAY0 + 2 * D)}.json.gz`; put(d, first, { bal: { [POOLS[1]]: [1, 2] }, sup: {} }); assert.deepEqual((await go()).done, []); mark('2026-07'); assert.deepEqual((await go()).done, ['sim-base-2026-07-01.sqlite.gz', 'sim-base-2026-08-02.sqlite.gz']);
  // later: a day added to, a ladder hour that was missing (its plan lies in part 01); and the same bytes written again
  const day = iso(DAY0); put(d, `ladder/base/${day}/11.json.gz`, JSON.parse(readText(path.join(d, `ladder/base/${day}/10.json.gz`)))); put(d, `daily/base/${day}.json.gz`, { bal: {}, sup: { [COINS[1]]: 8 } }); fs.utimesSync(path.join(d, `state/base/${day}/00-0.json.gz`), 1, 1);
  assert.deepEqual((await go()).done, [], 'waits for the month before'); mark('2026-06'); const r = await go(); assert.deepEqual(r.done, ['sim-base-2026-06-01.sqlite.gz', 'sim-base-2026-07-02.sqlite.gz']); assert.deepEqual([r.index.parts[r.done[1]].files, r.index.parts[r.done[1]].raw], [2, 0]);
  // the lists: when asked, and at the end; whole each time
  assert.deepEqual((await go({ withLists: true })).done, ['sim-base-lists-01.sqlite.gz']); put(d, 'births-base.json', { done: {}, at: {} }); assert.deepEqual((await go()).done, []); mark('2025-12'); const e = await go(); assert.deepEqual(e.done, ['sim-base-2025-12-01.sqlite.gz', 'sim-base-lists-02.sqlite.gz']); assert.equal(e.index.parts['sim-base-lists-02.sqlite.gz'].files, 6);
  await go({ all: true }); assert.equal((await unpack({ parts: out, to: back, ...quiet })).bad, 0); same(d, back); assert.deepEqual((await go({ all: true })).done, []); assert.equal(Object.keys(indexOf(out).files).length, walk(back).length);
  // a new machine: the parts alone, without index.json: nothing is packed twice, and the numbers go on
  const n0 = partFiles(out).length; fs.rmSync(path.join(out, 'index.json')); assert.deepEqual((await go({ all: true })).done, []); put(d, `gas/base/${day}.json.gz`, {}); assert.deepEqual((await go()).done, ['sim-base-2026-07-03.sqlite.gz']); assert.equal(partFiles(out).length, n0 + 1);
  // a part that would be too large is cut by days, and all still comes back
  const o2 = tmp(), b2 = tmp(), r2 = await pack({ dir: d, out: o2, all: true, maxPart: indexOf(out).parts['sim-base-2026-07-01.sqlite.gz'].size - 1000, ...quiet }); assert.ok(r2.done.filter((x) => x.includes('2026-07')).length >= 2, r2.done.join()); await unpack({ parts: o2, to: b2, ...quiet }); same(d, b2);
  await assert.rejects(pack({ dir: d, out: tmp(), all: true, maxPart: 2000, ...quiet }), /one day is larger/);
  for (const q of [d, out, back, o2, b2]) fs.rmSync(q, { recursive: true });
});

test('months as the simulator counts them, when one is finished, and which file is what', () => {
  for (const m of MONTHS) { assert.equal(monthOf(iso(m.from)), m.id); assert.equal(monthOf(iso(m.to - 1)), m.id); assert.notEqual(monthOf(iso(m.to)), m.id); } assert.equal(monthOf('2026-01-25'), '2025-12');
  const f = (...d) => (g, second) => finished(d.sort(), g, second); assert.equal(f('2026-08')('2026-08'), true); assert.equal(f('2026-08')('2026-08', true), false); assert.equal(f('2026-08', '2026-07')('2026-08', true), true); assert.equal(f('2026-08')('2026-09'), true, 'its closing hour'); assert.equal(f('2026-08')('2026-07'), false);
  assert.equal(f('2026-01')('2025-11'), false); assert.equal(f('2025-12')('2025-12', true), true); assert.equal(f('2025-12')('2025-11'), true); assert.equal(f()('2026-08'), false); assert.equal(f('2026-08')('lists'), false); assert.equal(f('2025-12')('lists', true), true);
  const k = (p) => { const x = kindOf(p); return x && `${x.kind} ${x.chain} ${x.group}`; };
  assert.deepEqual(['eth-midnights.json', 'farm-base.json', 'follow-base-2026-07.json', 'follow-base.json', 'done/ethereum-2026-08.json', 'progress-base.json', 'a.json.tmp', 'state/base/2026-08-26/00-0.json.gz', 'state/base/2026-08-26/24-0.json.gz', 'new-base.json'].map(k),
    ['list ethereum lists', 'list base lists', 'list base 2026-07', 'list base lists', 'list ethereum 2026-08', null, null, 'state base 2026-08', 'raw base 2026-08', 'raw base lists']); assert.match(codeOf(new URL('..', import.meta.url).pathname) ?? 'none', /^(?:[0-9a-f]{40}(?:\+changes)?|none)$/);
});

test('questions to a part: the ladder hour by hour is what the files said; the example questions all run', opt, async () => {
  const d = data(), out = tmp(); await pack({ dir: d, out, all: true, ...quiet }); const o = await open(path.join(out, 'sim-base-2026-07-01.sqlite.gz')); let n = 0;
  for (const r of o.db.prepare('SELECT p.id, h.* FROM tick_hour h JOIN pool p USING (pid) ORDER BY h.day, h.part, h.j').all()) { const j = JSON.parse(readText(path.join(d, `ladder/base/${iso(r.day)}/${String(r.j).padStart(2, '0')}${r.part ? '-2026-07' : ''}.json.gz`)))[r.id][r.i]; assert.deepEqual(r.out0 === null ? null : [toHex(r.out0), toHex(r.out1)], j); n++; }
  assert.equal(n, 2 * (24 * 4 + 19 * 2)); assert.ok(o.db.prepare('SELECT count(*) n FROM tick_read').get().n < n / 2, 'kept only where they changed');
  for (const [k, q] of Object.entries(QUESTIONS)) assert.doesNotThrow(() => o.db.prepare(q).all(), k); assert.equal(o.db.prepare('SELECT growth(?, ?) g').get(toBlob('5'), toBlob('f'.repeat(64))).g, 6 / 2 ** 128, 'a counter that wrapped'); o.close();
  for (const q of [d, out]) fs.rmSync(q, { recursive: true });
});

// ---- the made-up wallets
const t0 = DAY0, maps = mapsOf({ base: { hours: [t0], pools: POOLS.map((id) => ({ id })), coins: COINS.map((a) => ({ addr: a })) } });
const wallet = (id, days = 3) => ({ id, series: Array.from({ length: days * 24 + 5 }, (_, h) => [h, 1000 + h, h, 0, 0, 0, 0, 0, 0, 0]), closed: [{ id: 1, p: 0, opened: 1, closed: 9, why: 'rerange', lo: -60, hi: 60, usd0: 990, feeUsd: 2.5, div: -1, inH: 7, hours: 8, L: 1e15, staked: true }], open: [{ id: 2, p: 4, opened: 9, lo: 0, hi: 60, usd0: 991, feeUsd: 0, div: 0, inH: 1, hours: 2, L: 0.1 + 0.2 }], trades: [{ h: 1, why: "it's open", a: 0, b: 1, amt: 500, out: 1 / 3, inV: 500, cost: 1, path: [2, 3] }], notes: [{ h: 4, note: 'x' }] });
const RUN = (n = 3) => ({ rows: [...Array.from({ length: n }, (_, i) => ({ id: `W${i}`, kind: 'wallet', chain: 'base', start: 1000, end: 1076, pnl: 76, days: [0.1] })), { id: 'random picks', kind: 'base', chain: 'base', start: 1000, pnl: 3 }], wallets: Array.from({ length: n }, (_, i) => wallet(`W${i}`)), maps, grid: [{ id: 'W1', chain: 'base', classes: ['major'], rank: 'net', width: 0.5, trigger: 'exit', n: 3, home: 'usdc', better: null, compound: true, usd: 1000 }], luck: { p: 0.2 } });

test('results: rules, books at each midnight, ranges and swaps with real names for their numbers; a second run of the day is a new part', opt, async () => {
  const out = tmp(), made = '2026-12-26T10:00:00.000Z', a = await saveRun({ ...RUN(), out, name: 'pilot', made }), b = await saveRun({ ...RUN(), out, name: 'pilot', made }); assert.deepEqual([a.file, b.file], ['run-pilot-20261226-01.sqlite.gz', 'run-pilot-20261226-02.sqlite.gz']);
  assert.deepEqual(a.rows, { sim_run: 1, sim_wallet: 4, sim_wallet_day: 15, sim_wallet_range: 6, sim_wallet_swap: 3 }); const o = await open(path.join(out, a.file)), q = (s) => o.db.prepare(s).all().map((r) => ({ ...r }));
  assert.deepEqual(q('SELECT t, value FROM sim_wallet_day WHERE w = 1'), [0, 24, 48, 72, 76].map((h) => ({ t: t0 + h * H, value: 1000 + h }))); assert.deepEqual(q('SELECT ranking, width, recentre, pools, better, compound FROM sim_wallet WHERE w = 1'), [{ ranking: 'net', width: '0.5', recentre: 'exit', pools: 3, better: null, compound: 1 }]);
  assert.deepEqual(q('SELECT pool, closed_t, liquidity, more FROM sim_wallet_range WHERE w = 0'), [{ pool: POOLS[0], closed_t: t0 + 9 * H, liquidity: 1e15, more: '{"staked":true}' }, { pool: POOLS[4], closed_t: null, liquidity: 0.1 + 0.2, more: '{}' }]); assert.deepEqual(q('SELECT coin_out, path FROM sim_wallet_swap LIMIT 1'), [{ coin_out: COINS[1], path: JSON.stringify([POOLS[2], POOLS[3]]) }]);
  assert.deepEqual(q('SELECT from_t, to_t, luck FROM sim_run'), [{ from_t: t0, to_t: t0 + 76 * H, luck: '{"p":0.2}' }]); for (const [k, s] of Object.entries(RUN_QUESTIONS)) assert.ok(q(s).length, k); o.close();
  await assert.rejects(saveRun({ ...RUN(), maps: undefined, out, name: 'x' }), /maps/); await assert.rejects(saveRun({ ...RUN(), maps: { base: { ...maps.base, pools: [] } }, out, name: 'x' }), /not in the maps/); await assert.rejects(saveRun({ ...RUN(), rows: [], out, name: 'x' }), /without its row/); await assert.rejects(saveRun({ ...RUN(), out, name: 'Bad Name' }), /--name/);
  assert.deepEqual(partFiles(out), [], 'results are not chain data'); fs.rmSync(out, { recursive: true });
});
test('results of a long run: one file a wallet, pools and coins by address, hours since 1970', opt, async () => {
  const d = tmp(), out = tmp(), h0 = t0 / H, w = wallet('W001', 1), abs = (q) => ({ ...q, p: POOLS[q.p], opened: q.opened + h0, closed: (q.closed ?? 28) + h0, h: 28 + h0 }), file = { g: { id: 'W001', chain: 'base', classes: ['like'], rank: 'gem', width: 'full', farm: 'sell', fine: false, usd: 1000 }, stress: 'refused', start: 1000, end: 1028, daily: w.series.filter((x, i) => i % 24 === 0 || i === 28).map((x) => [x[0] + h0, ...x.slice(1)]), hourly: [], closed: w.closed.map(abs), open: w.open.map(abs), trades: w.trades.map((x) => ({ ...x, h: x.h + h0, a: COINS[0], b: COINS[1], path: x.path.map((i) => POOLS[i]) })), notes: [], blind: [{ id: 'b', values: [] }] };
  put(d, 'W001.json', file); put(d, 'S01.json', { ...file, g: { id: 'S01', chain: 'base', scenario: true } }); put(d, 'audits-base-0.json', []); const a = await saveRun({ ...readRun(d), out, name: 'train' }), o = await open(path.join(out, a.file)), one = (s) => ({ ...o.db.prepare(s).get() });
  assert.deepEqual(a.rows, { sim_run: 1, sim_wallet: 2, sim_wallet_day: 6, sim_wallet_range: 4, sim_wallet_swap: 2 }); assert.deepEqual(one("SELECT kind, farm, fine, width FROM sim_wallet WHERE id = 'W001'"), { kind: 'wallet', farm: 'sell', fine: 0, width: 'full' }); assert.equal(one("SELECT kind FROM sim_wallet WHERE id = 'S01'").kind, 'scenario');
  assert.deepEqual(one('SELECT pool, opened_t, closed_t FROM sim_wallet_range WHERE id = 1'), { pool: POOLS[0], opened_t: t0 + H, closed_t: t0 + 9 * H }); assert.equal(one('SELECT closed_t FROM sim_wallet_range WHERE id = 2').closed_t, null, 'still open'); assert.deepEqual(one('SELECT coin_in, t FROM sim_wallet_swap'), { coin_in: COINS[0], t: t0 + H }); assert.deepEqual(one('SELECT from_t, to_t FROM sim_run'), { from_t: t0, to_t: t0 + 28 * H }); assert.match(one('SELECT summary FROM sim_wallet').summary, /"stress":"refused","blind"/); o.close();
  assert.throws(() => readRun(out), /no wallet files/); for (const q of [d, out]) fs.rmSync(q, { recursive: true });
});
test('results for D1: at most 5,000 rows a day, every row once, the same values; a file run twice changes nothing', opt, async () => {
  assert.equal(D1_ROWS_A_DAY, 5000); const out = tmp(), a = await saveRun({ ...RUN(40), out, name: 'pilot' }), o = await open(path.join(out, a.file)), days = [...d1Days(o.db, 100)]; assert.ok(days.every((x) => x.rows <= 100)); assert.equal(days.reduce((s, x) => s + x.rows, 0), a.total); assert.equal(days.length, Math.ceil(a.total / 100)); assert.equal([...d1Days(o.db)].length, 1);
  const db = new DB(':memory:'), schema = fs.readFileSync(new URL('../tools/simstore/results.sql', import.meta.url), 'utf8'); db.exec(schema); for (const x of [...days, days[1]]) db.exec(x.sql);
  for (const t of TABLES) assert.deepEqual(db.prepare(`SELECT * FROM ${t}`).all(), o.db.prepare(`SELECT * FROM ${t}`).all(), t);
  assert.ok(!/CREATE (?:UNIQUE )?INDEX|AUTOINCREMENT/.test(schema), 'an index would double the rows D1 counts'); o.close(); fs.rmSync(out, { recursive: true });
});
