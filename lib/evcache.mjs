// A factory's creation events kept between pool-list rebuilds (public market data: which pools exist, their pair,
// fee and creation block). The full record goes back to the factory's deployment, and reading it all again on every
// rebuild (Blockscout pages, then plain RPC chunks for the rest) took most of the rebuild and, when slow, more than
// the loop's whole pass: 4-7 Dec 2026 every pass was stopped inside this read and the list was never written. Now
// the record lives in out/cache (the loop keeps that folder between its passes, and actions/cache carries it from
// one loop run to the next), and each rebuild reads only from the record's last block on, a small overlap included
// (reorgs, and an indexer a few blocks behind), within a time budget: on the cap, what was read is kept and the next
// rebuild goes on from there.
//
//   const { rec, why } = loadCreations(file, { chain, address, fromBlock })    // rec null: none, unreadable or corrupt
//   const r = await readCreations({ cache: rec, fromBlock, head, step, budget, decode, pages, rpcRange, save })
//   r = { events, complete, reached, to, handoff, via }
//
// Rules: the record is contiguous (every block from fromBlock to `to` read, nothing after it trusted); a read that
// fails never shrinks it (cached events it did not reach again stay, and the file is only written when it moves
// forward); a corrupt or missing file means a full read as before; the file is written whole (a temporary file,
// then a rename), so a pass stopped mid-write leaves the last good one.
import fs from 'node:fs';
import path from 'node:path';

const isInt = Number.isSafeInteger;
const ADDR = /^0x[0-9a-f]{40}$/;
const UNCAPPED = { over: () => false, why: () => null };

// a row: [block, pool, token0, token1, fee, tickSpacing, time (s) | null]
const pack = (e) => [e.block, e.id, e.t0, e.t1, e.fee, e.tickSpacing, isInt(e.time) ? e.time : null];
const unpack = (r) => ({ v: 3, id: r[1], t0: r[2], t1: r[3], fee: r[4], tickSpacing: r[5], block: r[0], time: r[6] });
const goodRow = (r, lo, hi) => Array.isArray(r) && r.length === 7 && isInt(r[0]) && r[0] >= lo && r[0] <= hi &&
  ADDR.test(r[1]) && ADDR.test(r[2]) && ADDR.test(r[3]) && isInt(r[4]) && r[4] >= 0 && isInt(r[5]) && (r[6] === null || (isInt(r[6]) && r[6] > 0));

export function loadCreations(file, { chain, address, fromBlock }) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { rec: null, why: e?.code === 'ENOENT' ? 'none' : 'unreadable' }; }
  if (!j || j.v !== 1 || j.chain !== chain || j.address !== String(address).toLowerCase() || j.from !== fromBlock ||
    !isInt(j.to) || j.to < fromBlock || !Array.isArray(j.events)) return { rec: null, why: 'corrupt' };
  if (!j.events.every((r) => goodRow(r, fromBlock, j.to))) return { rec: null, why: 'corrupt' };
  if (new Set(j.events.map((r) => r[1])).size !== j.events.length) return { rec: null, why: 'corrupt' };
  return { rec: { to: j.to, handoff: j.handoff === true, events: j.events.map(unpack) }, why: null };
}

export function saveCreations(file, { chain, address, fromBlock, to, handoff, events }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, chain, address: String(address).toLowerCase(), from: fromBlock, to, handoff: !!handoff, t: Date.now(), events: events.map(pack) }));
  fs.renameSync(tmp, file);
}

// cache: loadCreations' rec or null. pages(from, to): an Etherscan-style pager (lib/logs.mjs pageLogs) for a cold
// record, or null; rpcRange(from, to): eth_getLogs over a range (lib/logs-adaptive.mjs), all logs or null. Both
// should spend `budget`; this loop also stops between ranges once it is spent. step: the chain's chunk (9,000 blocks
// on Ethereum, 10,000 on the L2s); a range is `chunks` of them, and the file is written after each one.
// handoff: the record was read partly through the pager and partly through RPC chunks (pools.mjs tolerates the
// known one-pool gap at that seam).
export async function readCreations({ cache = null, fromBlock, head, overlap = 256, step, chunks = 60, budget = UNCAPPED, decode, pages = null, rpcRange, save = null }) {
  const byBlock = (m) => [...m.values()].sort((x, y) => x.block - y.block || (x.id < y.id ? -1 : 1));
  let start = fromBlock, handoff = false;
  const got = new Map(), held = new Map();
  if (cache) {
    start = Math.max(fromBlock, Math.min(cache.to, head) - overlap + 1);
    handoff = cache.handoff === true;
    for (const e of cache.events) (e.block < start ? got : held).set(e.id, e);
  }
  const via = { warm: !!cache, cachedTo: cache ? cache.to : null, from: start, pages: null, rpcBlocks: 0, rpcRanges: 0, stopped: null, saved: 0, saveFailed: false };
  const add = (logs, below = Infinity) => {
    for (const l of logs || []) {
      const e = decode(l);
      if (!e || !isInt(e.block) || e.block < start || e.block >= below) continue;
      got.set(e.id, { ...e, time: isInt(e.time) && e.time > 0 ? e.time : null });
    }
  };
  let reached = start;
  const lastTo = cache ? cache.to : fromBlock - 1;
  const progress = () => {
    if (!save || reached - 1 <= lastTo) return; // only forward: never a shorter record than the one on disk
    try { save({ to: reached - 1, handoff, events: byBlock(got) }); via.saved++; } catch { via.saveFailed = true; }
  };
  // the pager only for a long stretch, and not again once it has stopped early on this record (it stops at the same place)
  if (pages && !handoff && head - start + 1 > step * chunks) {
    const ev = await pages(start, head);
    via.pages = { calls: ev?.calls ?? 0, complete: !!ev?.complete, reason: ev?.reason ?? null, reached: ev?.reached ?? start };
    if (ev?.complete) { add(ev.logs); reached = head + 1; }
    else if (ev) {
      // the pager's last block may be cut mid-page: everything from it on is read again through RPC chunks
      const r = isInt(ev.reached) ? Math.min(head + 1, Math.max(start, ev.reached)) : start;
      add(ev.logs, r);
      reached = r;
      if (reached <= head) handoff = true;
    }
    progress();
  }
  while (reached <= head) {
    if (budget.over()) { via.stopped = `${budget.why() || 'time'} cap`; break; }
    const end = Math.min(head, reached + step * chunks - 1);
    let logs = null;
    try { logs = await rpcRange(reached, end); } catch { logs = null; }
    if (!Array.isArray(logs)) { via.stopped = budget.over() ? `${budget.why() || 'time'} cap` : 'unread'; break; }
    add(logs, end + 1);
    via.rpcBlocks += end - reached + 1; via.rpcRanges++;
    reached = end + 1;
    progress();
  }
  // cached events this read did not reach again stay (the last good record); those it re-read and did not find are gone (a reorg)
  for (const [id, e] of held) if (e.block >= reached && !got.has(id)) got.set(id, e);
  return { events: byBlock(got), complete: reached > head, reached, to: reached - 1, handoff, via };
}
