// Market-valued days through the whole scan (the owner's "1+2" and design "A + C", 11 Dec 2026), on the offline fake world
// (test/fakes/fake-chains.mjs, MOCKUP · MADE-UP NUMBERS) with FAULT=off-market-ref: the watched token's thin pool sat at the
// lowest tick on days 3 to 60 back while its candles closed at the token's price, and the market book has a reference for
// both of its tokens. Pass 1: every reading and fee day carries each token's amount (the split), so those days stand valued
// at the MARKET's price, marked in history.json ym, never through the pool's own price; nothing is refused. Pass 2: the TVL
// readings lose their split (as if read before 11 Dec 2026): the scan queues them for a re-read at the same 00:05 block
// inside the deep backfill, replaces what it reads, and values those days at the market again; the rest stay refused 'px'.
// The public log prints counts only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { SANE } from '../lib/sanity.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DUMMY = 'market scan test dummy passphrase, not a secret';
const T4 = '0x' + '4'.repeat(40), W = '0x' + '9'.repeat(40), SYM4 = 'MADEUPWX';
const ENV = { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY };
const SPLIT_LINE = /^tvl split re-read: queued (\d+), read (\d+), market-valued (\d+)$/;

test('the scan: off-market days with the split and a reference stand at the market\'s price, marked; unsplit readings are re-read; counts only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-market-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  store.put('guests.json', { v: 1, t: Date.now(), gen: 0, guests: [], done: [], watch: [{ a: T4, c: 'ethereum', at: Date.now() }] });
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', timeout: 300e3,
    env: { ...ENV, MODE: 'live', FAKE_GT: '1', FAKE_WATCH: '1', FAULT: 'off-market-ref', READ_CAPS: JSON.stringify({ gt: { spacingMs: 0 } }), NODE_OPTIONS: `--import ${path.join(ROOT, 'test', 'fakes', 'noon.mjs')}` } });
  const lines = (r) => r.stdout.split('\n').filter((l) => l.trim());
  const noNames = (r) => { for (const s of [T4, T4.slice(2, 14), W.slice(2, 14), SYM4]) assert.ok(!r.stdout.toLowerCase().includes(s.toLowerCase()), 'the public log names no address or ticker'); };

  // pass 1: the split everywhere
  const r1 = run();
  assert.ok(r1.stdout.includes('PASS sealed outputs'), r1.stdout.slice(-3000) + r1.stderr.slice(-3000));
  noNames(r1);
  const g1 = lines(r1).find((l) => l.startsWith('history gates: '));
  const m1 = /market-valued (\d+) in (\d+) pools \(fees (\d+), volume (\d+), TVL (\d+)\)$/.exec(g1 ?? '');
  assert.ok(m1, g1);
  assert.match(g1, /^history gates: 0 figures refused in 0 of 7 pools/, 'nothing refused: every off-market day had its split and a reference');
  assert.equal(m1[2], '1', 'one pool');
  assert.ok(Number(m1[3]) >= 5 && Number(m1[5]) >= 20, g1);
  assert.match(lines(r1).find((l) => l.startsWith('tvl split re-read: ')) ?? '', /^tvl split re-read: queued 0, read 0, market-valued \d+$/);
  const live = store.get('live.json'), h1 = store.get('history.json');
  const tvlUsd = live.pools.find((p) => p.id === W).tvlUsd;
  for (const [id, h] of Object.entries(h1.pools)) {
    assert.equal(h.yq, undefined, 'nothing refused');
    if (id !== W) assert.equal(h.ym, undefined, 'no other pool market-valued');
  }
  const h = h1.pools[W];
  assert.equal(h.ym.t.length, Number(m1[5])); assert.equal(h.ym.f.length, Number(m1[3]));
  for (const [t, k] of h.ym.t) {
    const i = h.y.findIndex((r) => r[0] === t);
    assert.ok(Math.abs(h.yt[i][0] / tvlUsd - 1) < 0.02, `the TVL at the market: the pool's balances at its tokens' prices (${h.yt[i][0]} vs ${tvlUsd})`);
    assert.ok(k > 0 && k < 1e-10, 'the mark: the pool\'s price ÷ the market\'s, at the lowest tick');
  }
  for (const [t] of h.ym.f) {
    const i = h.y.findIndex((r) => r[0] === t);
    assert.ok(h.y[i][2] === 'x' && h.y[i][1] > 0 && h.y[i][1] < 100, `about 0.001 WETH of fees a day at the market: ${h.y[i][1]}`);
  }
  for (const rows of [h.y.map((r) => r[1]), h.yt.map((r) => r[0]), h.yv.map((r) => r[0])]) assert.ok(rows.every((x) => x == null || (x >= 0 && x <= SANE.maxUsd)));

  // pass 2: the TVL readings as read before the split was recorded; the scan reads the off-market ones again
  const snap = store.get('snapshots.json');
  assert.ok(Array.isArray(snap.tv[W].b0), 'the readings carry the split');
  delete snap.tv[W].b0; delete snap.tv[W].b1;
  store.put('snapshots.json', snap);
  const r2 = run();
  assert.ok(r2.stdout.includes('PASS sealed outputs'), r2.stdout.slice(-3000) + r2.stderr.slice(-3000));
  noNames(r2);
  const s2 = SPLIT_LINE.exec(lines(r2).find((l) => l.startsWith('tvl split re-read: ')) ?? '');
  assert.ok(s2, lines(r2).join('\n'));
  const [queued, read, mv] = s2.slice(1).map(Number);
  assert.ok(queued >= 20, `the off-market readings without the split queued: ${queued}`);
  assert.ok(read >= 1 && read <= 10, `read again within the deep backfill's per-pool budget: ${read}`);
  const h2 = store.get('history.json').pools[W];
  assert.equal(h2.ym.t.length, mv);
  const before = new Set(h.ym.t.map(([t]) => t)); // the days pass 1 valued at the market, their split now dropped
  assert.equal(queued, before.size, 'exactly those days queued');
  assert.equal(h2.ym.t.filter(([t]) => before.has(t)).length, read, 'each day read again is valued at the market again');
  assert.ok(h2.yq.t.length === queued - read && h2.yq.t.every(([t, c]) => c === 'px' && before.has(t)), 'the ones not read yet: refused px, as before');
  for (const [t] of h2.yq.t) { const i = h2.y.findIndex((r) => r[0] === t); assert.deepEqual(h2.yt[i], [null, null], 'null, never 0'); }
  assert.ok(h2.ym.t.filter(([t]) => !before.has(t)).length === mv - read, 'days read for the first time this pass carry the split from the start');
  const f2 = new Set(h2.ym.f.map(([t]) => t));
  assert.ok(h.ym.f.every(([t]) => f2.has(t)), 'the fee days keep theirs (the deep record\'s split)');
});
