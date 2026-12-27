// The simulator's calendar: the training period, the pilot month and the locked final exam.
// The exam is locked in code: every reader (net.mjs) and every loader (dataset.mjs) calls assertOpen, which throws for any
// moment in the exam unless the run was started with the exam opened on purpose (SIM_EXAM=open), once, at the very end.
export const HOUR = 3600, DAY = 86400; // seconds
const utc = (y, m, d) => Date.UTC(y, m - 1, d) / 1000;

export const TRAIN_FROM = utc(2025, 12, 26); // 12 months before the owner's request
export const EXAM_FROM = utc(2026, 9, 26);   // the last 3 months: locked
export const EXAM_TO = utc(2026, 12, 26);
export const PILOT = Object.freeze({ from: utc(2026, 8, 27), to: EXAM_FROM }); // the last 30 complete days before the exam
export const WARMUP_DAYS = 30; // history a decision may look back on, collected before the first simulated hour

export const examOpen = (env = process.env) => env.SIM_EXAM === 'open';
export class ExamLocked extends Error { constructor(t) { super(`exam period is locked: ${new Date(t * 1000).toISOString()} is on or after ${new Date(EXAM_FROM * 1000).toISOString()}`); this.name = 'ExamLocked'; } }
// t in seconds. The exam's first instant (the end of the last training hour) is allowed: it closes the last hour.
export function assertOpen(t, env = process.env) {
  if (!(typeof t === 'number' && Number.isFinite(t))) throw new Error('no time given');
  if (t > EXAM_FROM && !examOpen(env)) throw new ExamLocked(t);
  return t;
}
// The training year in months that run from the 26th; each is loaded with the 30 days before it. FIRST is the first warm-up day.
const m26 = (y, m) => utc(y, m, 26);
const months = (l) => Object.freeze(l.map(([y, m]) => Object.freeze({ id: `${y}-${String(m).padStart(2, '0')}`, from: m26(y, m), to: m === 12 ? m26(y + 1, 1) : m26(y, m + 1) })));
export const MONTHS = months([[2025, 12], [2026, 1], [2026, 2], [2026, 3], [2026, 4], [2026, 5], [2026, 6], [2026, 7], [2026, 8]]);
export const EXAM_MONTHS = months([[2026, 9], [2026, 10], [2026, 11]]);
export const FIRST = m26(2025, 11);
// What a run is about (SIM_PERIOD): the training year; `dry`, its last quarter treated as if it were the exam, to rehearse it;
// or the exam itself, which every reader still refuses unless SIM_EXAM=open. RUN_FIRST: the first moment its months look back to.
export const PERIODS = Object.freeze({ train: MONTHS, dry: Object.freeze(MONTHS.slice(-3)), exam: EXAM_MONTHS });
export const PERIOD = process.env.SIM_PERIOD || 'train';
if (!PERIODS[PERIOD]) throw new Error('no such period: ' + PERIOD);
export const RUN = PERIODS[PERIOD], RUN_FIRST = PERIOD === 'train' ? FIRST : RUN[0].from - 37 * DAY; // 30 days of history and the week the sample rule looks back on
export const isoH = (t) => new Date(t * 1000).toISOString().slice(0, 13); // 2026-08-27T05
