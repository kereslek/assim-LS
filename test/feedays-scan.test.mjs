// The settled days the swaps gave, through the whole scan on the offline fake world (test/fakes/fake-chains.mjs, MOCKUP ·
// MADE-UP NUMBERS). Round 2 of the APR check (25 Dec 2026): 61 pools rested a 30-day window on the fee counters while
// history.json, written by the same pass, already drew more of the same days from the swaps. Two causes, one test each:
//   A  the windows were built before the pass read its exact days, so every day read waited for the next pass (8 hours on the
//      economy pace)
//   B  a day read before 11 Dec 2026 is held without its two token amounts and counted only against the day's candle closes of
//      BOTH tokens as a candle's base token; a dollar token (USDT) is nearly always the quote side, so its pairs had no reference
// Both fail on the code before round 2.
import './gitenv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))), DAY = 86400e3;
const DUMMY = 'fee days scan test dummy passphrase, not a secret';
const world = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-feedays-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const run = (env = {}) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', timeout: 240e3,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, MODE: 'live', FAKE_NOON: '1', NODE_OPTIONS: `--import ${path.join(ROOT, 'test', 'fakes', 'noon.mjs')}`, ...env } });
    assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout.slice(-2000) + r.stderr.slice(-2000));
    return r;
  };
  return { dir, run, store: openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } }) };
};
const open = JSON.stringify({ gt: { spacingMs: 0 }, ethereum: { exact: { ms: 120e3, calls: 1e6 } }, base: { exact: { ms: 120e3, calls: 1e6 } } });
// each pool's days from swaps: the 30-day window's (whole ones) and history.json's over the same 29 whole days
const compare = (w) => {
  const live = w.store.get('live.json'), hist = w.store.get('history.json'), today = Math.floor(live.t / DAY) * DAY;
  return live.pools.filter((p) => p.w['30d']?.feeSrc && p.w['30d'].days > 29).map((p) => ({ pair: p.pair, win: Math.floor(p.w['30d'].feeSrc.s), hist: hist.pools[p.id].y.filter((r) => r[2] === 's' && r[0] >= today - 29 * DAY).length }));
};

test('A: a day read from the swaps counts in the windows of the same pass, not the next one\'s', () => {
  const w = world();
  w.run({ READ_CAPS: open });
  const c = compare(w);
  assert.ok(c.length >= 3 && c.every((x) => x.hist >= 28), `precondition: the pass read the days, ${JSON.stringify(c)}`);
  for (const x of c) assert.ok(x.win >= x.hist, `${x.pair}: ${x.win} days from swaps in the window, ${x.hist} in the history of the same pass`);
});

test('B: a held day without its split counts wherever the tokens have a market price, candle or not (a pair whose dollar token is never a candle\'s base)', () => {
  const w = world();
  w.run({ READ_CAPS: open });
  const s = w.store.get('snapshots.json');
  const dec1 = new Map(w.store.get('live.json').pools.map((p) => [p.id, p.t1.dec]));
  for (const [id, e] of Object.entries(s.sx.p)) {
    for (const k of ['f0', 'f1', 'v0', 'v1', 'x0', 'x1']) delete e[k]; // as read before 11 Dec 2026
    e.q = e.q.map((q) => (q === 0 ? 0.01 * 10 ** dec1.get(id) : q)); // the made-up past days had no swap: give each 0.01 token1 of fees
  }
  w.store.put('snapshots.json', s);
  w.run({ READ_CAPS: JSON.stringify({ ethereum: { exact: { ms: 1, calls: 0 } }, base: { exact: { ms: 1, calls: 0 } } }) }); // nothing read anew
  const c = compare(w);
  assert.ok(c.length >= 3 && c.some((x) => x.hist >= 28), JSON.stringify(c));
  for (const x of c) assert.ok(x.win >= x.hist, `${x.pair}: ${x.win} days from swaps in the window, ${x.hist} in the history of the same pass`);
});
