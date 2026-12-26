// The last 24 hours' swap logs, read in groups (lib/dayswaps.mjs). Planted faults: groups of 40 addresses, as asked until 26 Dec
// 2026, against a node that takes 10 (publicnode: "A maximum of 10 addresses is allowed"), leave every pool of the group unread; no
// second try leaves a group lost to one bad moment unread; a public line that says more than counts and reason words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dayGroups, readDay, dayLine, V4_GROUP } from '../lib/dayswaps.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { makeRpc, refusalWord } from '../lib/rpc.mjs';
import { planDays, chainIo, exactLogOpts, emptyCache } from '../lib/exactfees.mjs';
import { CHAINS } from '../lib/chains.mjs';

const addr = (n) => '0x' + n.toString(16).padStart(40, '0'), id4 = (n) => '0x' + n.toString(16).padStart(64, 'f');
const TOPICS = { v3: ['0xa', '0xb'], v4: ['0xc'] }, PM = addr(999), v3ids = Array.from({ length: 47 }, (_, i) => addr(i + 1)), v4ids = Array.from({ length: 45 }, (_, i) => id4(i + 1));
const groupsOf = (addrs) => dayGroups({ v3ids, v4ids, poolManager: PM, topics: TOPICS, addrs });
const idsOf = (q) => (Array.isArray(q.address) ? q.address : q.topics[1]);
// a node that holds one log a pool and 10,000 blocks, takes at most `most` addresses and refuses what `bad(ids, n)` says
const node = ({ most = 10, bad = () => false } = {}) => { const o = { n: 0, asked: [] };
  o.call = async (m, [q]) => { o.n++; const ids = idsOf(q); o.asked.push(ids); if (Array.isArray(q.address) && q.address.length > most) return null; if (bad(ids, o.n)) return null;
    const a = parseInt(q.fromBlock, 16), b = parseInt(q.toBlock, 16), out = []; for (let k = Math.ceil(a / 1e4) * 1e4; k <= b; k += 1e4) for (const i of ids) out.push({ id: i, blockNumber: '0x' + k.toString(16) }); return out; };
  return o; };
const OPTS = { step: 10000, maxStep: 50000, segments: 2, minStep: 5000, retries: 0, waitMs: 1 };

test('the groups: at most the chain\'s addresses a v3 query, 40 ids a v4 one, every pool once; both chains keep to what publicnode takes', () => {
  const g = groupsOf(10);
  assert.deepEqual(g.map((x) => `${x.v}:${x.ids.length}`), ['3:10', '3:10', '3:10', '3:10', '3:7', `4:${V4_GROUP}`, '4:5']);
  assert.deepEqual(g.flatMap((x) => x.ids), [...v3ids, ...v4ids]);
  assert.deepEqual(g[0].filter, { address: v3ids.slice(0, 10), topics: [TOPICS.v3] }); assert.deepEqual(g[6].filter, { address: PM, topics: [TOPICS.v4, v4ids.slice(40)] });
  for (const c of Object.values(CHAINS)) { assert.ok(c.logAddrs > 0 && c.logAddrs <= 10, c.id); assert.ok(!c.swapMax || c.swapMax <= 50000, c.id); }
  assert.deepEqual(dayGroups({ topics: TOPICS }), []);
});

test('a node that takes 10 addresses: every pool is read whole (planted fault: groups of 40 leave them all unread)', async () => {
  const d = await readDay(node(), groupsOf(10), 1, 200000, { opts: OPTS });
  assert.equal(d.unread.size, 0); assert.equal(d.logs.length, 20 * 92); assert.equal(new Set(d.logs.map((l) => `${l.id}:${l.blockNumber}`)).size, d.logs.length, 'none twice');
  assert.deepEqual(d.st, { groups: 7, pools: 92, unreadFirst: 0, unread: 0, capped: null, tries: 1, cappedAgain: null });
  const old = await readDay(node(), groupsOf(40), 1, 200000, { opts: OPTS });
  assert.deepEqual([...old.unread], v3ids.slice(0, 40), 'the fault: the whole group of 40'); assert.ok(!old.logs.some((l) => old.unread.has(l.id)), 'and nothing of it passes for read');
});

test('a group still unread is asked once more after the others, in halves: a bad moment costs nothing, one bad pool only its half (planted fault: no second try)', async () => {
  let down = true; const moment = () => node({ bad: (ids) => { if (ids.includes(v4ids[44])) down = false; return down && ids.includes(v3ids[12]); } });
  const a = await readDay(moment(), groupsOf(10), 1, 200000, { opts: OPTS, again: () => makeBudget({ ms: 5000, calls: 50 }) });
  assert.deepEqual([a.st.unreadFirst, a.st.unread, a.unread.size, a.logs.length], [1, 0, 0, 20 * 92]);
  down = true; const b = await readDay(moment(), groupsOf(10), 1, 200000, { opts: OPTS });
  assert.deepEqual([b.st.unreadFirst, b.st.unread, b.unread.size], [1, 1, 10], 'the fault');
  // one pool no node answers for: its half of the group stays unread, the other half and every other group are read
  const n = node({ bad: (ids) => ids.includes(v3ids[12]) }), c = await readDay(n, groupsOf(10), 1, 200000, { opts: OPTS, again: () => makeBudget({ ms: 5000, calls: 50 }) });
  assert.deepEqual([...c.unread], v3ids.slice(10, 15)); assert.equal(c.logs.length, 20 * 87);
  assert.ok(n.asked.slice(-2).every((ids) => ids.length <= 5), 'the second try comes last');
});

