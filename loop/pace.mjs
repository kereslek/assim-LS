// The GitHub loop's pace and its Actions-minutes guard (HANDOVER.md 2.3 "Pace on GitHub"; the owner's order of 25 Dec 2026: GitHub
// at about 42,000 minutes a month was far over the normal plan's 2,000). loop.yml and watchdog.yml run this file from the code
// branch's tip, not from the pinned commit, so the pace holds whatever loop/PIN names. No imports from lib/, nothing private.
//
//   node loop/pace.mjs plan        at the start of every loop run: the pace, this month's minutes, and whether to scan now
//                                  (GITHUB_OUTPUT: go, pace, why, every_h, next_s, list_skip; GITHUB_ENV: GO, PACE)
//   node loop/pace.mjs stale-min   watchdog.yml: how old live.json may be, now, before the watchdog starts the loop (economy: older
//                                  than the current slot, so a look that GitHub makes hours late, between two slots, starts nothing)
//   node loop/pace.mjs copies [--dry-run]   watchdog.yml: starts a sealed copy when none was made for 26 hours (and the off-site
//                                  copy likewise)
//
// - loop/PACE is the one switch: `economy` or `full` (lines starting with # are notes; anything else reads as economy, the
//   cheap side). The Worker's cron reads the same file (worker/api.mjs scheduled).
// - economy: one loop run = one scan, no successor. A run that was not started by hand scans only when it is due: no good scan
//   since the current slot began (05:00, 13:00, 21:00 UTC) and none in the last 3.5 hours; otherwise it ends at once, green. So
//   whatever starts runs (the Worker, either watchdog, an old successor), there are at most three scans a day.
// - The budget guard: every plan adds up the job minutes of the last 7 days from the Actions API (each job rounded up to a whole
//   minute, as GitHub bills), × 30 / 7, and prints one public line. Projected over the budget: only the 05:00 slot counts (one
//   scan a day) until the projection is back under it. It counts from BUDGET.from (the first day of this pace); the days before
//   it are taken at the plan's pace, so neither the old heavy days nor a single first day tips it.
// - full: every run goes on, as before 25 Dec 2026; the guard only prints its line.
// Public log: the pace, minutes, times and yes/no only.
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIN = 60e3, H = 60 * MIN, D = 24 * H;
export const ECONOMY = Object.freeze({
  slots: Object.freeze([5, 13, 21]),  // UTC hours a scan is due from (clear of the off-site quiet window 00:30-03:30)
  slowSlots: Object.freeze([5]),      // over the budget: one scan a day
  scanGapMs: 3.5 * H,                 // never closer together than this (the Worker waits 4 hours: worker/api.mjs PACE)
  landsMs: 20 * MIN,                  // a slot's data is on the page about this long after the slot began (live.json next)
  listMaxAgeMs: 44 * H,               // the pool list is rebuilt from this age (every 6th scan: 48 hours; loop/lists.mjs)
  listSkip: 'gecko',                  // a rebuild leaves out the pool list's GeckoTerminal sample (8 of its 19 minutes, a cross-check)
});
export const STALE_MIN = Object.freeze({ full: 20 });
// Minutes live.json may be old at `now` before the fallback starts a run. Economy: the same rule as decide(): the slot has no scan
// and the last is not under 3.5 hours old. A fixed 300 (26 Dec 2026) let a look 6 hours late start a run that had nothing to do,
// and the Worker, which counts runs, then left the 13:00 slot alone.
export const staleMin = (pace, now) => (pace === 'full' ? STALE_MIN.full : Math.ceil(Math.max(now - slotStart(now), ECONOMY.scanGapMs) / MIN));
export const BUDGET = Object.freeze({
  month: 2000,                        // GitHub Free's Actions minutes a month
  perDay: 55,                         // the plan's pace (1,650 a month), for the days before `from`
  from: Date.UTC(2026, 11, 26),       // counted from here: 26 Dec 2026 00:00 UTC
  days: 7,
});
export const COPY_MAX_AGE_MS = 26 * H;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// ---- the switch and the slots (pure) ---------------------------------------------------------------------------------
export function readPace(text) {
  const words = String(text ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return words.length === 1 && words[0] === 'full' ? 'full' : 'economy';
}
// The latest slot start at or before t, and the first one after it.
export function slotStart(t, hours = ECONOMY.slots) {
  const day = Math.floor(t / D) * D;
  return Math.max(...[day - D, day].flatMap((d) => hours.map((h) => d + h * H)).filter((s) => s <= t));
}
export function slotAfter(t, hours = ECONOMY.slots) {
  const day = Math.floor(t / D) * D;
  return Math.min(...[day, day + D].flatMap((d) => hours.map((h) => d + h * H)).filter((s) => s > t));
}
// Whether a loop run scans now. by: who started it (loop.yml's input); lastScan: the time of the last good scan (live.json's
// readable t), null when it could not be read; over: the guard says the month is over budget.
export function decide({ pace, by, now, lastScan = null, over = false }) {
  if (pace === 'full') return { go: true, why: 'full pace' };
  if (by === 'manual') return { go: true, why: 'started by hand' };
  if (by === 'self') return { go: false, why: 'the chain of runs is off at this pace' };
  const hours = over ? ECONOMY.slowSlots : ECONOMY.slots;
  if (!isNum(lastScan)) return { go: true, why: 'the last scan is not known' };
  if (lastScan >= slotStart(now, hours)) return { go: false, why: 'this slot has its scan' };
  if (now - lastScan < ECONOMY.scanGapMs) return { go: false, why: 'the last scan is under 3.5 hours old' };
  return { go: true, why: 'due' };
}
// When the next scan's data should be on the page (live.json's next), for a scan that starts now.
export const nextData = (now, over = false) => Math.max(slotAfter(now, over ? ECONOMY.slowSlots : ECONOMY.slots), now + ECONOMY.scanGapMs) + ECONOMY.landsMs;

// ---- the minutes (pure) ----------------------------------------------------------------------------------------------
// A run's billed minutes: each job that ran, rounded up to a whole minute (a job still running: until now; a skipped one: 0).
export function jobMinutes(jobs, now) {
  let n = 0;
  for (const j of jobs || []) {
    if (!j || j.conclusion === 'skipped' || j.status === 'queued' || j.status === 'waiting' || !j.started_at) continue;
    const a = Date.parse(j.started_at), b = j.completed_at ? Date.parse(j.completed_at) : now;
    if (isNum(a) && isNum(b)) n += Math.max(1, Math.ceil((b - a) / MIN));
  }
  return n;
}
export const countedFrom = (now) => Math.max(BUDGET.from, now - BUDGET.days * D);
// { minutes counted } → the month's projection: the 7 days' minutes × 30 / 7, days before BUDGET.from at the plan's pace.
export function projection(minutes, now) {
  const days = Math.min(BUDGET.days, Math.max(0, (now - countedFrom(now)) / D));
  const month = Math.round(((minutes + BUDGET.perDay * (BUDGET.days - days)) * 30) / BUDGET.days);
  return { days, month, over: month > BUDGET.month };
}
const n0 = (x) => Math.round(x).toLocaleString('en-US');
export function guardLine(u) {
  if (!u) return 'github minutes: unread (the plan goes on)';
  const p = u.projection, short = p.days < BUDGET.days ? ` (counted from 26 Dec, ${p.days.toFixed(1)} days; the days before at the plan's pace)` : '';
  return `github minutes: ${n0(u.minutes)} in 7 days, about ${n0(p.month)} a month, budget ${n0(BUDGET.month)}${short}${u.unread ? `; ${u.unread} runs unread` : ''}${p.over ? ' · OVER: one scan a day until it is back under' : ''}`;
}

// ---- GitHub's API -------------------------------------------------------------------------------------------------------
export function api({ token, repo, base = process.env.GITHUB_API_URL || 'https://api.github.com', fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'assim-ls-pace', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const ask = async (p, init = {}, tries = 2) => {
    for (let i = 0; ; i++) {
      try {
        const r = await fetchImpl(`${base}/repos/${repo}${p}`, { ...init, headers: { ...headers, ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
        if (r.status < 500 || i + 1 >= tries) return r;
      } catch (e) { if (i + 1 >= tries) throw e; }
    }
  };
  return {
    json: async (p) => { const r = await ask(p); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); return r.json(); },
    // live.json's readable time on the data branch (the head of the sealed envelope only); null when it can't be read
    liveT: async () => {
      try {
        const r = await ask('/contents/live.json?ref=data', { headers: { accept: 'application/vnd.github.raw+json' } });
        if (r.status !== 200) return null;
        const m = /^\s*\{\s*"lock"\s*:\s*1\s*,\s*"t"\s*:\s*(\d{12,14})\b/.exec((await r.text()).slice(0, 200));
        return m ? Number(m[1]) : null;
      } catch { return null; }
    },
    dispatch: async (workflow, ref, inputs) => {
      try { return (await ask(`/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref, inputs }), headers: { 'content-type': 'application/json' } }, 1)).status === 204; } catch { return false; }
    },
  };
}
// The minutes of every workflow's jobs since `from`: { minutes, runs, unread }. Throws when the run list can't be read, or when over
// a tenth of the runs' jobs can't.
export async function minutesSince(gh, from, now, { pages = 10, lanes = 12 } = {}) {
  const runs = new Map();
  for (let page = 1; page <= pages; page++) {
    const j = await gh.json(`/actions/runs?per_page=100&page=${page}&created=${encodeURIComponent('>=' + new Date(from).toISOString().slice(0, 19) + 'Z')}`);
    if (!Array.isArray(j?.workflow_runs)) throw new Error('run list');
    for (const r of j.workflow_runs) runs.set(r.id, r);
    if (j.workflow_runs.length < 100) break;
  }
  const ids = [...runs.keys()];
  let minutes = 0, unread = 0, i = 0;
  await Promise.all(Array.from({ length: Math.min(lanes, ids.length) }, async () => {
    while (i < ids.length) {
      const id = ids[i++];
      try { const j = await gh.json(`/actions/runs/${id}/jobs?per_page=100&filter=all`); minutes += jobMinutes(j.jobs, now); } catch { unread++; }
    }
  }));
  if (unread > ids.length / 10) throw new Error('jobs');
  return { minutes, runs: ids.length, unread };
}
export async function usage(gh, now) {
  try {
    const from = countedFrom(now), u = from < now ? await minutesSince(gh, from, now) : { minutes: 0, runs: 0, unread: 0 };
    return { ...u, projection: projection(u.minutes, now) };
  } catch { return null; }
}

// ---- the commands ------------------------------------------------------------------------------------------------------
const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
export async function plan({ pace, by, mode = 'live', gh, now = Date.now(), say = console.log }) {
  if (mode !== 'live') return { go: true, pace, why: 'rehearsal' };
  const [u, lastScan] = await Promise.all([usage(gh, now), pace === 'full' ? null : gh.liveT()]);
  const over = !!u?.projection.over, d = decide({ pace, by, now, lastScan, over });
  say(guardLine(u));
  if (pace === 'full') say(`pace: full (loop/PACE): a pass every 6 minutes, run after run; started by ${by}`);
  else {
    say(`pace: economy (loop/PACE): one scan at ${(over ? ECONOMY.slowSlots : ECONOMY.slots).map((h) => `${String(h).padStart(2, '0')}:00`).join(', ')} UTC; started by ${by}; last good scan ${isNum(lastScan) ? `${Math.round((now - lastScan) / MIN)} min ago` : 'unread'}`);
    say(`scan now: ${d.go ? 'yes' : 'no'} (${d.why})${d.go ? '' : `; the next one from ${hhmm(slotAfter(now, over ? ECONOMY.slowSlots : ECONOMY.slots))} UTC`}`);
  }
  const every = over ? 24 : 24 / ECONOMY.slots.length;
  return { ...d, pace, over, ...(pace === 'full' ? {} : { every_h: every, next_s: Math.round((nextData(now, over) - now) / 1000), list_skip: ECONOMY.listSkip }) };
}
// The copies' fallback (watchdog.yml): with scans, every scan starts a sealed copy and that copy the off-site one; when neither
// has gone well for 26 hours, start it here (at most daily by itself: the crons those two workflows had are gone).
export async function copies({ gh, ref, now = Date.now(), dryRun = false, say = console.log }) {
  const out = {};
  for (const [wf, inputs] of [['backup.yml', { by: 'loop' }], ['offsite.yml', { mode: 'run' }]]) {
    let last;
    try { last = (await gh.json(`/actions/workflows/${wf}/runs?status=success&per_page=1`)).workflow_runs?.[0] ?? null; } catch { say(`${wf}: last good run unread; nothing started`); out[wf] = 'unread'; continue; }
    const age = last ? now - Date.parse(last.run_started_at || last.created_at) : Infinity, due = !(age < COPY_MAX_AGE_MS);
    if (due && wf === 'offsite.yml' && out['backup.yml'] === 'started') { say('offsite.yml: follows the copy just started'); out[wf] = 'follows'; continue; }
    const ok = due && !dryRun ? await gh.dispatch(wf, ref, inputs) : null;
    out[wf] = !due ? 'fresh' : dryRun ? 'due' : ok ? 'started' : 'refused';
    say(`${wf}: last good run ${Number.isFinite(age) ? `${(age / H).toFixed(1)} h ago` : 'none'}; ${{ fresh: 'nothing to do', due: 'would start (dry run)', started: 'started', refused: 'not started (GitHub refused)' }[out[wf]]}`);
  }
  return out;
}

async function main(argv, env = process.env) {
  const pace = (() => { try { return readPace(fs.readFileSync(fileURLToPath(new URL('./PACE', import.meta.url)), 'utf8')); } catch { return 'economy'; } })();
  if (argv[0] === 'stale-min') { console.log(staleMin(pace, Date.now())); return; }
  const gh = api({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY });
  if (argv[0] === 'copies') { await copies({ gh, ref: env.BRANCH, dryRun: argv.includes('--dry-run') }); return; }
  if (argv[0] !== 'plan') { console.log('usage: pace.mjs plan | stale-min | copies'); process.exitCode = 2; return; }
  const p = await plan({ pace, by: env.BY || 'schedule', mode: env.MODE, gh });
  const go = p.go ? 'yes' : 'no', put = (f, x) => { if (f) fs.appendFileSync(f, Object.entries(x).map(([k, v]) => `${k}=${v ?? ''}\n`).join('')); };
  put(env.GITHUB_OUTPUT, { go, pace: p.pace, every_h: p.every_h, next_s: p.next_s, list_skip: p.list_skip });
  put(env.GITHUB_ENV, { GO: go, PACE: p.pace });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
