// Aerodrome Slipstream on Base: Uniswap v3's pool with four differences that matter here (read from the contracts):
//   - three factories so far, pools told apart by tick spacing, the fee set by a module and changing over time (fee());
//   - a gauge per pool, if the Voter made one. Liquidity deposited there is "staked": it earns AERO by time in range, shared
//     among the staked liquidity at the price, and gives up its swap fees (they go to the voters);
//   - unstaked liquidity keeps its fees less the "unstaked fee" (10%, 5% on some). The pool's fee counters already count one
//     unstaked unit after that cut, and stand still while everything at the price is staked;
//   - AERO comes as a weekly amount: rewardRate a second, paid out of rewardReserve, until the epoch ends on Thursday 00:00
//     UTC. Then nothing, until the Voter's next payment to that gauge: a real gap, seen in the reads.
// The newest gauges take the reward of a stake withdrawn within 10 seconds: no matter for a wallet that acts by the hour.
import { selector } from '../../lib/keccak.mjs';
import { decodeWords, encodeCall, signed } from '../../lib/abi.mjs';

export const AERO = Object.freeze({
  token: '0x940181a94a35a4569e4529a3cdfb74e38fd98631', voter: '0x16613524e02ad97edfef371bc883f2f5d6c480a5',
  factories: Object.freeze(['0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a', '0xade65c38cd4849adba595a4323a8c7ddfe89716a', '0xf8f2eb4940cfe7d13603dddd87f123820fc061ef']),
});
const SIG = ['slot0()', 'liquidity()', 'feeGrowthGlobal0X128()', 'feeGrowthGlobal1X128()', 'fee()', 'unstakedFee()'], GAUGE = ['stakedLiquidity()', 'rewardGrowthGlobalX128()', 'rewardRate()', 'lastUpdated()', 'rewardReserve()', 'periodFinish()'];
export const isAero = (p) => p.dex === 'aerodrome';
export const aeroCalls = (p) => [...SIG, ...(p.gauge ? GAUGE : [])].map((s) => ({ target: p.id, data: selector(s) }));
export const aeroCount = (p) => SIG.length + (p.gauge ? GAUGE.length : 0);
// → a state row as the others' (price, tick, liquidity, fee counters, unstaked fee, fee in millionths), and the gauge's
// figures as an eighth entry: [staked liquidity, AERO counter, rate, counter's time, reserve, period end], hex but the times.
export function readAero(p, q) {
  const w = q.map((r) => (r?.ok ? decodeWords(r.data) : null)), h = (x) => x.toString(16);
  if (!w[0]?.length || w[0][0] === 0n) return w[0] ? 0 : null;
  if (w.slice(1, 6).some((x) => !x?.length)) return null;
  const row = [h(w[0][0]), Number(signed(w[0][1])), h(w[1][0]), h(w[2][0]), h(w[3][0]), Number(w[5][0]), Number(w[4][0])];
  if (p.gauge && w.slice(6, 12).every((x) => x?.length)) row.push([h(w[6][0]), h(w[7][0]), h(w[8][0]), Number(w[9][0]), h(w[10][0]), Number(w[11][0])]);
  return row;
}
export const aeroPoolCall = (factory, p) => ({ target: factory, data: encodeCall('getPool(address,address,int24)', [{ t: 'address', v: p.t0 }, { t: 'address', v: p.t1 }, { t: 'int', v: p.spacing }]) });
export const gaugeCall = (id) => ({ target: AERO.voter, data: encodeCall('gauges(address)', [{ t: 'address', v: id }]) });

// The Voter can kill a gauge. Those staked there go on being paid from the week's coins, but nobody new can stake: such gauges pay
// a fortune to almost nobody, and it cannot be had. alive-base.json: per gauge [[second, 1 | 0], …], its changes to the hour.
// (Found when the best tenth of the first Base training pass was checked: one killed gauge had made four wallets rich.)
export const aliveCall = (gauge) => ({ target: AERO.voter, data: encodeCall('isAlive(address)', [{ t: 'address', v: gauge }]) });
export const aliveAt = (list, t) => { let a = null; for (const [s, x] of list || []) { if (s > t) break; a = x; } return a; }; // null: not known, and then nobody stakes
// Asked at every midnight; a change is then looked for hour by hour. ask(gauges, t) → [1 | 0 | null]
export async function aliveList(gauges, { from, to, ask, H = 3600, log = () => {} }) {
  const out = Object.fromEntries(gauges.map((g) => [g, []])), was = new Map(); let miss = 0;
  for (let t = from; t <= to; t += 24 * H) {
    const a = await ask(gauges, t), turned = [];
    gauges.forEach((g, i) => { if (a[i] == null) { miss++; return; } if (!was.has(g)) out[g].push([t, a[i]]); else if (was.get(g)[1] !== a[i]) turned.push([g, was.get(g)[0], a[i]]); was.set(g, [t, a[i]]); });
    for (const [g, t0, x] of turned) { let lo = t0, hi = t; while (hi - lo > H) { const m = lo + Math.floor((hi - lo) / 2 / H) * H, [y] = await ask([g], m); if (y == null) break; if (y === x) hi = m; else lo = m; } out[g].push([hi, x]); }
    if (Math.round((t - from) / 86400) % 50 === 0) log(`gauges alive: day ${Math.round((t - from) / 86400)}, ${Object.values(out).filter((l) => l.at(-1)?.[1] === 0).length} killed so far, ${miss} not read`);
  }
  return out;
}
// An earlier list goes on with a later one: only what changed after its last word is added.
export function joinLives(a, b) { if (!a?.length) return b || []; const o = [...a]; for (const [t, x] of b || []) if (t > o.at(-1)[0] && x !== o.at(-1)[1]) o.push([t, x]); return o; }
