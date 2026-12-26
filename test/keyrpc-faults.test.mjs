// Planted faults in the keyed-RPC code (lib/keyrpc.mjs, lib/rpc.mjs, lib/chains.mjs): each one, planted in a throwaway copy
// of lib/, must make test/keyrpc.test.mjs fail there, and the unchanged copy must pass (rule 13: a check must fail on the code
// it exists to catch). No request leaves the process (the copied tests use a fake fetch).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// [name, file, the text as it stands, the fault]
const FAULTS = [
  ['the key in a thrown error (the request\'s own error rethrown)', 'keyrpc.mjs',
    'throw safeError(provider, chain, netWhy(e)); // the request', 'throw e; // the request'],
  ['an answer\'s error text not scrubbed', 'keyrpc.mjs',
    'return batch && Array.isArray(j) ? j.map((x) => cleanErr(x, keys)) : cleanErr(j, keys);', 'return j;'],
  ['no back-off on a 429', 'keyrpc.mjs',
    'pauseUntil = clock() + Math.min(C.backoffMaxMs, C.backoffMs * 2 ** (rl - 1));', 'pauseUntil = 0;'],
  ['no fallback: a provider\'s skip ends the call instead of asking the next node', 'rpc.mjs',
    "      } catch (e) {\n        if (!e?.skip) refuse(u);\n        onRefusal?.(u, refusalWord(e));\n      }", "      } catch (e) {\n        if (e?.skip) return { result: null, url: null };\n        refuse(u);\n      }"],
  ['the day\'s cap ignored', 'keyrpc.mjs',
    "if (cu.day + cost > allow) return allow < C.dayCap ? 'pace' : 'day cap';", '/* cap ignored */'],
  ['the lanes\' shares ignored', 'keyrpc.mjs',
    "if (lc && cu[l] + lc > C.share[l] * allow)", 'if (false)'],
  ['the plan\'s log range not learned', 'keyrpc.mjs',
    'if (lim != null) { learn(chain, lim); if (!batch) throw skip(chain, \'range\'); }', '/* not learned */'],
  ['a key added to the lists even without one', 'keyrpc.mjs',
    '  if (!ps.length) return list;', "  if (!ps.length) return Object.freeze([keyedUrl('alchemy', chain, lane), ...list]);"],
  ['the chain\'s head asked of a provider', 'keyrpc.mjs',
    "if (reqs.some((q) => q?.method === 'eth_blockNumber')) return 'head tag';", '/* head from anyone */'],
  ['the day\'s quota (402) not marked', 'keyrpc.mjs',
    'if (quota) { markOut(); throw skip(chain, \'quota out\'); }', 'if (quota) { throw skip(chain, \'quota out\'); }'],
  // follow-ups from diag rpckeys (20 Dec 2026)
  ['no cap on Infura\'s requests in flight', 'keyrpc.mjs',
    "if (inFlight >= C.maxInFlight) return 'busy';", '/* no in-flight cap */'],
  ['a failed request never frees its place in flight', 'keyrpc.mjs',
    '} finally { clearTimeout(t); inFlight--; }', '} finally { clearTimeout(t); if (r) inFlight--; }'],
  ['Infura at its former 200 credits a second', 'keyrpc.mjs',
    'cups: 150, maxInFlight: 5,', 'cups: 200, maxInFlight: 5,'],
  ['eth.blockscout.com\'s RPC back among Ethereum\'s archive nodes', 'chains.mjs',
    "archive: Object.freeze(['https://eth.drpc.org', 'https://rpc.mevblocker.io']),", "archive: Object.freeze(['https://eth.drpc.org', 'https://rpc.mevblocker.io', 'https://eth.blockscout.com/api/eth-rpc']),"],
  ['Base\'s archive reach back at 90 days', 'chains.mjs', 'archiveDays: 365,', 'archiveDays: 90,'],
  ['a node\'s reach ignored (publicnode asked for old state)', 'rpc.mjs',
    'const serves = (u, reqs) => !reach ||', 'const serves = (u, reqs) => true ||'],
  ['a batch ignores a node\'s reach', 'rpc.mjs', '        if (!serves(u, chunk)) continue;\n', ''],
  ['eth_getStorageAt\'s slot read as its block', 'rpc.mjs', 'eth_getStorageAt: 2 }', 'eth_getStorageAt: 1 }'],
];

function copy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-keyrpc-faults-'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'));
  fs.copyFileSync(path.join(ROOT, 'test', 'keyrpc.test.mjs'), path.join(dir, 'test', 'keyrpc.test.mjs'));
  return dir;
}
const run = (dir) => new Promise((resolve) => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME }; // no keys of this process's
  const c = spawn(process.execPath, ['--test', path.join(dir, 'test', 'keyrpc.test.mjs')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { out += d; });
  const t = setTimeout(() => c.kill('SIGKILL'), 240e3);
  c.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
});

test('planted faults in the keyed-RPC code: each fails test/keyrpc.test.mjs; the code as it stands passes', { timeout: 600e3 }, async () => {
  const jobs = [['as it stands', null], ...FAULTS.map((f) => [f[0], f])];
  const res = [];
  for (let i = 0; i < jobs.length; i += 4) {
    res.push(...await Promise.all(jobs.slice(i, i + 4).map(async ([name, f]) => {
      const dir = copy();
      if (f) {
        const file = path.join(dir, 'lib', f[1]), src = fs.readFileSync(file, 'utf8');
        assert.equal(src.split(f[2]).length, 2, `${name}: the text to fault is in ${f[1]} once`);
        fs.writeFileSync(file, src.replace(f[2], f[3]));
      }
      const r = await run(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      return { name, clean: !f, code: r.code, fails: (r.out.match(/^not ok /gm) || []).length, out: r.out };
    })));
  }
  const clean = res.find((r) => r.clean);
  assert.equal(clean.code, 0, `the code as it stands passes:\n${clean.out.slice(-3000)}`);
  for (const r of res.filter((x) => !x.clean)) assert.ok(r.code !== 0 && r.fails > 0, `planted fault caught: ${r.name}`);
});
