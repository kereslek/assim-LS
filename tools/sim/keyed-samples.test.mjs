import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHAINS, blockAtTime } from '../../lib/chains.mjs';
import { SWAP_TOPICS } from '../../lib/swaps.mjs';
import { foldSample, writeGz } from './discover.mjs';
import { EXAM_FROM, FIRST, ExamLocked } from './period.mjs';
import { COST, node, pack, put, readAll, sample, take, times, unpack } from './keyed-samples.mjs';

const w = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0'), swap = (block, i) => ({ address: '0x' + String(i % 7).repeat(40), topics: [SWAP_TOPICS.v3, '0x' + w(1), '0x' + w(2)], data: '0x' + w(1000 + i) + w(-900) + w(2n ** 96n) + w(5) + w(1), blockNumber: '0x' + block.toString(16), logIndex: '0x' + i.toString(16), transactionHash: '0x' + w(block * 1000 + i) });
const chainLogs = (a, b, per) => { const o = []; for (let x = a; x <= b; x++) for (let i = 0; i < per; i++) o.push(swap(x, i)); return o; };
// a made-up node: `per` swaps a block, at most `most` an answer, every `busy`th request refused
const fake = ({ per = 3, most = Infinity, busy = 0, seen = [] } = {}) => { let n = 0; return async (url, o) => { const p = JSON.parse(o.body).params[0], a = parseInt(p.fromBlock, 16), b = parseInt(p.toBlock, 16); seen.push([String(url), a, b]); if (busy && ++n % busy === 0) return new Response('{"error":{"code":-32005,"message":"rate"}}', { status: 429 }); const l = chainLogs(a, b, per); return Response.json(l.length > most ? { error: { code: -32005, message: 'query returned more than 10000 results' } } : { result: l }); }; };
const quick = { most: 5, gap: 0, wait: () => new Promise((r) => setImmediate(r)), rest: 0 };

