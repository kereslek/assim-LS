// JSON-RPC across several public endpoints. The first real result wins; a failure is null,
// never a default value ("missing is never zero").
// A keyed provider's entry (lib/keyrpc.mjs: Alchemy or Infura, a placeholder with the host and a lane, first in
// lib/chains.mjs's lists when its key is set) is asked through its meter, which joins the key to the request and keeps every
// error safe; a request the meter does not send, or the provider does not answer usefully (its budget, a 429, the plan's log
// range), moves on to the next node at once without counting a refusal.
// A node with a reach for old state (lib/chains.mjs PUBLIC_NODES reachDays: base-rpc.publicnode.com, 30 days) is not asked
// for state at an older block (reach: false turns this off, for a probe that measures each node's reach).
import { meter, isKeyedUrl, providerOf } from './keyrpc.mjs';
import { nodeServes } from './chains.mjs';

// The block a state read asks for (a number), or null: a tag (latest, …), a hash, or a method that reads no state at a block.
const STATE_AT = { eth_call: 1, eth_getBalance: 1, eth_getCode: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2 };
export function stateBlockOf(method, params) {
  const i = STATE_AT[method];
  if (i == null || !Array.isArray(params)) return null;
  const b = params[i], h = typeof b === 'string' ? b : b && typeof b === 'object' ? b.blockNumber : null;
  return typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? parseInt(h, 16) : null;
}

export async function getJson(url, init = {}, timeout = 15000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeout);
  try {
    const r = await fetch(url, { ...init, signal: c.signal });
    if (!r.ok) {
      // the message stays "HTTP <status>" (what the readers' error categories print); status and the first part of
      // the body travel on the error for a reader that must tell one refusal from another (lib/apicount.mjs: a
      // monthly quota vs a busy minute). Never printed.
      const e = new Error('HTTP ' + r.status);
      e.status = r.status;
      try { e.body = (await r.text()).slice(0, 600); } catch { e.body = ''; }
      throw e;
    }
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// Run fn over items with at most n in flight; results keep their order.
export async function mapLimit(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); }
  }));
  return res;
}

// Why a node did not answer, in one word for the logs (never its text): 'addresses' (too many in one log query), 'range' (too many
// blocks), 'size' (too many logs), 'rate' (429 or a rate named), 'timeout', 'server' (5xx), 'refused' (401, 403), 'network', 'key …'
// (a keyed provider's guard did not send it: lib/keyrpc.mjs), else 'error'. x: a thrown error (getJson: status, body) or an answer's error.
export function refusalWord(x) {
  if (x?.skip) return `key ${x.why}`;
  const s = Number(x?.status) || null, t = `${x?.message ?? ''} ${x?.body ?? ''}`;
  if (/maximum of \d+ addresses|too many addresses|addresses is allowed/i.test(t)) return 'addresses';
  if (/response size|more than [\d,]+ (results|logs)|too many (results|logs)|limit exceeded.*logs/i.test(t)) return 'size';
  if (/block range|ranges? over|range (is )?too|exceeds? .*range|blocks? range/i.test(t)) return 'range';
  if (s === 429 || /rate limit|request limit|too many requests|per second/i.test(t)) return 'rate';
  if (x?.name === 'AbortError' || x?.name === 'TimeoutError' || /abort|timed? ?out/i.test(t)) return 'timeout';
  if (s >= 500) return 'server';
  if (s === 401 || s === 403) return 'refused';
  return s ? 'error' : x?.name === 'TypeError' || x?.cause ? 'network' : 'error';
}

// An endpoint is dropped after maxRefusals failures in a row; any answer resets its count, so one
// rate-limited moment doesn't cost a node that has been serving.
// onRefusal(url, word): each refusal of a single call as it comes (refusalWord), for the readers' public counts.
export function makeRpc(urls, { timeout = 12000, maxRefusals = 3, batchSize = 50, reach = true, onRefusal = null } = {}) {
  const refusals = new Map(), served = new Map();
  // whether node u can serve every request's state block (a node past its reach is skipped, never refused)
  const serves = (u, reqs) => !reach || reqs.every((q) => { const b = stateBlockOf(q.method, q.params); return b == null || nodeServes(u, b); });
  const live = () => urls.filter((u) => (refusals.get(u) || 0) < maxRefusals);
  const refuse = (u) => refusals.set(u, (refusals.get(u) || 0) + 1);
  const serve = (u) => { refusals.set(u, 0); served.set(u, (served.get(u) || 0) + 1); };
  const post = (u, body) => (isKeyedUrl(u) ? meter(providerOf(u)).post(u, body, timeout)
    : getJson(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeout));

  // callWho also says which endpoint answered, and can skip some: { result, url } or { result: null }.
  async function callWho(method, params, exclude = []) {
    for (const u of live()) {
      if (exclude.includes(u) || !serves(u, [{ method, params }])) continue;
      try {
        const r = await post(u, { jsonrpc: '2.0', id: 1, method, params });
        if (r && r.result !== undefined && !r.error) { serve(u); return { result: r.result, url: u }; }
        refuse(u); onRefusal?.(u, refusalWord(r?.error));
      } catch (e) {
        if (!e?.skip) refuse(u);
        onRefusal?.(u, refusalWord(e));
      }
    }
    return { result: null, url: null };
  }
  const call = async (method, params) => (await callWho(method, params)).result;

  // Batched calls; any request a batch did not answer is retried one by one (retryEach: false leaves it null
  // for the caller to retry, e.g. within a budget, lib/budget.mjs). Unanswered stays null.
  async function batch(reqs, { retryEach = true } = {}) {
    const out = new Array(reqs.length).fill(null);
    for (let off = 0; off < reqs.length; off += batchSize) {
      const chunk = reqs.slice(off, off + batchSize);
      let done = false;
      for (const u of live()) {
        if (!serves(u, chunk)) continue;
        try {
          const r = await post(u, chunk.map((q, i) => ({ jsonrpc: '2.0', id: i, method: q.method, params: q.params })));
          if (!Array.isArray(r)) { refuse(u); continue; }
          serve(u);
          for (const item of r) {
            if (item && item.result !== undefined && !item.error && Number.isInteger(item.id) && item.id < chunk.length) out[off + item.id] = item.result;
          }
          done = true;
          break;
        } catch (e) {
          if (!e?.skip) refuse(u);
        }
      }
      if (retryEach && (!done || chunk.some((_, i) => out[off + i] === null))) {
        for (let i = 0; i < chunk.length; i++) {
          if (out[off + i] === null) out[off + i] = await call(chunk[i].method, chunk[i].params);
        }
      }
    }
    return out;
  }

  const ethCall = (to, data, tag = 'latest') => call('eth_call', [{ to, data }, tag]);
  return { call, callWho, batch, ethCall, refusals, served, live };
}
