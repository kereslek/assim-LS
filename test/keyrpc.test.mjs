// Keyed RPC providers (lib/keyrpc.mjs: Alchemy, Infura) first among the nodes, the public nodes the fallback: the lists with
// and without a key, the meters' guard (the day's cap and its pace, the lanes' shares, throughput, 429 back-off, the plan's
// quota, the plan's eth_getLogs range), the counts carried between processes, and the keys' privacy: a planted key appears in
// no thrown error, answer, line, health, stdout, stderr or sealed log, on a network failure, an error answer or a refusal.
// Made-up keys and a made-up chain (the fetch is a fake; no request leaves the process). test/keyrpc-faults.test.mjs runs this
// file against planted faults in the code and requires each to fail here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PROVIDERS, PROVIDER_ORDER, keyOf, keyState, keyedProviders, inLane, keyedUrl, isKeyedUrl, providerOf, chainOfUrl, laneOf,
  scrubKeys, rangeLimitOf, spanOf, makeMeter, setMeter, KeySkip, probeOnce, keyedLines, keyedHealth,
} from '../lib/keyrpc.mjs';
import { CHAINS, PUBLIC_NODES, nodeLists, nodeServes, nodeReachDays, blockAtTime } from '../lib/chains.mjs';
import { makeRpc, stateBlockOf } from '../lib/rpc.mjs';
import { logsAdaptive } from '../lib/logs-adaptive.mjs';
import { sourceOf } from '../lib/apicount.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LIB = (f) => pathToFileURL(path.join(ROOT, 'lib', f)).href;
// made-up keys, in the form the providers issue
const KEY = Object.freeze({ alchemy: 'PlantedAlchemyKey_0123456789-abcdXYZ', infura: 'plantedinfurakey0123456789abcdef' });
const ENV = Object.freeze({ alchemy: { ALCHEMY_KEY: KEY.alchemy }, infura: { INFURA_KEY: KEY.infura } });
const HOST = (p, c = 'ethereum') => PROVIDERS[p].hosts[c];
const NOON = Date.parse('2026-12-20T12:00:00Z');
const CALL = ['eth_call', [{ to: '0x' + '1'.repeat(40), data: '0x' }, 'latest']];

// The lists as they were before keyed providers existed (lib/chains.mjs at 27d6229): without a key they must stay exactly these,
// but for one change since: eth.blockscout.com's RPC left Ethereum's archive list (20 Dec 2026: diag rpckeys found it serving no
// past state), and stays in its rpcs.
const BEFORE = {
  ethereum: {
    rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io/eth', 'https://rpc.mevblocker.io', 'https://rpc.flashbots.net', 'https://eth.blockscout.com/api/eth-rpc'],
    archive: ['https://eth.drpc.org', 'https://rpc.mevblocker.io'],
  },
  base: {
    rpcs: ['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://mainnet.base.org', 'https://1rpc.io/base'],
    archive: ['https://base.drpc.org', 'https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
  },
};

// A fake network: every public host answers (a made-up chain: a log every 7th block); a provider's host runs
// `handler(body, ctx)` → { status, json } | { status, text } | throws, else answers '0xkeyed' (logs: []). Records each request.
function net(handlers = {}) {
  const seen = [];
  const pubAnswer = (q) => {
    if (q.method === 'eth_blockNumber') return '0x1000';
    if (q.method === 'eth_getLogs') {
      const a = parseInt(q.params[0].fromBlock, 16), b = parseInt(q.params[0].toBlock, 16), out = [];
      for (let n = a; n <= b; n++) if (n % 7 === 0) out.push({ blockNumber: '0x' + n.toString(16), logIndex: '0x0', transactionHash: '0x' + n.toString(16) });
      return out;
    }
    return '0xpublic';
  };
  const keyedAnswer = (q) => ({ jsonrpc: '2.0', id: q.id, result: q.method === 'eth_getLogs' ? [] : '0xkeyed' });
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url)), body = JSON.parse(init.body || 'null');
    seen.push({ host: u.hostname, path: u.pathname, body });
    const p = Object.keys(PROVIDERS).find((x) => Object.values(PROVIDERS[x].hosts).includes(u.hostname));
    if (p) {
      const r = handlers[p] ? await handlers[p](body, { url: String(url) }) : { json: Array.isArray(body) ? body.map(keyedAnswer) : keyedAnswer(body) };
      return new Response(r.text ?? JSON.stringify(r.json), { status: r.status ?? 200 });
    }
    const ans = Array.isArray(body) ? body.map((q) => ({ jsonrpc: '2.0', id: q.id, result: pubAnswer(q) })) : { jsonrpc: '2.0', id: body.id, result: pubAnswer(body) };
    return new Response(JSON.stringify(ans), { status: 200 });
  };
  return { fetch, seen, at: (p) => seen.filter((s) => Object.values(PROVIDERS[p].hosts).includes(s.host)) };
}
// a meter for provider p on the fake network, at a given clock, installed as this process's meter
function install(p, n, { clock = () => NOON, caps = {}, file = null } = {}) {
  globalThis.fetch = n.fetch;
  const m = makeMeter({ provider: p, key: KEY[p], clock, caps, file, onExit: false });
  setMeter(p, m);
  return m;
}
const done = () => { for (const p of PROVIDER_ORDER) setMeter(p, null); };
const has = (x, p) => {
  const s = typeof x === 'string' ? x : util.inspect(x, { depth: 8, showHidden: true }) + JSON.stringify(x ?? null);
  return s.includes(KEY[p]) || /(alchemy\.com|infura\.io)\/(ws\/)?v[0-9]+\//.test(s);
};
const costOf = (p, method) => PROVIDERS[p].cost[method] ?? PROVIDERS[p].costDefault;