test('the times: every two hours from the first day, the check inside the months read here, never the exam', () => {
  const { out, twice } = times({ count: 5, check: 20 }); assert.deepEqual(out, [0, 1, 2, 3, 4].map((i) => FIRST + i * 7200)); assert.equal(twice.length, 20); assert.equal(new Set(twice).size, 20); assert.ok(twice.every((t) => t < EXAM_FROM && (t - FIRST) % 7200 === 0));
  assert.ok(times({ first: EXAM_FROM - 7200, count: 50 }).out.every((t) => t < EXAM_FROM));
});
test('a sample is the container\'s own: the same blocks, the same fold; a cut-off answer is read in halves; an unread or wrong stretch is no sample', async () => {
  const t = FIRST + 7200 * 9, b = blockAtTime(CHAINS.base, t), want = { t, block: b, logs: 300, pools: foldSample(chainLogs(b - 99, b, 3)) };
  for (const o of [{}, { most: 80 }, { busy: 3 }, { most: 80, busy: 2 }]) assert.deepEqual(await sample(t, node('https://x', { ...quick, fetchFn: fake(o) }).ask), want, JSON.stringify(o));
  assert.deepEqual(await sample(t, node('https://x', { ...quick, fetchFn: fake() }).ask, { parts: 3 }), want);
  const cut = async (u, o) => { const r = await fake({ per: 150 })(u, o); const j = await r.json(); return Response.json({ result: j.result.slice(0, 10_000) }); }; // planted: cut at 10,000 without a word
  assert.equal((await sample(t, node('https://x', { ...quick, fetchFn: cut }).ask)).logs, 15_000);
  assert.equal(await sample(t, node('https://x', { ...quick, fetchFn: async () => Response.json({ result: [] }) }).ask), null, 'empty is not read'); assert.equal(await sample(t, node('https://x', { ...quick, tries: 2, fetchFn: async () => { throw new Error('x'); } }).ask), null);
  assert.equal(await sample(t, node('https://x', { ...quick, fetchFn: async () => Response.json({ result: chainLogs(b + 5, b + 6, 1) }) }).ask), null, 'other blocks');
  await assert.rejects(sample(EXAM_FROM + 7200, async () => ({ logs: [] })), ExamLocked);
});
test('the limits: credits, time and a refused key each stop the reading; two nodes never read the same sample', async () => {
  const list = times({ count: 40 }).out, a = node('https://k', { ...quick, cost: COST, max: COST * 10, fetchFn: fake() }), got = await readAll({ list, keyed: a }); assert.equal(a.s.off, 'credits'); assert.equal(a.s.credits, COST * 10); assert.equal(got.size, 10);
  const late = node('https://k', { ...quick, deadline: Date.now() - 1, fetchFn: fake() }); assert.equal((await readAll({ list, keyed: late })).size, 0); assert.equal(late.s.requests, 0);
  const no = node('https://k', { ...quick, fetchFn: async () => new Response('{}', { status: 401 }) }); await readAll({ list, keyed: no }); assert.equal(no.s.off, 'refused 401'); assert.ok(no.s.requests <= 5);
  const seen = [], k = node('https://k', { ...quick, fetchFn: fake({ seen }) }), f = node('https://f', { ...quick, most: 1, fetchFn: fake({ seen }) }), both = await readAll({ list, keyed: k, free: f }); assert.equal(both.size, 40); assert.equal(seen.length, 40); assert.ok(f.s.requests > 0);
});
test('the part: a SQLite file, signed upload with its hash, taken only when the check agrees', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-')), T = times({ count: 30 }).out, S = []; for (const t of T) S.push(await sample(t, node('https://x', { ...quick, fetchFn: fake() }).ask)); const body = await pack(S, path.join(d, 'p.sqlite')); assert.deepEqual(await unpack(body, path.join(d, 'q.sqlite')), S);
  let req; const st = await put('run-samples-20261226-01.sqlite.gz', body, { endpoint: 'https://acc.example', accessKeyId: 'ID', secretAccessKey: 'SECRET' }, { fetchFn: async (u, o) => { req = [String(u), o]; return new Response('', { status: 200 }); }, now: new Date('2026-12-26T10:00:00Z') }); assert.equal(st, 200);
  assert.equal(req[0], 'https://acc.example/assim-ls-sim/parts/run-samples-20261226-01.sqlite.gz'); assert.match(req[1].headers['x-amz-meta-sha256'], /^[0-9a-f]{64}$/); assert.equal(req[1].headers['if-none-match'], '*'); assert.ok(!JSON.stringify(req[1].headers).includes('SECRET')); await assert.rejects(put('other.gz', body, {}));
  const parts = path.join(d, 'parts'), data = path.join(d, 'data'); fs.mkdirSync(parts); fs.writeFileSync(path.join(parts, 'run-samples-20261226-01.sqlite.gz'), body); const have = (n, f = (x) => x) => { fs.rmSync(data, { recursive: true, force: true }); for (const x of S.slice(0, n)) writeGz(path.join(data, 'discover', 'base', `${x.t}.json.gz`), f(x)); }, log = () => {};
  have(20); assert.deepEqual(await take(parts, data, { log }), { same: 20, other: 0, kept: 10 }); have(20, (x) => (x.t === T[3] ? { ...x, logs: 299 } : x)); assert.equal((await take(parts, data, { log })).kept, 0, 'one figure off: nothing is taken'); have(3); assert.equal((await take(parts, data, { log })).kept, 0, 'too few to compare'); fs.rmSync(d, { recursive: true });
});
test('the job says nothing secret, also when the network fails', () => {
  const key = 'ab'.repeat(16), r = spawnSync(process.execPath, [fileURLToPath(new URL('./keyed-samples.mjs', import.meta.url)), 'read'], { encoding: 'utf8', env: { PATH: process.env.PATH, INFURA_KEY: key, CF_ACCOUNT_ID: 'cd'.repeat(16), CF_API_TOKEN: 'tok-planted-123', COUNT: '3', CHECK: '2', SECONDS: '3', HTTPS_PROXY: 'http://127.0.0.1:9', NODE_USE_ENV_PROXY: '1' }, timeout: 40_000 }), all = r.stdout + r.stderr; assert.equal(r.status, 1); for (const s of [key, 'cd'.repeat(16), 'tok-planted-123']) assert.ok(!all.includes(s));
  const y = fs.readFileSync(new URL('../../.github/workflows/sim-samples.yml', import.meta.url), 'utf8'); assert.ok(/^on:\n {2}workflow_dispatch:/m.test(y) && !/schedule:|push:|pull_request/.test(y)); assert.match(y, /timeout-minutes: 15/);
});
