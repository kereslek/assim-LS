// The v3 factory's creation events kept between pool-list rebuilds (lib/evcache.mjs), with made-up logs, a fake
// pager and fake RPC ranges: a warm read equals a full read, the overlap drops a reorged event and never doubles
// one, a corrupt file means the full read, the time cap keeps what was read and the next read goes on from there,
// and a failed read never shrinks the record. Plus the pager's own budget (lib/logs.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCreations, readCreations, saveCreations } from '../lib/evcache.mjs';
import { pageLogs } from '../lib/logs.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { TOPICS, decodePoolCreated } from '../lib/pools.mjs';

const FACTORY = '0x' + '1f'.repeat(20), FROM = 1000, STEP = 100, CHUNKS = 5;
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const addr = (n) => '0x' + BigInt(n).toString(16).padStart(40, '0');
// a made-up PoolCreated log: pool n at block b, Blockscout-style time when asked
const mkLog = (n, b, { time = false } = {}) => ({
  address: FACTORY, blockNumber: '0x' + b.toString(16), transactionHash: '0x' + word(n), logIndex: '0x0',
  topics: [TOPICS.poolCreated, '0x' + word(0xa000 + n), '0x' + word(0xb000 + n), '0x' + word(3000)],
  data: '0x' + word(60) + word(0xc000 + n), ...(time ? { timeStamp: '0x' + (1_600_000_000 + b * 12).toString(16) } : {}),
});
// a chain of logs: about one pool every 7 blocks
const chain = (head) => { const out = []; for (let b = FROM, n = 1; b <= head; b += 7, n++) out.push({ n, b }); return out; };
function fakes(logs, { failRpc = () => false, pagerStopsAt = null, clock = null, rangeCostMs = 0 } = {}) {
  const st = { rpcBlocks: 0, rpcCalls: 0, pages: 0 };
  const rpcRange = async (a, b) => {
    st.rpcCalls++;
    if (clock) clock.t += rangeCostMs;
    if (failRpc(a, b)) return null;
    st.rpcBlocks += b - a + 1;
    return logs.filter((l) => l.b >= a && l.b <= b).map((l) => mkLog(l.n, l.b));
  };
  const getJson = async (url) => {
    st.pages++;
    const q = new URL(url).searchParams, from = +q.get('fromBlock'), to = +q.get('toBlock'), n = +q.get('offset');
    if (pagerStopsAt != null && from >= pagerStopsAt) return { status: '0', message: 'NOTOK', result: 'made-up refusal' };
    const rows = logs.filter((l) => l.b >= from && l.b <= to).slice(0, n).map((l) => mkLog(l.n, l.b, { time: true }));
    return rows.length ? { status: '1', result: rows } : { status: '0', message: 'No logs found', result: [] };
  };
  const pages = (budget) => (a, b) => pageLogs(getJson, { base: 'https://made-up/api', address: FACTORY, fromBlock: a, toBlock: b, pageSize: 10, spacingMs: 0, tries: 1, budget });
  return { st, rpcRange, pages };
}
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lps-evc-')), 'cache', 'v3-created-made-up.json');
const meta = { chain: 'made-up', address: FACTORY, fromBlock: FROM };
const saver = (file) => (r) => saveCreations(file, { ...meta, ...r });
const ids = (r) => r.events.map((e) => `${e.id}@${e.block}`).join(',');
const run = (f, { file = null, cache = null, head, budget, usePages = true } = {}) => readCreations({
  cache, fromBlock: FROM, head, overlap: 20, step: STEP, chunks: CHUNKS, budget, decode: decodePoolCreated,
  pages: usePages ? f.pages(budget) : null, rpcRange: f.rpcRange, save: file ? saver(file) : null,
});

test('a warm read (kept record + the new blocks) equals a full read and reads only the new blocks', async () => {
  const file = tmpFile();
  const H1 = 5000, H2 = 5400;
  const first = await run(fakes(chain(H1)), { file, head: H1 });
  assert.equal(first.complete, true);
  assert.equal(first.events.length, chain(H1).length);
  const { rec, why } = loadCreations(file, meta);
  assert.equal(why, null);
  assert.equal(rec.to, H1);
  const f = fakes(chain(H2));
  const warm = await run(f, { file, cache: rec, head: H2 });
  const full = await run(fakes(chain(H2)), { head: H2 });
  assert.equal(warm.complete, true);
  assert.equal(ids(warm), ids(full), 'the same record');
  assert.equal(f.st.pages, 0, 'no pager for a short stretch');
  assert.ok(f.st.rpcBlocks <= H2 - H1 + 20, `only the new blocks and the overlap: ${f.st.rpcBlocks}`);
  assert.equal(loadCreations(file, meta).rec.to, H2, 'the file moved forward');
  // times: the pager's are kept, the RPC's are null (the list then estimates them from the block)
  assert.ok(warm.events.filter((e) => e.block <= H1 - 20).every((e) => Number.isInteger(e.time)));
  assert.ok(warm.events.filter((e) => e.block > H1).every((e) => e.time === null));
});

