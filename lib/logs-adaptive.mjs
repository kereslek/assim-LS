// eth_getLogs over a long range: the range is cut into segments read side by side, and each
// segment walks forward in chunks that halve when a node refuses. Returns all logs, or null if any
// stretch stayed unread: an unread stretch is never "no events".
// Keep chunks at most 9,000 blocks on Ethereum: on a first live run, chunks allowed to grow past
// that came back short without any error (60 of 228 events in a week). A chunk that returns
// maxLogs or more is treated as possibly cut off and read again in halves.
// confirmEmpty: some public nodes answer [] for ranges they don't hold, with no error (a live run
// lost 243 chunks of v3 creation events that way). An empty answer then counts only once a second,
// different endpoint confirms it; if it finds events, its answer is used; if no other endpoint
// answers, the chunk is unread like a refusal. Logs outside the asked range are dropped.
// budget (lib/budget.mjs): every eth_getLogs spends one call; once the budget's time or calls are spent the
// read stops at once (no waiting, no halving) and is unread (null), like any stretch nobody answered.
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const hexNum = (x) => (typeof x === 'number' ? x : parseInt(x, 16));

export async function logsAdaptive(rpc, filter, from, to, { step = 1000, minStep = 25, maxStep = step, segments = 1, growBelow = 2000, maxLogs = 5000, retries = 0, waitMs = 2000, confirmEmpty = false, stats = null, budget = null } = {}) {
  if (to < from) return [];
  const span = to - from + 1, per = Math.ceil(span / segments);
  const parts = Array.from({ length: Math.min(segments, span) }, (_, i) => [from + i * per, Math.min(to, from + (i + 1) * per - 1)]).filter(([a, b]) => a <= b);
  async function walk([a, b]) {
    const out = [];
    let x = a, s = step, tries = 0, top = maxStep;
    while (x <= b) {
      const y = Math.min(b, x + s - 1);
      const q = [{ ...filter, fromBlock: '0x' + x.toString(16), toBlock: '0x' + y.toString(16) }];
      let r;
      if (budget && !budget.take()) return null; // spent: this stretch is not read
      if (confirmEmpty && rpc.callWho) {
        const first = await rpc.callWho('eth_getLogs', q);
        r = first.result;
        if (Array.isArray(r) && r.length === 0) {
          if (budget && !budget.take()) return null;
          const second = await rpc.callWho('eth_getLogs', q, [first.url]);
          if (stats) { stats.emptyChecked = (stats.emptyChecked || 0) + 1; if (Array.isArray(second.result) && second.result.length) stats.emptyWrong = (stats.emptyWrong || 0) + 1; }
          r = Array.isArray(second.result) ? second.result : null; // unconfirmed: unread
        }
      } else r = await rpc.call('eth_getLogs', q);
      if (Array.isArray(r)) r = r.filter((l) => { const n = hexNum(l?.blockNumber); return !(n < x || n > y); });
      if (Array.isArray(r) && r.length >= maxLogs && s > minStep) { s = Math.max(minStep, Math.floor(s / 2)); continue; }
      if (Array.isArray(r)) {
        out.push(...r);
        x = y + 1;
        tries = 0;
        if (r.length < growBelow && s < top) s = Math.min(top, s * 2);
        continue;
      }
      if (budget?.over()) return null;
      // a chunk that had grown past the first step: half of it at once, and never past that again on this stretch (26 Dec 2026: nodes that
      // take 10,000 blocks were asked 20,000 again after every read, with every wait)
      if (s > step) { s = top = Math.max(step, Math.floor(s / 2)); continue; }
      if (tries < retries) { tries++; await pause(Math.min(waitMs * 2 ** (tries - 1), budget ? budget.left() : Infinity)); continue; } // a busy moment: wait, then try the same chunk
      tries = 0;
      if (s <= minStep) return null;
      s = Math.max(minStep, Math.floor(s / 2));
    }
    return out;
  }
  const res = await Promise.all(parts.map(walk));
  return res.some((r) => r == null) ? null : res.flat();
}
