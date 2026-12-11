// The history's sanity gates through the whole scan, on the offline fake world (test/fakes/fake-chains.mjs, MOCKUP · MADE-UP
// NUMBERS), with the owner's case planted (FAULT=off-market): a watched token's thin pool whose price sat at the lowest tick
// on days 3 to 60 back while its candles closed at the token's price. Before the gates those days read about 1e36 USD of
// fees and 1e39 USD of TVL (the check below fails on the caches valued the old way); with them, history.json holds no
// figure above $50B, the days are null with 'px' in yq (fees: the estimate stands in), every other pool is untouched, and
// the public log and the history audit (scripts/histaudit.mjs) print counts only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { parseStore } from '../lib/snapshots.mjs';
import { feeYear, unpackGt } from '../lib/feehist.mjs';
import { volTvlYear, unpackTv } from '../lib/tvlhist.mjs';
import { unpackSx } from '../lib/exactfees.mjs';
import { SANE } from '../lib/sanity.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DUMMY = 'sanity scan test dummy passphrase, not a secret';
const T4 = '0x' + '4'.repeat(40), W = '0x' + '9'.repeat(40), SYM4 = 'MADEUPWX';
const ENV = (dir) => ({ PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY });
const sane = (rows, at) => rows.every((r) => r[at] == null || (Number.isFinite(r[at]) && r[at] >= 0 && r[at] <= SANE.maxUsd));
const GATE_LINE = /^history gates: \d+ figures refused in \d+ of \d+ pools: fees \d+ \(([a-z]+ \d+(, [a-z]+ \d+)*|none); \d+ fell back to the next source\), volume \d+ \(([a-z]+ \d+(, [a-z]+ \d+)*|none)\), TVL \d+ \(([a-z]+ \d+(, [a-z]+ \d+)*|none)\); daily and hourly chart figures \d+; exact figures judged against a market reference that day \d+ of \d+; market-valued \d+ in \d+ pools \(fees \d+, volume \d+, TVL \d+\)$/;

