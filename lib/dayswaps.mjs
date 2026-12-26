// The last 24 hours' swaps of a chain's pools, read from the chain's logs in groups of pools (scripts/scan.mjs step 3; scripts/
// probe-swaps.mjs). A group nobody answered is unread for all its pools: their 24h figures then rest on the fee counters alone.
//
// Why whole groups stayed unread (26 Dec 2026, the ends check of runs 51958070976 and 51970559370: every contradicted 24h figure
// was a Base v3 pool "partly from the counters"): publicnode's nodes, the only free ones that serve a day of logs, take at most 10
// addresses a query and refuse a v3 group of 40 every time, after 3 s ("A maximum of 10 addresses is allowed"). What was left on
// Base was Infura at its guard's pace (one log read every 1.7 s: about one group's day within the step's 80 s) and a node that
// answers "request limit reached"; the first group was read, the others were not. v4 groups go by pool id under one address
// and were never touched; Ethereum has a second node that takes 40 (rpc.mevblocker.io), so it only lost time.
// Now: at most lib/chains.mjs logAddrs addresses a v3 query, and a group still unread is asked once more after all the others, in two
// halves, within a budget of its own (caps.swapsAgain).
import { mapLimit } from './rpc.mjs';
import { logsAdaptive } from './logs-adaptive.mjs';

export const V4_GROUP = 40; // pool ids in one topic list: every node takes them

const slices = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
// [{ v, ids, filter }]: v3-style pools by address, v4 by pool id through the PoolManager; topics: { v3: [...], v4: [...] }.
export function dayGroups({ v3ids = [], v4ids = [], poolManager = null, topics, addrs = 10, v4 = V4_GROUP }) {
  const of = (v, ids) => ({ v, ids, filter: v === 3 ? { address: ids, topics: [topics.v3] } : { address: poolManager, topics: [topics.v4, ids] } });
  return [...slices(v3ids, addrs).map((ids) => of(3, ids)), ...slices(v4ids, v4).map((ids) => of(4, ids))];
}

// The groups' logs from block `from` to `to`. opts: logsAdaptive's (step, maxStep, segments, …); budget, again: the first and the
// second try's budgets (lib/budget.mjs; null: none).
// → { logs, unread: Set(pool id), st: { groups, pools, unreadFirst (groups), tries, unread (groups, or halves after a second try), capped, cappedAgain: which cap stopped each } }
export async function readDay(rpc, groups, from, to, { opts = {}, budget = null, again = null, concurrency = 2, read = logsAdaptive } = {}) {
  const ask = (g, b) => (b?.over() ? null : read(rpc, g.filter, from, to, { ...opts, ...(b ? { budget: b } : {}) }));
  const got = await mapLimit(groups, concurrency, (g) => ask(g, budget)), failed = groups.filter((_, i) => got[i] == null), late = [];
  const halves = failed.flatMap((g) => slices(g.ids, Math.max(1, Math.ceil(g.ids.length / 2))).map((ids) => ({ ...g, ids, filter: g.v === 3 ? { ...g.filter, address: ids } : { ...g.filter, topics: [g.filter.topics[0], ids] } })));
  // one after the other: what failed at eight reads at once may pass alone
  const b2 = typeof again === 'function' && halves.length ? again() : null;
  if (b2) for (const g of halves) late.push(await ask(g, b2));
  const left = b2 ? halves.filter((_, i) => late[i] == null) : failed;
  return { logs: [...got, ...late].filter(Boolean).flat(), unread: new Set(left.flatMap((g) => g.ids)),
    st: { groups: groups.length, pools: groups.reduce((n, g) => n + g.ids.length, 0), unreadFirst: failed.length, unread: left.length, capped: budget?.why() ?? null, tries: b2 ? 2 : 1, cappedAgain: b2?.why() ?? null } };
}

// The public line: counts and reason words only (never a pool, a node's answer or an address). why: Map(word → n), the nodes' refusals
// while it read (lib/rpc.mjs refusalWord).
export function dayLine({ st, unread, seconds = null, calls = null, why = null }) {
  const w = [...(why || [])].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ');
  return `the day's swaps of ${st.pools} pools asked in ${st.groups} log groups: ${st.unreadFirst} unread${st.tries > 1 ? `, ${st.unread} halves after a second try` : ''}; ${unread.size} pools unread`
    + `${st.capped ? `; stopped by the ${st.capped} cap` : ''}${st.cappedAgain ? `; the second try by its ${st.cappedAgain} cap` : ''}${calls != null ? `; ${calls} log queries` : ''}${seconds != null ? `, ${seconds} s` : ''}; the nodes' refusals: ${w || 'none'}`;
}