test('without a key the node lists are exactly the public nodes of before; with one the provider is first (Alchemy before Infura)', () => {
  for (const id of ['ethereum', 'base']) {
    assert.deepEqual([...nodeLists(id, {}).rpcs], BEFORE[id].rpcs, `${id} rpcs without a key`);
    assert.deepEqual([...nodeLists(id, {}).archive], BEFORE[id].archive, `${id} archive without a key`);
    assert.equal(nodeLists(id, {}).rpcs, PUBLIC_NODES[id].rpcs, 'the very same list');
    assert.deepEqual([...nodeLists(id, { ALCHEMY_KEY: 'short' }).rpcs], BEFORE[id].rpcs, 'a malformed key is no key');
    assert.deepEqual([...nodeLists(id, { INFURA_KEY: 'has a space in it' }).rpcs], BEFORE[id].rpcs);
    for (const p of PROVIDER_ORDER) {
      const L = nodeLists(id, ENV[p]);
      assert.deepEqual([...L.rpcs], [keyedUrl(p, id, 'head'), ...BEFORE[id].rpcs], `${p} first in ${id} rpcs`);
      assert.deepEqual([...L.archive], [keyedUrl(p, id, 'archive'), ...BEFORE[id].archive], `${p} first in ${id} archive`);
      assert.equal(new URL(L.rpcs[0]).hostname, HOST(p, id));
      assert.equal(new URL(L.rpcs[0]).pathname, '/', 'the placeholder holds no path');
      assert.ok(!has(L.rpcs.join(' '), p));
    }
    const both = nodeLists(id, { ...ENV.alchemy, ...ENV.infura });
    assert.deepEqual([...both.rpcs], [keyedUrl('alchemy', id), keyedUrl('infura', id), ...BEFORE[id].rpcs], 'both: Alchemy, then Infura, then the public nodes');
  }
  // this process runs without keys: the scanner's own lists are the public ones
  if (!keyedProviders().length) for (const id of ['ethereum', 'base']) { assert.deepEqual([...CHAINS[id].rpcs], BEFORE[id].rpcs); assert.deepEqual([...CHAINS[id].archive], BEFORE[id].archive); }
  assert.deepEqual(keyedLines({}), [], 'no line without a key');
  assert.equal(keyedHealth({}), null, 'no health without a key');
});

test('placeholders: host and lane only; the lanes move; the key form is checked', () => {
  const u = keyedUrl('infura', 'base', 'archive');
  assert.equal(u, 'https://base-mainnet.infura.io/#archive');
  assert.ok(isKeyedUrl(u) && providerOf(u) === 'infura' && chainOfUrl(u) === 'base' && laneOf(u) === 'archive');
  assert.deepEqual(inLane([keyedUrl('alchemy', 'ethereum', 'head'), 'https://a.test'], 'exact'), ['https://eth-mainnet.g.alchemy.com/#exact', 'https://a.test']);
  assert.equal(isKeyedUrl('https://eth.drpc.org'), false);
  assert.equal(isKeyedUrl('https://evil.test/?h=eth-mainnet.g.alchemy.com'), false);
  assert.equal(keyOf('alchemy', ENV.alchemy), KEY.alchemy);
  assert.equal(keyState('infura', { INFURA_KEY: 'x/y' }), 'malformed');
  assert.equal(keyState('infura', {}), 'none');
  assert.deepEqual(keyedLines({ INFURA_KEY: 'bad key!' }), ['infura: INFURA_KEY is set but not in the form keys are issued in (letters, digits, - and _); not used']);
  // the scan's per-host counts never see a provider (its calls are counted by its own meter)
  assert.equal(sourceOf(`https://${HOST('alchemy')}/v2/${KEY.alchemy}`), null);
  assert.equal(sourceOf(`https://${HOST('infura')}/v3/${KEY.infura}`), null);
});

