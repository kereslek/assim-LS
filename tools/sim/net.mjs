// The collector's polite client: public nodes only, no key, a few requests in flight per host with a minimum gap, back-off
// on a refusal, and a stop for the rest of the run when a host keeps refusing. A failed read is null ("not read"), never a
// default. Every read names the moment it is about, and the exam's moments are refused (period.mjs).
import { encodeAggregate3, decodeAggregate3, MULTICALL3 } from '../../lib/multicall.mjs';
import { assertOpen } from './period.mjs';

export const HOSTS = Object.freeze({
  // archive state and logs of at most 100 blocks, both chains (probed Dec 2026)
  // (state reads are cheap there, log reads are not: each has its own pace)
  'eth.drpc.org': { gap: 160, start: 220, max: 7 }, 'base.drpc.org': { gap: 200, start: 300, max: 5 },
  'eth.drpc.org#logs': { gap: 900, start: 1500, max: 2 }, 'base.drpc.org#logs': { gap: 1200, start: 2500, max: 1, rest: 15000 },
  'mainnet.base.org': { gap: 160, start: 220, max: 8 }, // archive state, no logs
  'base-rpc.publicnode.com#logs': { gap: 500, start: 800, max: 2, rest: 10000 }, // Base logs of the last 30 days, many blocks a call
  'base-rpc.publicnode.com': { gap: 500, start: 800, max: 1, rest: 10000 },
  'rpc.mevblocker.io': { gap: 350, start: 600, max: 2 }, // Ethereum archive state, and logs 1,000 blocks a call
  'coins.llama.fi': { gap: 250, start: 300, max: 2 },
});
export const NODE = Object.freeze({ ethereum: 'https://eth.drpc.org', base: 'https://mainnet.base.org' }); // state
// archive state: every node that serves it; each request goes to the one that is free first
export const STATE_NODES = Object.freeze({ ethereum: ['https://eth.drpc.org', 'https://rpc.mevblocker.io'], base: ['https://mainnet.base.org'] }); // base.drpc.org times out on long reads ("free plan"): kept for logs
// From November 2026 on, one of the machines behind mainnet.base.org now and then gives a later block's value for an old one (found
// in the exam, verify.mjs). From there on every question about Base's state is put to it twice, and what does not come back the same
// is asked of the other archive node, which is right but slow (agreed).
export const SECOND = Object.freeze({ ethereum: 'https://eth.drpc.org', base: 'https://base.drpc.org' }), DOUBT = Date.UTC(2026, 10, 1) / 1000;
export const doubtful = (chain, at) => chain === 'base' && at >= DOUBT;
export const LOGNODE = Object.freeze({ ethereum: 'https://eth.drpc.org', base: 'https://base.drpc.org' }); // logs of at most 100 blocks
export const LOGS = Object.freeze({ ethereum: { url: 'https://rpc.mevblocker.io', step: 1000 }, base: { url: 'https://base.drpc.org', step: 100 } });