test('the scan: a watched thin pool at the lowest tick never reaches history.json as 1e36 USD; other pools untouched; counts only in the logs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-sanity-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  store.put('guests.json', { v: 1, t: Date.now(), gen: 0, guests: [], done: [], watch: [{ a: T4, c: 'ethereum', at: Date.now() }] });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', timeout: 300e3,
    env: { ...ENV(dir), MODE: 'live', FAKE_GT: '1', FAKE_WATCH: '1', FAULT: 'off-market', READ_CAPS: JSON.stringify({ gt: { spacingMs: 0 } }), NODE_OPTIONS: `--import ${path.join(ROOT, 'test', 'fakes', 'noon.mjs')}` } });
  assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout.slice(-3000) + r.stderr.slice(-3000));
  const pub = r.stdout.split('\n').filter((l) => l.trim());
  const gl = pub.find((l) => l.startsWith('history gates: '));
  assert.match(gl ?? '', GATE_LINE, pub.join('\n'));
  assert.match(gl, /in 1 of 7 pools/, 'only the planted pool touched');
  for (const s of [T4, T4.slice(2, 14), W.slice(2, 14), SYM4]) assert.ok(!r.stdout.toLowerCase().includes(s.toLowerCase()), 'the public log names no address or ticker');

  const live = store.get('live.json'), hist = store.get('history.json'), snapO = store.get('snapshots.json');
  for (const [id, h] of Object.entries(hist.pools)) {
    assert.ok(sane(h.y, 1) && sane(h.yv, 0) && sane(h.yt, 0), `${id === W ? 'the watched pool' : 'a pool'}: no figure above $50B`);
    if (id !== W) assert.equal(h.yq, undefined, 'no other pool refused anything');
  }
  const h = hist.pools[W];
  assert.ok(h.yq && h.yq.t.length >= 10 && h.yq.t.every(([, c]) => c === 'px'), 'the TVL days at the edge: null with px');
  for (const [t] of h.yq.t) { const i = h.y.findIndex((x) => x[0] === t); assert.deepEqual(h.yt[i], [null, null], 'null, never 0'); }
  assert.ok(h.y.some((x) => x[2] === 'e') && h.y.every((x) => x[2] !== 'x' || x[1] < 1e6), 'the counters\' days at the edge fell back to their estimates');
  assert.equal(h.ytp.b, h.yt.filter((x) => x[1] === 'b').length, 'the counts are the rows that stand');

  // the old valuation of the same caches (no gate): the planted fault reproduced, and the check fails on it
  const m = live.pools.find((p) => p.id === W), s = parseStore(snapO).get(W), gt = unpackGt(snapO.gt).get(W), sx = unpackSx(snapO.sx).p.get(W), tv = unpackTv(snapO.tv).get(W);
  const pool = { d0: m.t0.dec, d1: m.t1.dec, usd0: m.t0.usd, usd1: m.t1.usd, pxNow: m.price, rate: m.feeTier * m.lpKeeps, dyn: false, createdAt: m.createdAt };
  const fy = feeYear({ series: s, gt, sx, now: hist.t, pool });
  const vt = volTvlYear({ y: fy.y, gt, sx, tv, now: hist.t, pool: { ...pool, v: 3 } });
  assert.ok(fy.y.filter((x) => x[1] > 1e30).length >= 5, 'the old valuation: fee days above 1e30 USD');
  assert.ok(vt.yt.filter((x) => x[0] > 1e30).length >= 10, 'and TVL days');
  assert.equal(sane(fy.y, 1) && sane(vt.yt, 0), false, 'the check fails on the old valuation');

  // the history audit on the same sealed files: counts, ratios and categories only
  const a = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'histaudit.mjs')], { cwd: dir, encoding: 'utf8', env: ENV(dir), timeout: 120e3 });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  const lines = a.stdout.split('\n').filter((l) => l.trim());
  assert.ok(lines.some((l) => /^stored yt: \d+ figures; above \$1e12 0, above \$50B 0 /.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^gates on every pool .* the stored fee rows match the rebuild without gates on (\d+) of (\d+) days, with the gates on \2$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^after the gates: figures above \$50B or not finite 0;/.test(l)));
  for (const l of lines) {
    assert.ok(!/0x[0-9a-f]{4,}/i.test(l) && !l.toLowerCase().includes(SYM4.toLowerCase()) && !/\b(ONE|TWO|THREE|UNI|WETH|USDC)\b/.test(l), `no address or ticker: ${l}`);
    for (const d of l.match(/\$[0-9][0-9a-zA-Z,.]*[0-9a-zA-Z]/g) || []) assert.ok(['$1e12', '$50B', '$1,000', '$10'].includes(d), `only the constant thresholds carry a $: ${d}`);
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(l), 'no date');
  }
  // the market-valuation probe (scripts/mktaudit.mjs, diag.yml part "market") on the same files: counts only
  const mk = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'mktaudit.mjs')], { cwd: dir, encoding: 'utf8', env: ENV(dir), timeout: 120e3 });
  assert.equal(mk.status, 0, mk.stdout + mk.stderr);
  const ml = mk.stdout.split('\n').filter((l) => l.trim());
  assert.ok(ml.some((l) => /^TVL 'px' days: \d+ in 1 pools/.test(l)) && ml.some((l) => /^summary: 'px' days \d+;/.test(l)), ml.join('\n'));
  for (const l of ml) {
    assert.ok(!/0x[0-9a-f]{4,}/i.test(l) && !l.toLowerCase().includes(SYM4.toLowerCase()) && !/\b(ONE|TWO|THREE|UNI|WETH|USDC)\b/.test(l), `no address or ticker: ${l}`);
    assert.ok(!/\$\d/.test(l) && !/\d{4}-\d{2}-\d{2}/.test(l), `no amount, no date: ${l}`);
  }
});
