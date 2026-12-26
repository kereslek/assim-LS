// What if things go wrong? The same wallet, the same months, with one of these on top. Decisions stay the wallet's own.
import { rnd } from './policies.mjs';

export const STRESS = Object.freeze({
  sandwiched: 'every swap comes out 1% worse', refused: 'one transaction in ten fails or lands an hour late',
  blackout: '24 hours unable to act, at the worst day of the normal run', wash: 'four fifths of the volume of its best pool was wash trading and stops when it enters',
});
export const sandwiched = (slip = 0.01) => ({ slip, filter: (w, acts) => acts });
// Half of the unlucky tenth is refused outright (the rules may ask again an hour later), half is carried out an hour late.
export function refused(seed = 1, share = 0.1) {
  let late = [];
  return { filter(w, acts, h) {
    const go = late.filter((a) => a.do === 'open' || w.pos.some((q) => q.id === a.id)); late = []; const names = new Set(go.map((a) => a.id));
    for (const [i, a] of acts.entries()) { if (a.id != null && names.has(a.id)) continue; const x = rnd('refused', seed, w.id, h + Math.round(w.D.hours[0] / 3600), i); if (x < share / 2) continue; if (x < share) late.push(a); else go.push(a); }
    return go;
  } };
}
// from, to: hours since 1970. The worst day: the 24 hours in which the normal run lost most.
export const blackout = (from, hours = 24) => ({ filter: (w, acts, h) => { const t = h + Math.round(w.D.hours[0] / 3600); return t >= from && t < from + hours ? [] : acts; } });
export function worstDay(series) { let at = null, d = Infinity; for (let i = 24; i < series.length; i++) { const x = series[i][1] - series[i - 24][1]; if (x < d) { d = x; at = series[i - 24][0]; } } return at; }
export const wash = (pool, real = 0.2) => ({ filter: (w, acts) => acts, wash: (id) => (id === pool ? real : 1) });
export function bestPool(closed) { const m = new Map(); for (const q of closed) m.set(q.p, (m.get(q.p) || 0) + q.feeUsd + (q.rewUsd || 0)); return [...m].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; }