// Base's old logs come 100 blocks at a time; those of the last 29 days 10,000 at a time from the node the scanner reads them from.
export const RECENT = Object.freeze({ url: 'https://base-rpc.publicnode.com', step: 10_000, days: 29 });
export const logsFrom = (chain, t, now = Date.now() / 1000) => (chain === 'base' && now - t < RECENT.days * 86400 ? RECENT : LOGS[chain]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = new Map();
export const netStats = { requests: 0, failed: 0, bytes: 0, byHost: {} };
function hostOf(url, lane) {
  const host = new URL(url).host, h = lane && HOSTS[host + lane] ? host + lane : host, lim = HOSTS[h];
  if (!lim) throw new Error('host not on the allowed list: ' + h);
  if (!state.has(h)) state.set(h, { inFlight: 0, next: 0, gap: lim.start, bad: 0, dead: false, lim });
  return [h, state.get(h)];
}
async function slot(st) {
  for (;;) {
    const now = Date.now();
    if (st.inFlight < st.lim.max && now >= st.next) { st.inFlight++; st.next = now + st.gap; return; }
    await sleep(Math.max(5, Math.min(200, st.next - now)));
  }
}

// One HTTP request with retries. → parsed JSON or null.
export async function ask(url, init = {}, { timeout = 30000, tries = 5, fetchFn = fetch, lane = null } = {}) {
  const [h, st] = hostOf(url, lane);
  const by = (netStats.byHost[h] ||= { requests: 0, failed: 0, busy: 0, bytes: 0 }); // busy: 429s
  by.gap = Math.round(st.gap);
  for (let i = 0; i < tries; i++) {
    if (st.dead) return null;
    await slot(st);
    const c = new AbortController(), t = setTimeout(() => c.abort(), timeout);
    let wait = 1000 * 2 ** i;
    try {
      netStats.requests++; by.requests++;
      const r = await fetchFn(url, { ...init, signal: c.signal });
      const s = await r.text();
      netStats.bytes += s.length; by.bytes += s.length;
      if (r.ok) { st.bad = 0; st.gap = Math.max(st.lim.gap, st.gap * 0.985); return JSON.parse(s); }
      if (r.status === 401 || r.status === 403) { st.bad += 5; } // refused, not busy: a few of these end the host
      if (r.status === 429) { // the node's own pace: everyone waits, then goes on a third slower (and speeds up again bit by bit)
        by.busy++;
        if (Date.now() > (st.told || 0)) { st.gap = Math.min(5000, st.gap * 1.35); st.told = Date.now() + 3000; }
        st.next = Math.max(st.next, Date.now() + (st.lim.rest || 3000)); i -= tries > 2 ? 0.8 : 0; continue;
      }
      const body = s.slice(0, 200);
      if (r.status === 408 || /timeout on the free/i.test(body)) { by.failed++; netStats.failed++; if (i >= 1) return { tooBig: true }; continue; }
    } catch { st.hung = Date.now(); /* timed out or cut: asked again */ } finally { clearTimeout(t); st.inFlight--; }
    by.failed++; netStats.failed++; st.bad++;
    if (st.bad >= 25) { st.dead = true; console.error(`${h}: refused too often, not asked again this run`); return null; }
    await sleep(wait);
  }
  return null;
}

export const paceLine = () => Object.entries(netStats.byHost).map(([h, x]) => `${h} ${x.requests} asked, ${x.busy} busy, ${x.failed} failed, gap ${x.gap}`).join('; ');
export const hx = (n) => '0x' + Math.round(n).toString(16);
const body = (method, params) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
// at: the moment (s) the read is about; refused when it lies in the locked exam.
export async function rpc(url, method, params, { at, ...o } = {}) {
  assertOpen(at);
  const j = await ask(url, body(method, params), { lane: method === 'eth_getLogs' ? '#logs' : null, ...o });
  if (j?.tooBig) return { tooBig: true };
  return j && j.result !== undefined && !j.error ? j.result : null;
}

// Many reads at one block. → [{ ok, data } | null]; a part that no node answered is null in every place.
const freeAt = (u) => { const [, st] = hostOf(u); return st.dead ? Infinity : Math.max(st.next, Date.now()) + (st.inFlight >= st.lim.max ? 1000 : 0) + st.inFlight * 50 + (Date.now() - (st.told || 0) < 60000 ? 4000 : 0) + (Date.now() - (st.hung || 0) < 60000 ? 4000 : 0); }; // a node that said "busy" within the last minute is asked only when the others are full
export async function multicall(chain, calls, block, { at, chunk = 1100, nodes = null, ask = null } = {}) {
  if (!nodes && doubtful(chain, at)) return agreed(calls, ask || ((l, n) => multicall(chain, l, block, { at, chunk, nodes: n })), STATE_NODES[chain], [SECOND[chain]]);
  nodes ||= STATE_NODES[chain];
  const out = [];
  async function one(q) {
    const params = [{ to: MULTICALL3, data: encodeAggregate3(q) }, hx(block)];
    let big = false;
    for (let i = 0; i < 2 * nodes.length && !big; i++) {
      const u = nodes.reduce((m, x) => (freeAt(x) < freeAt(m) ? x : m));
      const r = await rpc(u, 'eth_call', params, { at, tries: 2, timeout: u.includes('base.drpc') ? 6000 : 12000 }); // a node that hangs is left for the other one
      const d = typeof r === 'string' ? decodeAggregate3(r) : null;
      if (d && d.length === q.length) return d;
      big = !!r?.tooBig;
    }
    if (q.length <= 25) return new Array(q.length).fill(null);
    const m = Math.ceil(q.length / 2);
    return [...(await one(q.slice(0, m))), ...(await one(q.slice(m)))];
  }
  const parts = [];
  for (let i = 0; i < calls.length; i += chunk) parts.push(calls.slice(i, i + chunk));
  for (const p of await Promise.all(parts.map(one))) out.push(...p);
  return out;
}

// Two answers of one node; where they differ (or one is missing) the second node's, if it agrees with either or says the same twice.
export async function agreed(calls, ask, first, second) {
  if (!calls.length) return []; const eq = (x, y) => x != null && y != null && x.ok === y.ok && x.data === y.data;
  const [a, b] = await Promise.all([ask(calls, first), ask(calls, first)]), out = a.map((x, i) => (eq(x, b[i]) ? x : null)), odd = out.map((x, i) => (x == null ? i : -1)).filter((i) => i >= 0); if (!odd.length) return out;
  const c = await ask(odd.map((i) => calls[i]), second), still = []; odd.forEach((i, k) => { if (eq(c[k], a[i]) || eq(c[k], b[i])) out[i] = c[k]; else still.push([i, k]); });
  if (still.length) { const d = await ask(still.map(([i]) => calls[i]), second); still.forEach(([i, k], j) => { if (eq(c[k], d[j])) out[i] = c[k]; }); } return out; // null: not read
}

export async function mapLimit(items, n, fn) {
  const res = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }));
  return res;
}
