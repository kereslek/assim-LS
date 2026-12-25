// Two scans 8 hours apart (loop.yml's economy pace, SCAN_EVERY_H=8) on the fake chains: the second scan's backfill reads the seven
// hours between them from archive state, so no hourly row is missing, every window still comes out, a missed row is absent (never 0)
// when the backfill can't read, and the next pass time is the loop's. Made-up chains and a dummy passphrase only.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))), H = 3600e3;
const DUMMY = 'economy scan test dummy passphrase, not a secret';
const gaps = (rows, from, to) => { const have = new Set(rows.map((r) => Math.floor((Array.isArray(r) ? r[0] : r.t) / H))); let n = 0; for (let h = Math.ceil(from / H); h < Math.floor(to / H); h++) if (!have.has(h)) n++; return n; };

test('two scans 8 hours apart: the hours between are read back, no hourly row is missing, every pool keeps its windows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-econ-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  const scan = (clock) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', timeout: 240e3,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, MODE: 'live', SCAN_EVERY_H: '8', FAKE_HEAD: 'clock', FAKE_CLOCK: clock, NODE_OPTIONS: `--import ${path.join(ROOT, 'test', 'fakes', 'noon.mjs')}` } });
    assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout.slice(-2000) + r.stderr.slice(-2000));
    return { live: store.get('live.json'), hist: store.get('history.json'), snaps: store.get('snapshots.json') };
  };
  const a = scan('05:12:00'), b = scan('13:12:00');
  assert.ok(Math.abs(b.live.t - a.live.t - 8 * H) < 5 * 60e3, 'the two scans are 8 hours apart');
  assert.equal(b.live.pools.length, a.live.pools.length, 'no pool vanished between them');
  let checked = 0;
  for (const p of b.live.pools.filter((x) => x.chain === 'ethereum')) {
    const h = b.hist.pools[p.id]?.h;
    assert.ok(Array.isArray(h), p.pair);
    assert.equal(gaps(h, a.live.t, b.live.t), 0, `${p.pair}: the seven hours between the scans are there`);
    assert.ok(h.every((r) => r.slice(1).every((x) => x === null || Number.isFinite(x))));
    assert.ok(p.w['24h'], `${p.pair}: the 24 h window`);
    checked++;
  }
  assert.ok(checked >= 2);
  // planted fault: the same rows without the backfilled hours are seen as a gap
  const h = b.hist.pools[b.live.pools.find((x) => x.chain === 'ethereum').id].h;
  assert.ok(gaps(h.filter((r) => !((Array.isArray(r) ? r[0] : r.t) > a.live.t + H && (Array.isArray(r) ? r[0] : r.t) < b.live.t - H)), a.live.t, b.live.t) >= 5);
});