for (const p of PROVIDER_ORDER) {
  test(`${p}: tried first with the key in the request only; the answer is just another node's; the head never comes from it`, async () => {
    const n = net();
    const m = install(p, n, { caps: { cups: 1e6 } }); // throughput has its own test: here a batch must fit the bucket
    const rpc = makeRpc(nodeLists('ethereum', ENV[p]).rpcs, { maxRefusals: 4 });
    const r = await rpc.callWho(...CALL);
    assert.equal(r.result, '0xkeyed');
    assert.equal(n.seen.length, 1, 'the public nodes were not asked');
    assert.equal(n.seen[0].host, HOST(p));
    assert.equal(n.seen[0].path, `${PROVIDERS[p].path}${KEY[p]}`, 'the key joined the path at the request');
    assert.ok(!has(r.url, p), 'the answering node is named by its placeholder');
    assert.equal(await rpc.call('eth_blockNumber', []), '0x1000');
    assert.equal(n.at(p).length, 1, 'eth_blockNumber went to the public nodes');
    assert.equal(m.stats().ethereum.skip['head tag'], 1);
    // a batch goes as one request and costs its requests (and, Infura, the batch)
    const b = await rpc.batch([{ method: 'eth_call', params: CALL[1] }, { method: 'eth_getBalance', params: ['0x' + '3'.repeat(40), 'latest'] }]);
    assert.deepEqual(b, ['0xkeyed', '0xkeyed']);
    assert.equal(m.spent().day, costOf(p, 'eth_call') * 2 + costOf(p, 'eth_getBalance') + PROVIDERS[p].batchCost);
    assert.match(m.line(), new RegExp(`^${p}: ethereum 3 calls \\(0 getLogs, 0 archive, 0 exact-day\\), 0 rate-limited, 1 fell back \\(head tag 1\\)`));
    done();
  });

  test(`${p}: a 429 falls back to the public nodes in the same call, pauses the provider, and 5 of them switch it off for the process`, async () => {
    let t = NOON;
    const n = net({ [p]: () => ({ status: 429, json: { jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Your app has exceeded its compute units per second capacity' } } }) });
    const m = install(p, n, { clock: () => t });
    const rpc = makeRpc(nodeLists('ethereum', ENV[p]).rpcs, { maxRefusals: 2 });
    assert.equal(await rpc.call(...CALL), '0xpublic', 'answered by a public node');
    assert.equal(n.at(p).length, 1);
    assert.equal(await rpc.call(...CALL), '0xpublic');
    assert.equal(n.at(p).length, 1, 'paused: not asked during the back-off');
    for (let i = 0; i < 8; i++) { t += 61e3; await rpc.call(...CALL); }
    assert.equal(n.at(p).length, 5, 'off for the process after 5 rate limits');
    assert.equal(rpc.live().length, nodeLists('ethereum', ENV[p]).rpcs.length, 'a skip is no refusal: no node dropped');
    assert.equal(m.stats().ethereum.rateLimited, 5);
    assert.match(m.line(), /5 rate-limited, \d+ fell back .*off: rate limited/);
    done();
  });

  test(`${p}: the day's cap, paced through the day, stops it and the public nodes serve`, async () => {
    let t = Date.parse('2026-12-20T00:30:00Z');
    const n = net();
    const m = install(p, n, { clock: () => t, caps: { dayCap: 2400, cups: 1e6 } });
    const rpc = makeRpc(inLane(nodeLists('base', ENV[p]).rpcs, 'exact'), { maxRefusals: 2 });
    const call = () => rpc.call('eth_getBalance', ['0x' + '1'.repeat(40), 'latest']);
    const c = costOf(p, 'eth_getBalance');
    // at 00:30 UTC the allowance is 2.5 h of the day's: 2400 × 2.5/24 = 250
    for (let i = 0; i < 30; i++) assert.ok(['0xkeyed', '0xpublic'].includes(await call()));
    assert.equal(n.at(p).length, Math.floor(250 / c), 'paced');
    assert.ok(m.stats().base.skip.pace > 0);
    t = Date.parse('2026-12-20T23:00:00Z');
    for (let i = 0; i < 200; i++) await call();
    assert.equal(n.at(p).length, Math.floor(2400 / c), 'never past the day\'s cap');
    assert.ok(m.stats().base.skip['day cap'] > 0);
    assert.ok(m.spent().day <= 2400);
    t = Date.parse('2026-12-21T00:30:00Z'); // a new UTC day: the count starts again
    assert.equal(await call(), '0xkeyed');
    done();
  });

  test(`${p}: lanes — the latest and past state's shares can't spend what the exact-day reader needs`, async () => {
    const n = net();
    const m = install(p, n, { clock: () => Date.parse('2026-12-20T23:30:00Z'), caps: { dayCap: 10_000, cups: 1e6 } });
    const lane = (l) => makeRpc([keyedUrl(p, 'ethereum', l), 'https://pub.test'], { maxRefusals: 1e9 });
    const c = costOf(p, 'eth_call');
    for (let i = 0; i < 200; i++) await lane('head').call(...CALL);
    const head = n.at(p).length;
    assert.equal(head, Math.floor(2500 / c), 'the latest state: a quarter of the day');
    for (let i = 0; i < 200; i++) await lane('archive').call(...CALL);
    assert.equal(n.at(p).length - head, Math.floor(3500 / c), 'past state: 35%');
    for (let i = 0; i < 200; i++) await lane('exact').call(...CALL);
    assert.ok(n.at(p).length - head - Math.floor(3500 / c) >= Math.floor(3900 / c), 'the exact-day reader gets the rest');
    assert.ok(m.stats().ethereum.skip['latest-state share'] > 0 && m.stats().ethereum.skip['past-state share'] > 0);
    done();
  });

  test(`${p}: throughput — a request past the second's budget goes to the next node at once`, async () => {
    let t = NOON;
    const n = net();
    const m = install(p, n, { clock: () => t, caps: { cups: 100 } }); // a bucket of 200
    const rpc = makeRpc([keyedUrl(p, 'ethereum', 'exact'), 'https://pub.test'], { maxRefusals: 1e9 });
    for (let i = 0; i < 30; i++) await rpc.call('eth_getCode', ['0x' + '1'.repeat(40), 'latest']);
    assert.equal(n.at(p).length, Math.floor(200 / costOf(p, 'eth_getCode')));
    assert.ok(m.stats().ethereum.skip.throttle > 0);
    t += 5000;
    assert.equal(await rpc.call('eth_getCode', ['0x' + '1'.repeat(40), 'latest']), '0xkeyed', 'refilled');
    done();
  });
}

test('alchemy: the free plan\'s eth_getLogs range is learned from its refusal; wider reads go to the public nodes, narrower to Alchemy', async () => {
  const FREE = 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x100, 0x109]. Upgrade to PAYG for expanded block range.';
  const n = net({ alchemy: (body) => (spanOf(body) > 10 ? { status: 400, json: { jsonrpc: '2.0', id: 1, error: { code: -32600, message: FREE } } } : { json: { jsonrpc: '2.0', id: 1, result: [] } }) });
  const m = install('alchemy', n);
  const rpc = makeRpc(nodeLists('ethereum', ENV.alchemy).rpcs, { maxRefusals: 1000 });
  const r = await logsAdaptive(rpc, { address: '0x' + '1'.repeat(40) }, 7, 3006, { step: 1000, maxStep: 1000, minStep: 25 });
  assert.equal(r.length, Math.floor(3006 / 7), 'a complete read through the public nodes');
  assert.equal(n.at('alchemy').length, 1, 'Alchemy asked once: the refusal taught the limit');
  assert.equal(m.span('ethereum'), 10);
  assert.ok(m.stats().ethereum.skip.range >= 3);
  assert.match(m.line(), /getLogs range ethereum ≤ 10 blocks/);
  assert.deepEqual(await rpc.call('eth_getLogs', [{ fromBlock: '0x10', toBlock: '0x19' }]), [], 'a 10-block read goes to Alchemy');
  assert.equal(n.at('alchemy').length, 2);
  assert.equal(rangeLimitOf(FREE), 10);
  assert.equal(rangeLimitOf('Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range and no limit on the response size'), null, 'a response-size refusal is no plan limit');
  assert.equal(rangeLimitOf('Under the Free tier plan, you can make eth_getLogs requests with up to a 2K block range.'), 2000);
  assert.equal(rangeLimitOf('Your plan allows eth_getLogs; this block range should work: [0x10, 0x1f]'), 16);
  assert.equal(rangeLimitOf('query returned more than 10000 results. Try with this block range [0x0, 0x1f3].'), null, 'a result cap is no plan limit');
  done();
});

test('a plan that allows the reader\'s chunks keeps them on the provider; a result cap (Infura\'s 10,000 logs) halves the chunk, never a learned limit', async () => {
  let n = net({ alchemy: (body) => (spanOf(body) > 2000 ? { status: 400, json: { jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'Your plan allows eth_getLogs requests with up to a 2,000 block range. Upgrade for more.' } } } : { json: { jsonrpc: '2.0', id: 1, result: [] } }) });
  let m = install('alchemy', n);
  let rpc = makeRpc(nodeLists('ethereum', ENV.alchemy).rpcs, { maxRefusals: 1000 });
  await rpc.call('eth_getLogs', [{ fromBlock: '0x0', toBlock: '0x1387' }]); // 5,000 blocks: refused, learned
  assert.equal(m.span('ethereum'), 2000);
  const before = n.at('alchemy').length;
  await logsAdaptive(rpc, {}, 0, 2999, { step: 1000, maxStep: 1000 });
  assert.equal(n.at('alchemy').length - before, 3, 'every 1,000-block chunk read by Alchemy');
  done();
  n = net({ infura: (body) => (spanOf(body) > 500 ? { json: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results. Try with this block range [0x0, 0x1f3].', data: { from: '0x0', to: '0x3e7', limit: 10000 } } } } : { json: { jsonrpc: '2.0', id: 1, result: [] } }) });
  m = install('infura', n, { caps: { cups: 1e6 } });
  rpc = makeRpc([keyedUrl('infura', 'ethereum', 'exact')], { maxRefusals: 1000 });
  const r = await logsAdaptive(rpc, {}, 0, 999, { step: 1000, maxStep: 1000, minStep: 25 });
  assert.deepEqual(r, [], 'read in halves');
  assert.equal(m.span('ethereum'), null, 'no plan limit learned from a result cap');
  assert.equal(n.at('infura').length, 3, 'the 1,000-block chunk refused, then its two halves');
  done();
});

test('infura: its day\'s quota spent (HTTP 402) marks the UTC day out, carried in the file; it clears on the next day', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-keyrpc-'));
  const file = path.join(dir, 'keyrpc-infura.json');
  let t = NOON;
  const n = net({ infura: () => ({ status: 402, json: { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'daily request count exceeded, request rate limited' } } }) });
  let m = install('infura', n, { clock: () => t, file });
  const rpc = makeRpc(nodeLists('base', ENV.infura).rpcs, { maxRefusals: 2 });
  assert.equal(await rpc.call(...CALL), '0xpublic');
  assert.equal(m.out(), '2026-12-20');
  assert.equal(m.stats().base.rateLimited, 0, 'the quota is not a per-second limit');
  m = install('infura', n, { clock: () => t, file }); // the next process of the day
  await rpc.call(...CALL);
  assert.equal(n.at('infura').length, 1, 'not asked again that day');
  assert.match(m.line(), /quota out/);
  t = Date.parse('2026-12-21T00:10:00Z');
  m = install('infura', n, { clock: () => t, file });
  assert.equal(m.out(), null, 'a new day');
  await rpc.call(...CALL);
  assert.equal(n.at('infura').length, 2);
  done();
});

test('alchemy: the month\'s capacity named in a refusal marks the month out; a per-second refusal does not', async () => {
  let t = NOON;
  const n = net({ alchemy: () => ({ status: 429, json: { jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Monthly capacity limit exceeded. Visit the dashboard to upgrade your scaling policy.' } } }) });
  const m = install('alchemy', n, { clock: () => t });
  const rpc = makeRpc(nodeLists('ethereum', ENV.alchemy).rpcs, { maxRefusals: 2 });
  await rpc.call(...CALL);
  assert.equal(m.out(), '2026-12');
  t = Date.parse('2026-12-28T00:00:00Z');
  await rpc.call(...CALL);
  assert.equal(n.at('alchemy').length, 1, 'out for the month');
  t = Date.parse('2027-01-01T03:00:00Z');
  assert.equal(m.out(), null, 'cleared on the 1st');
  done();
});

test('a refused key (401/403) switches that chain off for the process; another chain still asks', async () => {
  const n = net({ infura: (body, { url }) => (url.includes('//mainnet.infura.io') ? { status: 401, text: 'invalid project id' } : { json: { jsonrpc: '2.0', id: 1, result: '0xkeyed' } }) });
  const m = install('infura', n);
  const e = makeRpc(nodeLists('ethereum', ENV.infura).rpcs, { maxRefusals: 2 }), b = makeRpc(nodeLists('base', ENV.infura).rpcs, { maxRefusals: 2 });
  for (let i = 0; i < 3; i++) assert.equal(await e.call(...CALL), '0xpublic');
  assert.equal(n.at('infura').length, 1);
  assert.equal(await b.call(...CALL), '0xkeyed');
  assert.equal(m.stats().ethereum.skip['key refused'], 3);
  done();
});

test('the day\'s spend travels: the file between processes, live.json\'s health between loop jobs (the larger count of today wins)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-keyrpc-'));
  const file = path.join(dir, 'keyrpc-alchemy.json');
  const n = net();
  let m = install('alchemy', n, { file, caps: { cups: 1e6 } });
  const rpc = makeRpc([keyedUrl('alchemy', 'base', 'exact')], { maxRefusals: 9 });
  for (let i = 0; i < 4; i++) await rpc.call(...CALL);
  m.save();
  const h = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(h.cu.day, 4 * 26);
  assert.ok(!has(fs.readFileSync(file, 'utf8'), 'alchemy'), 'no key in the file');
  m = install('alchemy', n, { file });
  assert.equal(m.spent().day, 104, 'the next process starts from the file');
  m.seed({ day: '2026-12-20', month: '2026-12', cu: { day: 5000, month: 9000, head: 10, archive: 0 } });
  assert.equal(m.spent().day, 5000, 'a larger count of today (an earlier loop job) wins');
  m.seed({ day: '2026-12-19', month: '2026-12', cu: { day: 99999, month: 9000 } });
  assert.equal(m.spent().day, 5000, 'another day\'s count is not today\'s');
  assert.deepEqual(Object.keys(m.health()).sort(), ['cap', 'cu', 'day', 'month', 'out', 'span']);
  done();
});

// ---- the keys' privacy ---------------------------------------------------------------------------------------------------

// every way an answer or a failure can carry the URL or the key back
const ECHO = (p) => {
  const url = () => `https://${HOST(p)}${PROVIDERS[p].path}${KEY[p]}`;
  return [
    ['network failure, the URL in the cause', () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ECONNREFUSED ${url()}`), { code: 'ECONNREFUSED' }) }); }],
    ['a parser error with the URL', () => { throw new TypeError(`Failed to parse URL from ${url()}`); }],
    ['a timeout', () => { const e = new Error(`The operation was aborted: ${url()}`); e.name = 'AbortError'; throw e; }],
    ['HTTP 500 echoing the key', () => ({ status: 500, text: `upstream error for key ${KEY[p]} at ${url()}` })],
    ['an error answer with the URL', () => ({ json: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: `bad request for ${url()}`, data: { url: url(), key: KEY[p] } } } })],
    ['a 429 echoing the key', () => ({ status: 429, text: `too many requests for ${KEY[p]}` })],
    ['HTTP 400 non-JSON with the URL', () => ({ status: 400, text: `<html>${url()}</html>` })],
  ];
};

for (const p of PROVIDER_ORDER) {
  test(`${p}: a planted key reaches no thrown error, answer, line, health or stat — network failures, error answers, refusals`, async () => {
    for (const [name, fail] of ECHO(p)) {
      const n = net({ [p]: fail });
      const m = install(p, n, { caps: { backoffMs: 0 } });
      let err = null, ans = null;
      try { ans = await m.post(keyedUrl(p, 'ethereum', 'exact'), { jsonrpc: '2.0', id: 1, method: 'eth_call', params: CALL[1] }); } catch (e) { err = e; }
      assert.ok(n.seen.some((s) => s.path.endsWith(KEY[p])), `${name}: the request carried the key`);
      if (err) {
        for (const x of [err.message, err.stack, String(err), util.inspect(err, { depth: 8, showHidden: true }), JSON.stringify(err), err.body ?? '', err.cause ? util.inspect(err.cause) : '']) assert.ok(!has(x, p), `${name}: the thrown error carries no key or URL path`);
        assert.equal(err.cause, undefined, `${name}: the request's own error is not kept`);
        assert.ok(err instanceof KeySkip || /^(alchemy|infura) ethereum: [A-Za-z0-9_ ]+$/.test(err.message), `${name}: ${err.message}`);
      }
      if (ans) assert.ok(!has(ans, p), `${name}: the answer carries no key or URL path`);
      // and through makeRpc, with the public nodes behind: answered, nothing of the key anywhere
      const rpc = makeRpc(nodeLists('ethereum', ENV[p]).rpcs, { maxRefusals: 2 });
      const r = await rpc.callWho(...CALL);
      assert.equal(r.result, '0xpublic', `${name}: the public nodes answered`);
      for (const x of [r, m.line(), m.health(), m.stats(), keyedHealth(ENV[p]), keyedLines(ENV[p])]) assert.ok(!has(x, p), `${name}: no key in the counts`);
      done();
    }
  });
}

test('scrubKeys: the keys and every provider URL\'s path go; the host stays', () => {
  const t = `x https://eth-mainnet.g.alchemy.com/v2/${KEY.alchemy}?a=1 y wss://base-mainnet.infura.io/ws/v3/${KEY.infura} z mainnet.infura.io/v3/abcdef012345 k=${KEY.alchemy}`;
  assert.equal(scrubKeys(t, [KEY.alchemy, KEY.infura]), 'x eth-mainnet.g.alchemy.com y base-mainnet.infura.io z mainnet.infura.io k=[key]');
  assert.equal(scrubKeys('https://eth.drpc.org and /v2/prices/ETH-USD', []), 'https://eth.drpc.org and /v2/prices/ETH-USD', 'other URLs untouched');
});

test('probeOnce (the probe\'s raw request) returns no key on any failure', async () => {
  for (const p of PROVIDER_ORDER) {
    for (const [name, fail] of ECHO(p)) {
      globalThis.fetch = net({ [p]: fail }).fetch;
      const r = await probeOnce(p, 'base', { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }, { key: KEY[p] });
      assert.ok(!has(r, p), `${p} ${name}`);
    }
  }
  assert.equal((await probeOnce('alchemy', 'base', {}, { key: null })).why, 'no key');
});

// A process as the scanner runs (both keys in its environment, the sealed log installed or not, errors printed as a careless
// reader would, an uncaught error at the end): stdout, stderr, the sealed log and the counts' files never hold a key.
test('a whole process with both keys: stdout, stderr, the sealed log and the counts\' files hold no key, whatever fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-keyrpc-'));
  const script = path.join(dir, 'proc.mjs'), sealed = path.join(dir, 'log.json');
  fs.writeFileSync(script, `
    const { makeRpc } = await import(${JSON.stringify(LIB('rpc.mjs'))});
    const { nodeLists } = await import(${JSON.stringify(LIB('chains.mjs'))});
    const { meter, keyedLines, keyedHealth } = await import(${JSON.stringify(LIB('keyrpc.mjs'))});
    const { quietLogs } = await import(${JSON.stringify(LIB('quietlogs.mjs'))});
    let k = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url), keyed = /alchemy|infura/.test(u), i = k++;
      if (keyed && i % 4 === 0) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED ' + u) });
      if (keyed && i % 4 === 1) return new Response('echo ' + u, { status: 500 });
      if (keyed && i % 4 === 2) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'for ' + u } }), { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x01' }), { status: 200 });
    };
    if (process.argv[2] === 'sealed') quietLogs((s) => s, ${JSON.stringify(sealed)});
    for (const chain of ['ethereum', 'base']) {
      const rpc = makeRpc(nodeLists(chain).rpcs, { maxRefusals: 3 });
      for (let i = 0; i < 12; i++) console.log('answer', await rpc.call('eth_call', [{ to: '0x' + '1'.repeat(40), data: '0x' }, 'latest']));
      for (const [i, p] of ['alchemy', 'infura'].entries()) {
        try { await meter(p).post(nodeLists(chain).rpcs[i], { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [] }); } catch (e) { console.error(e); console.log(String(e), e.stack); }
      }
    }
    for (const l of keyedLines()) console.log(l);
    console.log(JSON.stringify(keyedHealth()));
    throw new Error('the end, uncaught');
  `);
  for (const mode of ['plain', 'sealed']) {
    const r = spawnSync(process.execPath, [script, mode], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...ENV.alchemy, ...ENV.infura } });
    const cache = path.join(dir, 'out', 'cache');
    const files = fs.existsSync(cache) ? fs.readdirSync(cache).map((f) => fs.readFileSync(path.join(cache, f), 'utf8')).join('\n') : '';
    const all = r.stdout + r.stderr + (fs.existsSync(sealed) ? fs.readFileSync(sealed, 'utf8') : '') + files;
    assert.ok(/alchemy: ethereum \d+ calls/.test(all) && /infura: ethereum \d+ calls/.test(all), `${mode}: both lines printed\n${r.stdout.slice(0, 1500)}\n${r.stderr.slice(0, 1500)}`);
    assert.ok(/"cu":\{"day":\d+/.test(files), `${mode}: the counts' files written`);
    for (const p of PROVIDER_ORDER) assert.ok(!has(all, p), `${mode}: no ${p} key in stdout, stderr, the sealed log or the counts' files`);
    if (mode === 'sealed') assert.ok(fs.readFileSync(sealed, 'utf8').includes('the end, uncaught'), 'the sealed log holds the run');
  }
});

// ---- follow-ups from diag rpckeys (run 50677426446, 20 Dec 2026) -------------------------------------------------------

test('infura: at most 5 requests in flight (its free plan refuses past about 6-7 at once); the rest go to the next node at once, and the count frees on every answer or failure', async () => {
  assert.equal(PROVIDERS.infura.maxInFlight, 5);
  let open = 0, most = 0, release, fail = false;
  const gate = new Promise((r) => { release = r; });
  const n = net({ infura: async (body) => {
    open++; most = Math.max(most, open);
    await gate;
    open--;
    if (fail) throw new TypeError('fetch failed');
    return { json: { jsonrpc: '2.0', id: body.id, result: '0xkeyed' } };
  } });
  const m = install('infura', n, { caps: { cups: 1e6 } }); // the throughput budget out of the way: the in-flight cap alone
  const rpc = makeRpc([keyedUrl('infura', 'ethereum', 'head'), 'https://pub.test'], { maxRefusals: 1e9 });
  const calls = Array.from({ length: 12 }, () => rpc.call(...CALL));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(m.inFlight(), 5, 'five sent and waiting');
  release();
  const got = await Promise.all(calls);
  assert.equal(most, 5, `at most 5 at once at Infura (${most})`);
  assert.equal(got.filter((x) => x === '0xkeyed').length, 5);
  assert.equal(got.filter((x) => x === '0xpublic').length, 7, 'the rest answered by the next node, none lost');
  assert.equal(m.stats().ethereum.skip.busy, 7);
  assert.equal(m.inFlight(), 0, 'every answer freed its place');
  // a failed request frees its place too
  fail = true;
  await Promise.all(Array.from({ length: 3 }, () => rpc.call(...CALL)));
  assert.equal(m.inFlight(), 0, 'every failure freed its place');
  fail = false;
  assert.equal(await rpc.call(...CALL), '0xkeyed', 'Infura asked again once a place is free');
  // Alchemy has no such cap (not measured): its throughput budget alone
  assert.equal(PROVIDERS.alchemy.maxInFlight, Infinity);
  done();
});

test('infura: 150 credits a second on average (was 200: 7 rate limits in a real pass), 2 s of it at once', async () => {
  assert.equal(PROVIDERS.infura.cups, 150);
  let t = NOON;
  const n = net();
  const m = install('infura', n, { clock: () => t });
  const rpc = makeRpc([keyedUrl('infura', 'ethereum', 'exact'), 'https://pub.test'], { maxRefusals: 1e9 });
  // one eth_call (80 credits) every 100 ms for 20 s: 300 at once, then 150 a second
  for (let i = 0; i < 200; i++, t += 100) await rpc.call(...CALL);
  const sent = n.at('infura').length * costOf('infura', 'eth_call');
  assert.ok(sent <= 150 * 20 + 300, `${sent} credits in 20 s`);
  assert.ok(sent >= 150 * 20 - 160, `the budget used, not starved (${sent})`);
  assert.ok(m.stats().ethereum.skip.throttle > 0);
  done();
});

test('Ethereum\'s archive nodes: eth.blockscout.com\'s RPC is gone from the list (no past state, diag 20 Dec 2026); it stays for the latest state, and Blockscout\'s API for the pool list', () => {
  const BS = 'https://eth.blockscout.com/api/eth-rpc';
  assert.ok(!PUBLIC_NODES.ethereum.archive.includes(BS));
  for (const env of [{}, ENV.infura, ENV.alchemy]) assert.ok(!nodeLists('ethereum', env).archive.includes(BS), 'with or without a key');
  assert.ok(PUBLIC_NODES.ethereum.rpcs.includes(BS), 'still a node for the latest state');
  assert.deepEqual([...PUBLIC_NODES.ethereum.archive], ['https://eth.drpc.org', 'https://rpc.mevblocker.io']);
  assert.equal(CHAINS.ethereum.blockscout, 'https://eth.blockscout.com/api');
  // the scripts (absent from test/keyrpc-faults.test.mjs's copy of lib/ alone)
  if (!fs.existsSync(path.join(ROOT, 'scripts', 'pools.mjs'))) return;
  const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  assert.match(src('scripts/pools.mjs'), /pageLogs\(getJson, \{ base: 'https:\/\/eth\.blockscout\.com\/api', address: C\.v3Factory/, 'the pool list still pages the creation events from Blockscout\'s API');
  // the scripts' own archive lists say the same
  assert.ok(!/const ARCHIVE = \[[^\]]*blockscout/.test(src('scripts/backtest.mjs')));
  assert.ok(!/const arch = makeRpc\(\[[^\]]*blockscout/.test(src('scripts/diag.mjs')));
});

test('Base: the archive reach is a year (365 days, was 90), and base-rpc.publicnode.com (30 days) is never asked for older state', async () => {
  assert.equal(CHAINS.base.archiveDays, 365);
  const PN = 'https://base-rpc.publicnode.com', DR = 'https://base.drpc.org', MB = 'https://mainnet.base.org';
  assert.equal(nodeReachDays(PN), 30);
  for (const u of [DR, MB, ...PUBLIC_NODES.ethereum.archive]) assert.equal(nodeReachDays(u), null);
  const now = Date.now(), at = (d) => blockAtTime(CHAINS.base, Math.floor(now / 1000) - d * 86400);
  assert.equal(nodeServes(PN, at(29), now), true);
  assert.equal(nodeServes(PN, at(31), now), false);
  assert.equal(nodeServes(PN, at(365), now), false);
  for (const u of [DR, MB]) assert.equal(nodeServes(u, at(365), now), true);
  assert.equal(nodeServes(PN, null, now), true, 'a tag (latest) or a hash: any node');
  // the block a state read asks for, per method
  assert.equal(stateBlockOf('eth_call', [{ to: '0x1' }, '0x10']), 16);
  assert.equal(stateBlockOf('eth_getStorageAt', ['0x1', '0x5', '0x20']), 32, 'the block, not the slot');
  assert.equal(stateBlockOf('eth_getBalance', ['0x1', { blockNumber: '0x30' }]), 48);
  assert.equal(stateBlockOf('eth_call', [{ to: '0x1' }, 'latest']), null);
  assert.equal(stateBlockOf('eth_getBlockByNumber', ['0x10', false]), null, 'a header is no state read: any node');
  // the archive list with Infura first: an old read that Infura, drpc and mainnet.base.org all fail never reaches publicnode;
  // a recent one does
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const h = new URL(String(url)).hostname, body = JSON.parse(init.body);
    seen.push(h);
    if (h !== 'base-rpc.publicnode.com') return new Response('{}', { status: 500 });
    const ans = (q) => ({ jsonrpc: '2.0', id: q.id, result: '0xpublic' });
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(ans) : ans(body)), { status: 200 });
  };
  const m = makeMeter({ provider: 'infura', key: KEY.infura, clock: () => now, caps: { cups: 1e6 }, onExit: false });
  setMeter('infura', m);
  const list = nodeLists('base', ENV.infura).archive;
  assert.deepEqual([...list], [keyedUrl('infura', 'base', 'archive'), DR, MB, PN]);
  const rpc = makeRpc(list, { maxRefusals: 1e9 }), hex = (b) => '0x' + b.toString(16), q = (d) => [{ to: '0x' + '1'.repeat(40), data: '0x' }, hex(at(d))];
  assert.equal(await rpc.call('eth_call', q(200)), null, '200 days back: unread, never publicnode\'s answer');
  assert.deepEqual(seen, ['base-mainnet.infura.io', 'base.drpc.org', 'mainnet.base.org']);
  seen.length = 0;
  assert.deepEqual(await rpc.batch([{ method: 'eth_call', params: q(10) }, { method: 'eth_call', params: q(100) }], { retryEach: false }), [null, null], 'a batch with one old read skips publicnode');
  assert.ok(!seen.includes('base-rpc.publicnode.com'));
  seen.length = 0;
  assert.equal(await rpc.call('eth_call', q(10)), '0xpublic', '10 days back: publicnode serves it');
  assert.ok(seen.includes('base-rpc.publicnode.com'));
  // a probe measuring each node's reach turns the gate off
  seen.length = 0;
  assert.equal(await makeRpc([PN], { reach: false }).call('eth_call', q(200)), '0xpublic');
  assert.deepEqual(seen, ['base-rpc.publicnode.com']);
  done();
});
