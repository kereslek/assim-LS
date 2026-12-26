// Questions to a part, as SQL (schema.sql, results.sql).
//   node tools/simstore/examples.mjs PARTS/sim-base-2026-08-01.sqlite.gz [name of a question | "SELECT ..."]
//   node tools/simstore/examples.mjs PARTS/run-pilot-....sqlite.gz [...]
// Any SQLite tool opens an unzipped part (gunzip -k); the functions below exist only here. In Python: sqlite3's create_function
// with int.from_bytes(blob, 'big').
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { toHex } from './codec.mjs';

const big = (b) => BigInt('0x' + toHex(b)), M = (1n << 256n) - 1n;
export function functions(db) {
  const f = (name, fn) => db.function(name, { deterministic: true, varargs: true }, (...a) => (a.some((x) => x == null) ? null : fn(...a)));
  f('u256', (b) => Number(big(b)));                                              // a counter or a liquidity as a number (15 digits)
  f('growth', (now, before) => Number((big(now) - big(before)) & M) / 2 ** 128); // fee growth between two reads, raw units per unit of liquidity
  f('sqrtprice', (b) => Number(big(b)) / 2 ** 96);                               // its square is token1 per token0 in raw units
  return db;
}
export const QUESTIONS = Object.freeze({
  'what is in it': 'SELECT k, v FROM manifest',
  'most hours at the price': `SELECT p.id, a.sym || '/' || b.sym AS pair, p.fee / 1e4 AS fee_percent, count(*) AS hours
    FROM pool_hour h JOIN pool p USING (pid) LEFT JOIN coin a ON a.addr = p.coin0 LEFT JOIN coin b ON b.addr = p.coin1
    WHERE h.got = 1 AND u256(h.liquidity) > 0 GROUP BY p.pid ORDER BY hours DESC, p.id LIMIT 5`,
  'one pool, hour by hour': `SELECT datetime(h.t, 'unixepoch') AS hour, sqrtprice(sqrt_price) * sqrtprice(sqrt_price) * pow(10, a.decimals - b.decimals) AS price, u256(liquidity) AS liquidity,
      growth(growth0, lag(growth0) OVER w) * u256(liquidity) / pow(10, a.decimals) AS fees0, growth(growth1, lag(growth1) OVER w) * u256(liquidity) / pow(10, b.decimals) AS fees1
    FROM pool_hour h JOIN pool p USING (pid) JOIN coin a ON a.addr = p.coin0 JOIN coin b ON b.addr = p.coin1
    WHERE h.got = 1 AND h.pid = (SELECT pid FROM pool_hour WHERE got = 1 GROUP BY pid ORDER BY max(tick) - min(tick) DESC LIMIT 1) WINDOW w AS (ORDER BY h.t) ORDER BY h.t LIMIT 5`,
  'rungs of one pool and day': `SELECT i, tick, j, hex(out0) AS outside0 FROM tick_hour WHERE (pid, day) = (SELECT pid, day FROM tick_read WHERE j > 0 ORDER BY pid, day LIMIT 1) ORDER BY i, j LIMIT 5`,
  'farms that pay most': `SELECT p.id, round(sum(f.alloc * h.cake_per_s * 3600 / h.total_alloc), 1) AS cake FROM farm_pool_hour f JOIN farm_hour h USING (t) JOIN pool p USING (pid) WHERE f.got = 1 AND h.total_alloc > 0 GROUP BY f.pid ORDER BY cake DESC LIMIT 5`,
  'gas by day': `SELECT date(t, 'unixepoch') AS day, round(avg(base_fee + tip) / 1e9, 4) AS gwei FROM gas_hour GROUP BY day ORDER BY day LIMIT 5`,
  'coins with a market price': 'SELECT c.sym, count(*) AS hours, min(usd) AS low, max(usd) AS high FROM coin_price JOIN coin c USING (cid) GROUP BY cid ORDER BY hours DESC, c.addr LIMIT 5',
});
export const RUN_QUESTIONS = Object.freeze({
  'the wallets': 'SELECT id, chain, start_usd, round(end_usd - start_usd) AS profit, ranking, width, recentre FROM sim_wallet ORDER BY end_usd / start_usd DESC',
  'does a switch matter': `SELECT recentre, count(*) AS wallets, round(avg(end_usd / start_usd - 1) * 100, 2) AS percent FROM sim_wallet WHERE kind = 'wallet' GROUP BY recentre ORDER BY percent DESC`,
  'where the money came from': `SELECT w.id, round(d.fees) AS fees, round(d.price) AS price, round(d.divergence) AS divergence, round(d.gas) AS gas, round(d.swaps) AS swaps
    FROM sim_wallet w JOIN sim_wallet_day d ON d.run = w.run AND d.w = w.w AND d.t = (SELECT max(t) FROM sim_wallet_day x WHERE x.run = w.run AND x.w = w.w) ORDER BY w.w LIMIT 10`,
  'the dearest swaps': `SELECT w.id, datetime(s.t, 'unixepoch') AS hour, s.why, round(s.usd_in) AS usd, round(s.cost, 2) AS cost FROM sim_wallet_swap s JOIN sim_wallet w USING (run, w) ORDER BY s.cost DESC LIMIT 5`,
});
export async function open(file) {
  const { DatabaseSync } = await import('node:sqlite'); const d = fs.mkdtempSync(path.join(os.tmpdir(), 'assim-ask-')), f = path.join(d, 'part.sqlite');
  fs.writeFileSync(f, zlib.gunzipSync(fs.readFileSync(file))); const db = functions(new DatabaseSync(f, { readOnly: true }));
  return { db, close() { db.close(); fs.rmSync(d, { recursive: true, force: true }); } };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, q] = process.argv.slice(2); if (!file) { console.error('which part?'); process.exit(2); }
  const o = await open(file), Q = path.basename(file).startsWith('run-') ? RUN_QUESTIONS : QUESTIONS;
  try { for (const [k, sql] of q ? [[q, Q[q] || q]] : Object.entries(Q)) { console.log(`\n${k}`); const rows = o.db.prepare(sql).all(); if (rows.length) console.table(rows); else console.log('(nothing of this kind in the part)'); } } finally { o.close(); }
}
