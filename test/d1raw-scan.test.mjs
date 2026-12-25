// The raw facts end to end through the real scan (scripts/scan.mjs in the offline world test/fakes/fake-chains.mjs, sealed with a
// dummy lock, D1 answered by test/fakes/d1-preload.mjs over a database file): a first pass writes what it read into the raw tables;
// a second pass on a new host (snapshots.json and out/cache gone) fills its caches from D1 before asking the network, so
// GeckoTerminal is not asked again for the candles D1 holds; the public line counts only. The daily scores (lib/d1score.mjs) too:
// after the first pass D1 holds, column by column, what that pass's live.json shows. Made-up data only (MOCKUP · MADE-UP NUMBERS).
import { GIT_ISOLATE } from './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';
import { verifyScores } from '../lib/d1score.mjs';
import { migrate } from '../lib/d1.mjs';
import { DBID, ENV, fakeD1 } from './fakes/d1.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DUMMY = 'raw facts scan test dummy passphrase, not a secret';
const num = (x) => Number(String(x).replace(/,/g, ''));

test('a pass writes its raw facts; a new host\'s pass restores them from D1 before the network (GeckoTerminal not asked for what D1 holds)', { skip: !sqlite && 'node:sqlite is not available' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-d1raw-scan-')), db = path.join(dir, 'd1.sqlite');
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const f = fakeD1(sqlite, { file: db });
  await migrate(f.client(), DBID, { nowS: Math.floor(Date.now() / 1000) });
  f.db.close();
  const run = () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], { cwd: dir, encoding: 'utf8', timeout: 240e3,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...GIT_ISOLATE, LOCK_PASSPHRASE: DUMMY, MODE: 'live', FAKE_GT: '1', READ_CAPS: JSON.stringify({ gt: { spacingMs: 0 } }),
        ...ENV, FAKE_D1_FILE: db, NODE_OPTIONS: `--import ${path.join(ROOT, 'test', 'fakes', 'd1-preload.mjs')}` } });
    assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout.slice(-3000) + r.stderr.slice(-3000));
    const pub = r.stdout.split('\n').filter((l) => l.trim());
    return { pub, line: pub.find((l) => l.startsWith('d1 raw: ')), gt: Number(/GeckoTerminal requests: (\d+)/.exec(r.stderr)?.[1]), d1: Number(/\[fake-d1\] requests: (\d+)/.exec(r.stderr)?.[1]) };
  };
  const r1 = run();
  assert.ok(r1.line, r1.pub.join('\n'));
  const w = /^d1 raw: ([\d,]+) rows written \(([\d,]+) exact days, ([\d,]+) tvl, ([\d,]+) prices, ([\d,]+) gt, ([\d,]+) blocks\) · 0 rows restored · budget today [\d,]+ of 30,000 written, [\d,]+ of 1,000,000 read/.exec(r1.line);
  assert.ok(w, r1.line);
  assert.ok(num(w[5]) > 0 && r1.gt > 0, `the first pass fetched candles (${r1.gt} requests) and wrote them (${w[5]})`);
  assert.ok(!/0x[0-9a-f]{6}/i.test(r1.line), 'counts only');
  const g = fakeD1(sqlite, { file: db });
  const held = g.one('SELECT COUNT(*) AS n FROM raw_gt_day').n, pools = g.one('SELECT COUNT(DISTINCT pool_id) AS n FROM raw_gt_day').n;
  assert.equal(held, num(w[5]));
  // the daily scores: every pool of live.json, as it shows it
  assert.match(r1.pub.find((l) => l.startsWith('d1 scores: ')) || '', /^d1 scores: saved for \d{4}-\d\d-\d\d, the scan of \d\d:\d\d UTC \([\d,]+ pools in the pass\)$/);
  const live = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } }).get('live.json');
  const shown = await verifyScores(g.client(), DBID, { live: live.pools, t: live.t });
  assert.ok(shown.ok && /every row the same, column by column: pass$/.test(shown.lines.at(-1)), shown.lines.join('\n'));
  assert.equal(g.one('SELECT COUNT(*) AS n FROM pool_score_day').n, live.pools.length);
  assert.ok(g.one('SELECT COUNT(*) AS n FROM pool_score_day WHERE fee_apr_24h IS NOT NULL OR fee_apr_7d IS NOT NULL OR fee_apr_30d IS NOT NULL OR checks_failed IS NOT NULL').n > 0);
  g.db.close();
  // a new host: the sealed snapshots (its caches) and out/cache gone; the lock and the live data stay
  fs.rmSync(path.join(dir, 'out', 'data', 'snapshots.json'));
  fs.rmSync(path.join(dir, 'out', 'cache'), { recursive: true, force: true });
  const r2 = run();
  const m = /· ([\d,]+) rows restored \(([\d,]+) exact days, ([\d,]+) tvl, ([\d,]+) prices, ([\d,]+) gt, ([\d,]+) blocks\)/.exec(r2.line || '');
  assert.ok(m, r2.pub.join('\n'));
  assert.equal(num(m[5]), held, 'every candle day D1 held is back in the cache');
  assert.ok(r2.gt < r1.gt, `GeckoTerminal asked ${r2.gt} times after the restore, ${r1.gt} before`);
  assert.ok(r2.gt <= r1.gt - pools, 'no request for a pool whose candles D1 held');
  assert.ok(r2.d1 > 0);
});
