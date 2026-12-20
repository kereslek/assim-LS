// The whole scan with both keyed RPC providers (lib/keyrpc.mjs) on the offline fake world (test/fakes/fake-chains.mjs,
// MOCKUP · MADE-UP NUMBERS) and planted keys, every fifth provider request failing with its URL (and so the key) echoed back:
// the providers are asked first and the pass is whole; the public log carries each provider's counts line; and no key or
// provider URL path is anywhere: stdout, stderr, any file the pass wrote (raw), or the sealed files opened (the log included).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initLock } from '../lib/lock.mjs';
import { openStore } from '../lib/store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DUMMY = 'keyrpc scan test dummy passphrase, not a secret';
const KEYS = { ALCHEMY_KEY: 'PlantedScanAlchemyKey_0123456789-zz', INFURA_KEY: 'plantedscaninfurakey0123456789ab' };
const LEAK = (s) => Object.values(KEYS).some((k) => s.includes(k)) || /(alchemy\.com|infura\.io)\/(ws\/)?v[0-9]+\//.test(s);
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);

test('the scan with both keyed providers and echoed failures: asked first, the pass whole, counts in the public log, no key anywhere', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-keyrpc-scan-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'fakes', 'fake-chains.mjs')], {
    cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, FAULT: 'keyrpc-echo', ...KEYS },
  });
  assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout.slice(-3000) + r.stderr.slice(-2000));
  const m = /keyed requests: alchemy (\d+), infura (\d+)/.exec(r.stderr);
  assert.ok(m && Number(m[1]) > 10 && Number(m[2]) > 10, `both providers asked: ${m?.[0]}`);
  const pub = r.stdout.split('\n');
  const al = pub.find((l) => l.startsWith('alchemy: ethereum ')), inf = pub.find((l) => l.startsWith('infura: ethereum '));
  assert.ok(al && inf, 'each provider\'s counts line in the public log');
  assert.match(al, /alchemy: ethereum \d+ calls \(\d+ getLogs, \d+ archive, \d+ exact-day\), \d+ rate-limited, \d+ fell back.*; base \d+ calls .*~CU today [\d,]+ of cap 450,000/);
  assert.match(inf, /~credits today [\d,]+ of cap 1,200,000/);
  assert.ok(/[1-9]\d* errors/.test(al) || /rate-limited/.test(al), 'the planted failures were met');
  assert.ok(pub.includes('PASS maps') && pub.includes('PASS base maps'), 'the maps complete, through providers and fallbacks alike');
  // no key, no provider URL path: stdout, stderr, every file written (raw), and the sealed files opened
  assert.ok(!LEAK(r.stdout) && !LEAK(r.stderr), 'stdout and stderr');
  for (const f of walk(path.join(dir, 'out'))) assert.ok(!LEAK(fs.readFileSync(f, 'latin1')), `raw ${path.relative(dir, f)}`);
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  const log = store.get('log.json');
  assert.ok(log && log.lines.length > 20, 'the sealed log opened');
  for (const name of fs.readdirSync(path.join(dir, 'out', 'data')).filter((f) => f.endsWith('.json'))) {
    let x = null;
    try { x = store.get(name); } catch { continue; }
    if (x) assert.ok(!LEAK(JSON.stringify(x)), `sealed ${name} opened`);
  }
  const live = store.get('live.json');
  assert.deepEqual(Object.keys(live.health.rpcKeys).sort(), ['alchemy', 'infura'], 'the day\'s spend travels in live.json');
  assert.ok(live.health.rpcKeys.alchemy.cu.day > 0 && live.health.rpcKeys.infura.cu.day > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