test('the overlap: a reorged event goes, a moved one stays once, nothing doubles', async () => {
  const file = tmpFile();
  const H1 = 3000;
  await run(fakes(chain(H1)), { file, head: H1 });
  const rec = loadCreations(file, meta).rec;
  const inOverlap = chain(H1).filter((l) => l.b > H1 - 20);
  assert.ok(inOverlap.length >= 2);
  const [gone, moved] = inOverlap;
  const after = chain(H1 + 300).filter((l) => l.n !== gone.n).map((l) => (l.n === moved.n ? { ...l, b: l.b + 1 } : l));
  const r = await run(fakes(after), { file, cache: rec, head: H1 + 300 });
  assert.equal(new Set(r.events.map((e) => e.id)).size, r.events.length, 'no pool twice');
  assert.ok(!r.events.some((e) => e.id === addr(0xc000 + gone.n)), 'the reorged pool is gone');
  assert.equal(r.events.find((e) => e.id === addr(0xc000 + moved.n)).block, moved.b + 1, 'the moved pool at its new block');
  assert.equal(r.events.length, after.length);
});

test('a missing, unreadable or corrupt file means the full read, as before', async () => {
  const file = tmpFile();
  assert.equal(loadCreations(file, meta).why, 'none');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"v":1,"chain":"made-up",');
  assert.equal(loadCreations(file, meta).why, 'unreadable');
  await run(fakes(chain(2000)), { file, head: 2000 });
  const good = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const bad of [
    { ...good, events: [...good.events, [999999, ...good.events[0].slice(1)]] },   // a row past the record's end
    { ...good, events: [[good.events[0][0], 'not an address', ...good.events[0].slice(2)]] },
    { ...good, events: [...good.events, good.events[0]] },                         // a pool twice
    { ...good, address: '0x' + '2e'.repeat(20) },                                  // another factory's record
    { ...good, from: FROM + 1 },
  ]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.equal(loadCreations(file, meta).rec, null);
    assert.equal(loadCreations(file, meta).why, 'corrupt');
  }
  const f = fakes(chain(2000));
  const r = await run(f, { cache: loadCreations(file, meta).rec, head: 2000 });
  assert.equal(r.complete, true);
  assert.equal(r.events.length, chain(2000).length, 'the full record');
  assert.ok(f.st.pages > 0, 'read from the start through the pager');
});

test('the time cap keeps what was read; the next read goes on from there; the pager stops and RPC chunks read the rest', async () => {
  const file = tmpFile();
  const H = 9000, clock = { t: 0 };
  const f = fakes(chain(H), { pagerStopsAt: 4000, clock, rangeCostMs: 5 * 60e3 });
  const cap = makeBudget({ ms: 12 * 60e3, clock: () => clock.t });
  const a = await run(f, { file, head: H, budget: cap });
  assert.equal(a.complete, false, 'stopped by the cap');
  assert.equal(a.via.stopped, 'time cap');
  assert.equal(a.handoff, true, 'the pager stopped early: the RPC chunks took over');
  assert.ok(a.reached > 4000 && a.reached <= H);
  const kept = loadCreations(file, meta).rec;
  assert.equal(kept.to, a.reached - 1, 'the file holds what was read, contiguous');
  assert.ok(kept.events.every((e) => e.block <= kept.to));
  assert.equal(kept.events.length, chain(H).filter((l) => l.b < a.reached).length);
  // the next rebuild: a fresh cap, from the kept record on, no pager again (it stops at the same place)
  const g = fakes(chain(H), { pagerStopsAt: 4000 });
  const b = await run(g, { file, cache: kept, head: H });
  assert.equal(b.complete, true);
  assert.equal(g.st.pages, 0);
  assert.equal(ids(b), ids(await run(fakes(chain(H)), { head: H })), 'the same record as one full read');
  assert.equal(b.handoff, true, 'the seam is remembered');
});

test('a failed read never shrinks the record: the kept events stay, the file is not rewritten', async () => {
  const file = tmpFile();
  const H1 = 4000;
  await run(fakes(chain(H1)), { file, head: H1 });
  const before = fs.readFileSync(file, 'utf8'), rec = loadCreations(file, meta).rec;
  const r = await run(fakes(chain(H1 + 300), { failRpc: () => true, pagerStopsAt: 0 }), { file, cache: rec, head: H1 + 300 });
  assert.equal(r.complete, false);
  assert.equal(r.via.stopped, 'unread');
  assert.equal(r.events.length, rec.events.length, 'every kept event, the overlap ones too');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the file as it was');
  // a node behind the record (head below its end): nothing is written backwards
  const behind = await run(fakes(chain(H1)), { file, cache: rec, head: H1 - 5 });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(behind.events.length, rec.events.length);
  // and a save that throws is reported, not fatal
  const t = await readCreations({ cache: rec, fromBlock: FROM, head: H1 + 500, overlap: 20, step: STEP, chunks: CHUNKS, decode: decodePoolCreated, rpcRange: fakes(chain(H1 + 500)).rpcRange, save: () => { throw new Error('made-up disk full'); } });
  assert.equal(t.complete, true);
  assert.equal(t.via.saveFailed, true);
});

test('the log pager honours a budget: spent, it stops at once with no call (the old pager ignored it)', async () => {
  let calls = 0;
  const getJson = async () => { calls++; return { status: '0', message: 'No logs found', result: [] }; };
  let t = 0;
  const spent = makeBudget({ ms: 1000, clock: () => t });
  t = 2000;
  const r = await pageLogs(getJson, { base: 'https://made-up/api', address: FACTORY, fromBlock: 0, toBlock: 10, spacingMs: 0, budget: spent });
  assert.equal(calls, 0);
  assert.equal(r.complete, false);
  assert.equal(r.reason, 'time cap');
  assert.equal(r.reached, 0);
});
