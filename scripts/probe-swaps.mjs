// The last 24 hours' swap logs, asked as the scan asks them (lib/dayswaps.mjs) for the pools the last pass tracked, with the same
// nodes and the same budgets, beside the groups of 40 it asked until 26 Dec 2026. Run in GitHub Actions only (diag.yml part "swaplogs"): it
// opens the sealed live.json for the pools' ids, read-only. The public log gets counts, seconds and reason words only.
import { openStore } from '../lib/store.mjs';
import { CHAINS } from '../lib/chains.mjs';
import { makeRpc } from '../lib/rpc.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { dayGroups, dayLine, readDay } from '../lib/dayswaps.mjs';
import { SWAP_TOPICS, EXTRA_TOPICS } from '../lib/swaps.mjs';

const pub = console.log.bind(console);
for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'table']) console[m] = () => {}; // only this script's lines
const fail = (e) => { pub(`error: ${(String(e?.message || e).match(/^[A-Za-z ]+/) || ['error'])[0].trim().split(/\s+/).slice(0, 3).join(' ').slice(0, 30)}`); process.exit(1); };
process.on('unhandledRejection', fail); process.on('uncaughtException', fail);

export async function ask(CH, pools, how) {
  const ids = (v) => pools.filter((p) => p.chain === CH.id && p.v === v).map((p) => String(p.id).toLowerCase()), eth = CH.id === 'ethereum', old = how === 'before';
  const why = new Map(); let calls = 0;
  const rpc0 = makeRpc(CH.rpcs.filter((u) => !CH.noLogs.some((x) => u.includes(x))), { timeout: 30000, maxRefusals: 1000, onRefusal: (_, w) => why.set(w, (why.get(w) || 0) + 1) });
  const rpc = { ...rpc0, call: (m, q) => { calls++; return rpc0.call(m, q); }, callWho: (m, q, x) => { calls++; return rpc0.callWho(m, q, x); } };
  const head = parseInt(await rpc0.call('eth_blockNumber', []), 16) - 5, from = head - Math.round(86400 / CH.secPerBlock), t = Date.now(), caps = CH.caps.swaps ?? null;
  if (!(head > 0)) return `${CH.id}, ${how}: no node gave the chain's head`;
  const groups = dayGroups({ v3ids: ids(3), v4ids: ids(4), poolManager: CH.c.v4PoolManager, addrs: old ? 40 : CH.logAddrs, topics: { v3: [SWAP_TOPICS.v3, SWAP_TOPICS.pcs3, EXTRA_TOPICS.flash], v4: [SWAP_TOPICS.v4, EXTRA_TOPICS.donate] } });
  const d = await readDay(rpc, groups, from, head, { budget: caps ? makeBudget(caps) : null, again: old ? null : () => makeBudget(CH.caps.swapsAgain),
    opts: { step: CH.swapStep, maxStep: old ? CH.swapStep : CH.swapMax ?? CH.swapStep, segments: eth ? 1 : 4, confirmEmpty: CH.confirmEmpty, retries: 2, ...(caps ? { minStep: 500 } : {}) } });
  return `${CH.id}, ${how}: ${dayLine({ ...d, seconds: Math.round((Date.now() - t) / 1000), calls, why })}; ${d.logs.length} logs`;
}

if (process.argv[1]?.endsWith('probe-swaps.mjs')) {
  const live = openStore().get('live.json');
  if (!live?.pools?.length) { pub('no pass to take the pools from'); process.exit(1); }
  for (const [c, how] of [['base', 'now'], ['base', 'before'], ['ethereum', 'now'], ['ethereum', 'before']]) pub(await ask(CHAINS[c], live.pools, how));
  process.exit(0);
}