test('the budgets hold: the first read stops at its own, the second at its own, and what neither read is unread, never none', async () => {
  const n = node(), d = await readDay(n, groupsOf(10), 1, 200000, { opts: OPTS, budget: makeBudget({ ms: 60e3, calls: 12 }), again: () => makeBudget({ ms: 60e3, calls: 9 }) });
  assert.ok(n.n <= 21, `${n.n} queries`); assert.equal(d.st.capped, 'calls'); assert.equal(d.st.cappedAgain, 'calls');
  assert.ok(d.unread.size > 0 && d.unread.size < 92); for (const i of [...v3ids, ...v4ids]) assert.equal(d.logs.filter((l) => l.id === i).length, d.unread.has(i) ? 0 : 20, 'whole or unread');
  // nothing left unread: the second budget is never made
  await readDay(node(), groupsOf(10), 1, 20000, { opts: OPTS, again: () => assert.fail('asked again for nothing') });
});

test('why a node refused, in one word; the public line has counts and those words only', async () => {
  const w = (status, body, name) => refusalWord(Object.assign(new Error(`HTTP ${status ?? ''}`), { status, body, ...(name ? { name } : {}) }));
  assert.deepEqual([w(403, '{"message":"A maximum of 10 addresses is allowed"}'), w(400, 'ranges over 100 blocks are not supported on free plan'), w(200, 'query returned more than 10000 results'), w(429, ''), w(503, ''), w(403, 'no'), w(null, '', 'TimeoutError'), refusalWord({ message: 'request limit reached' }), refusalWord({ skip: true, why: 'pace' }), refusalWord(new TypeError('fetch failed'))],
    ['addresses', 'range', 'size', 'rate', 'server', 'refused', 'timeout', 'rate', 'key pace', 'network']);
  const why = new Map([['rate', 2], ['addresses', 9]]), d = await readDay(node(), groupsOf(40), 1, 200000, { opts: OPTS }), l = dayLine({ ...d, seconds: 7, calls: 31, why });
  assert.equal(l, "the day's swaps of 92 pools asked in 4 log groups: 1 unread; 40 pools unread; 31 log queries, 7 s; the nodes' refusals: addresses 9, rate 2");
  assert.match(dayLine({ ...d, st: { ...d.st, tries: 2, unread: 1, capped: 'time' } }), /: 1 unread, 1 halves after a second try; 40 pools unread; stopped by the time cap; the nodes' refusals: none$/); assert.ok(!/0x|http|\d{6}/i.test(l));
  // the reader's own refusals reach the count as words
  const seen = [], rpc = makeRpc(['https://made-up.invalid'], { timeout: 50, maxRefusals: 1, onRefusal: (_, x) => seen.push(x) }), was = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"error":{"message":"A maximum of 10 addresses is allowed"}}', { status: 403 });
  try { assert.equal(await rpc.call('eth_getLogs', [{}]), null); } finally { globalThis.fetch = was; }
  assert.ok(seen.length > 0 && seen.every((x) => x === 'addresses'), seen.join(','));
});

test('the exact-day reader keeps to the same addresses, and to publicnode\'s blocks (planted fault: groups of 40)', () => {
  const DAY = 86400e3, last = 20000 * DAY, pools = [...v3ids.map((id) => ({ id, v: 3 })), ...v4ids.map((id) => ({ id, v: 4 }))].map((p) => ({ ...p, createdAt: null, weight: 1 }));
  const plan = (o) => planDays(pools, emptyCache(), { last, first: last, ...o }), sizes = (p, v) => (p.jobs || p).filter((j) => j.v === v).map((j) => j.pools.length);
  const io = chainIo(CHAINS.base, { budget: null, head: 1 }); assert.equal(io.addrs, CHAINS.base.logAddrs);
  assert.ok(Math.max(...sizes(plan({ addrs: io.addrs }), 3)) <= 10); assert.ok(Math.max(...sizes(plan({ addrs: io.addrs }), 4)) > 10, 'v4 groups go by id'); assert.ok(Math.max(...sizes(plan({}), 3)) > 10, 'the fault');
  assert.equal(exactLogOpts(CHAINS.base).maxStep, 50000); assert.equal(exactLogOpts(CHAINS.ethereum).maxStep, CHAINS.ethereum.swapStep);
});
