// What the page showed for each pool, once a UTC day (db/schema.sql migration 4, table pool_score_day; docs/DATA.md "D1 scores: what
// the page showed"; the owner's yes to "a small table that saves each pool's score and APR once a day", 25 Dec 2026). The archive
// (lib/d1.mjs) keeps what a pool did; this keeps what the scanner said about it that day, so a later question ("what did we show for
// this pool on 5 December, and was it right?") has an answer: per window (24h, 7d, 30d) the gem, the fee, net and aggregator APRs,
// the days it covered and its flags, with the TVL, the failed and unrun checks and warnings counted, the scan's time and the code.
// - One row a pool a UTC day (the scan's own day): that day's LAST scan. A later scan of the same day replaces the whole row (null
//   included: a figure the last scan could not read was a "—" on the page, never the morning's figure, never 0) and adds 1 to
//   revisions. The guard is the upsert's own WHERE (a later scan_at only), and the day is worked out from scan_at, so nothing but a
//   scan of that day can touch its row: a finished day never changes. A pool the day's last scan no longer listed keeps the row of
//   the last scan that did (its scan_at says which).
// - When it writes (dueAt): at the economy pace (hours between scans) every scan. At the full pace (a pass about every 6 minutes)
//   the first pass of each slot of the day (00:00, 06:00, 12:00, 18:00, 23:00, 23:40 UTC): at most 6 writes a day, the last one within
//   the day's last 20 minutes, the earlier ones so that a loop that stops leaves that day's latest slot and not nothing.
// - Budgets: a pool's row is one row written. At most SCORE.daily rows a UTC day (meta 'sw:<day>': n = the rows, v = the last whole
//   write's scan time), and never past LIMITS.daily on the account's own count (meta 'w:<day>', which these rows are added to, so
//   the archive's and the raw tables' writers see them). They may use the archive's last 12,000 (LIMITS.reserve), as the passes'
//   hours do (about 7,200 a day): a day's scores cannot be read again later, and both fit. Before 18:00 UTC a write leaves room for
//   another of its size, so an early write never takes the day's last one's place.
// - Public market figures only: never a watch flag, an owner field, a wallet or an amount held; a pool whose id or token is one of
//   the owner's leak-sensitive strings is never written (lib/d1.mjs archivePools, the archive's own rule). The public line gives the
//   pools in the pass, never how many were stored (the difference would say something about the owner's list).
// - Never fails a pass: every call returns one public line; a database without migration 4 is a line and nothing written.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DB_NAME, DAY, HOUR, LIMITS, D1Error, archivePools, dayOf, makeClient, poolKeys, poolStatements, sqlNum, sqlStr, statements } from './d1.mjs';

export const SCORE_TABLE = 'pool_score_day', SCORE_SCHEMA = 4;
export const SCORE = Object.freeze({
  slots: Object.freeze([0, 6, 12, 18, 23, 23 + 40 / 60]), // UTC hours: at the full pace the first pass from each writes
  lateFromHour: 18,   // before it a write leaves room for one more of its size
  daily: 4_000,       // rows a UTC day (300 pools × 6 writes = 1,800; with the hours' 7,200 under LIMITS.reserve)
  passMs: 15_000,     // no new request after this long
  digits: 5,          // an APR's significant digits (the page shows fewer)
});
export const SCORE_WINDOWS = Object.freeze(['24h', '7d', '30d']);
// A window's flags, added together (null: the page had no figures for the window at all; 0: none of these)
export const FLAGS = Object.freeze({
  short: 1,        // it covered fewer days than its name ("4 OF 7 D"; days_* says how many)
  unproven: 2,     // its fees were held back: nothing proved the days they rested on (lib/windows.mjs)
  oneOff: 4,       // most of the day's fees from one trader
  unconfirmed: 8,  // a first good day, with no history behind it
  unchecked: 16,   // a safety check did not run: the gem was capped at 40
  mapGap: 32,      // the fee APR by today's map (the figure before 26 Dec 2026) is 2x or more off the position's own (lib/ownfees.mjs)
  doubt: 64,       // the window holds days whose fees do not bear out the fee counters: a floor, or (fee APR null) too many for a figure
});
const TAGS = Object.freeze({ 'one-off': FLAGS.oneOff, unconfirmed: FLAGS.unconfirmed, unchecked: FLAGS.unchecked });

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const round = (x, d = SCORE.digits) => (isNum(x) ? Number(x.toPrecision(d)) : null);
const count = (xs, f) => (Array.isArray(xs) ? xs.filter(f).length : null);
const fmt = (n) => Number(n).toLocaleString('en-US');

// The commit of the code that runs (the pinned checkout's HEAD), 7 characters, or null: which maths made the row. Two rows of two
// commits compare fairly when no maths changed between them (docs/DATA.md gives the git command).
export function codeVersion(root = fileURLToPath(new URL('..', import.meta.url))) {
  try {
    const sha = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : null;
  } catch { return null; }
}

// ---- the rows ------------------------------------------------------------------------------------------------------
const WIN_COLS = Object.freeze(['gem', 'fee_apr', 'net_apr', 'agg_apr', 'days', 'flags']);
export const SCORE_COLS = Object.freeze(['scan_at', 'code', 'stale_at', 'tvl_usd', 'checks_failed', 'checks_unrun', 'warnings', ...SCORE_WINDOWS.flatMap((w) => WIN_COLS.map((c) => `${c}_${w}`))]);
const INTS = new Set(['scan_at', 'stale_at', 'checks_failed', 'checks_unrun', 'warnings', ...SCORE_WINDOWS.flatMap((w) => [`gem_${w}`, `flags_${w}`])]);

function windowCols(w, k) {
  if (!w || typeof w !== 'object') return Object.fromEntries(WIN_COLS.map((c) => [`${c}_${k}`, null]));
  const tags = Array.isArray(w.gem?.tags) ? w.gem.tags : [];
  return {
    [`gem_${k}`]: isNum(w.gem?.total) ? Math.round(w.gem.total) : null,
    [`fee_apr_${k}`]: round(w.feeApr), [`net_apr_${k}`]: round(w.net), [`agg_apr_${k}`]: round(w.aggApr),
    [`days_${k}`]: isNum(w.days) ? Math.round(w.days * 100) / 100 : null,
    [`flags_${k}`]: (w.partial === true ? FLAGS.short : 0) + (w.unproven != null ? FLAGS.unproven : 0) + (isNum(w.mapGap) ? FLAGS.mapGap : 0) + (isNum(w.doubt) ? FLAGS.doubt : 0) + Object.entries(TAGS).reduce((n, [t, bit]) => n + (tags.includes(t) ? bit : 0), 0),
  };
}

// live.json's pools (docs/DATA.md "Pool") → [{ pool_id, day_utc, meta (the pools table's row), ...SCORE_COLS }], sorted by id; t: the
// scan's time (ms). An unread figure is null.
export function scoreRows(live, { t, code = null, exclude = [] } = {}) {
  if (!isNum(t)) return [];
  const pools = (Array.isArray(live) ? live : []).filter((p) => p && typeof p.id === 'string'), by = new Map(pools.map((p) => [p.id.toLowerCase(), p]));
  const scan = Math.floor(t / 1000), day = dayOf(scan * 1000);
  return archivePools(Object.fromEntries([...by.keys()].map((id) => [id, {}])), pools, exclude).map(({ id, meta }) => {
    const p = by.get(id), why = SCORE_WINDOWS.map((k) => p.w?.[k]?.gem?.why).find((x) => Array.isArray(x?.wn));
    return {
      pool_id: id, day_utc: day, meta,
      scan_at: scan, code: typeof code === 'string' && /^[0-9a-f]{7}$/.test(code) ? code : null, stale_at: isNum(p.stale) ? Math.floor(p.stale / 1000) : null,
      tvl_usd: round(p.tvlUsd, 6), checks_failed: count(p.checks, (c) => c?.ok === false), checks_unrun: count(p.checks, (c) => c?.ok == null), warnings: why ? why.wn.length : null,
      ...Object.assign({}, ...SCORE_WINDOWS.map((k) => windowCols(p.w?.[k], k))),
    };
  });
}

// ---- statements ----------------------------------------------------------------------------------------------------
const HEAD = `INSERT INTO ${SCORE_TABLE} (pool_key, day_utc, ${SCORE_COLS.join(', ')}, written_at) VALUES `;
const TAIL = ` ON CONFLICT (pool_key, day_utc) DO UPDATE SET ${SCORE_COLS.map((c) => `${c} = excluded.${c}`).join(', ')}, `
  + `revisions = ${SCORE_TABLE}.revisions + 1, written_at = excluded.written_at WHERE excluded.scan_at > ${SCORE_TABLE}.scan_at`;
const lit = (c, v) => (c === 'code' ? sqlStr(v, 7) : INTS.has(c) ? (Number.isSafeInteger(v) ? String(v) : 'NULL') : sqlNum(v));
// rows with their pool_key; a row without one, or whose day is not its scan's own, is never sent
export const scoreStatements = (rows, nowS, o) => statements(rows.filter((r) => Number.isInteger(r.pool_key) && Number.isInteger(r.scan_at) && r.day_utc === dayOf(r.scan_at * 1000))
  .map((r) => `(${r.pool_key},${sqlStr(r.day_utc)},${SCORE_COLS.map((c) => lit(c, r[c])).join(',')},${Math.floor(nowS)})`), HEAD, TAIL, o);

// ---- when ------------------------------------------------------------------------------------------------------------
export const slotOf = (ms) => { const h = (ms % DAY) / HOUR; return SCORE.slots.filter((s) => h >= s - 1e-9).length - 1; };
// Is the scan at `now` (ms) written? last: the scan time (ms) of the day's last whole write, null for none; everyH: hours between
// scans (0: the full pace).
export function dueAt(now, last = null, everyH = 0) {
  if (!isNum(last) || dayOf(last) !== dayOf(now)) return true;
  if (now <= last) return false; // this scan, or a later one, is in
  return everyH > 0 || slotOf(now) > slotOf(last);
}

// ---- the pass's write (scripts/scan.mjs, after live.json is written) -------------------------------------------------------
const hm = (ms) => new Date(ms).toISOString().slice(11, 16);
const wrote = (r) => (isNum(r?.meta?.rows_written) ? r.meta.rows_written : isNum(r?.meta?.changes) ? r.meta.changes : 0);
export async function scorePass({ env = process.env, live = [], exclude = [], now = Date.now(), everyH = 0, code = undefined, clock = Date.now, fetchImpl, sleep, budget = {} } = {}) {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return { line: 'd1 scores: skipped', skipped: true };
  const B = { daily: SCORE.daily, account: LIMITS.daily, ...budget };
  const out = { sent: 0, written: 0, pools: 0, cut: null, whole: false };
  try {
    const deadline = clock() + SCORE.passMs, nowS = Math.floor(clock() / 1000), today = dayOf(now);
    const c = makeClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), timeoutMs: 15_000, tries: 2 });
    const db = await c.findDb(DB_NAME);
    if (!db) throw new D1Error('nodb');
    const m = new Map((await c.raw(db, `SELECT k, v, n FROM meta WHERE k IN (${sqlStr('w:' + today)}, ${sqlStr('sw:' + today)}) UNION ALL SELECT 'schema', NULL, MAX(version) FROM schema_migrations`)).rows.map((r) => [r[0], { v: r[1], n: Number(r[2]) || 0 }]));
    if ((m.get('schema')?.n ?? 0) < SCORE_SCHEMA) return { ...out, waiting: true, line: `d1 scores: waiting for migration ${SCORE_SCHEMA} (d1 setup); nothing written` };
    const lastS = Number(m.get('sw:' + today)?.v), last = lastS > 0 ? lastS * 1000 : null;
    if (!dueAt(Math.floor(now / 1000) * 1000, last, everyH)) return { ...out, held: true, line: `d1 scores: held (${today} has its scan of ${hm(last)} UTC)` };
    const rows = scoreRows(live, { t: now, code: code === undefined ? codeVersion() : code, exclude });
    let left = Math.min(B.daily - (m.get('sw:' + today)?.n ?? 0), B.account - (m.get('w:' + today)?.n ?? 0)), newPools = 0;
    const send = async (stmts, room = 0) => {
      for (const s of stmts) {
        if (clock() > deadline) { out.cut = 'time'; return false; }
        if (s.rows + room > left) { out.cut = 'budget'; return false; }
        const w = wrote(await c.query(db, s.sql));
        left -= w; out.sent += s.rows; out.written += w;
      }
      return true;
    };
    try {
      let keys = await poolKeys(c, db, rows.map((r) => r.pool_id));
      const fresh = rows.filter((r) => !keys.has(r.pool_id)); // a pool the archive has no history of yet: its pools row first
      if (fresh.length && await send(poolStatements(fresh.map((r) => r.meta), nowS))) keys = await poolKeys(c, db, rows.map((r) => r.pool_id));
      newPools = out.written;
      const mine = rows.filter((r) => keys.has(r.pool_id)).map((r) => ({ ...r, pool_key: keys.get(r.pool_id) }));
      const early = new Date(now).getUTCHours() < SCORE.lateFromHour;
      out.sent = 0;
      if (!out.cut) out.whole = await send(scoreStatements(mine, nowS), early ? mine.length : 0);
      out.pools = mine.length;
    } finally { // what was written counts against the day's budgets, also after an error
      if (out.written > 0 || out.whole) {
        const v = out.whole ? sqlStr(String(Math.floor(now / 1000))) : 'NULL';
        await c.query(db, `INSERT INTO meta (k, v, n) VALUES (${sqlStr('w:' + today)}, NULL, ${out.written}), (${sqlStr('sw:' + today)}, ${v}, ${out.written}) `
          + 'ON CONFLICT (k) DO UPDATE SET v = COALESCE(excluded.v, meta.v), n = COALESCE(meta.n, 0) + excluded.n');
      }
    }
    const scan = `${today}, the scan of ${hm(now)} UTC (${fmt((live || []).length)} pools in the pass)`;
    return { ...out, newPools, line: out.whole ? `d1 scores: saved for ${scan}` : `d1 scores: ${out.sent ? 'saved in part' : 'not saved'} for ${scan} · stopped by the ${out.cut} cap` };
  } catch (e) {
    const cat = e instanceof D1Error ? e.category : 'internal';
    return { ...out, line: `d1 scores: error ${cat}`, error: cat };
  }
}

// ---- was it right? (scripts/d1.mjs score-check; docs/DATA.md has the one-pool query) ----------------------------------------
// A past day's rows against what the pools then earned: pool_day's fees ÷ TVL over the `ahead` UTC days after it, as an APR (the
// aggregator APR's own terms: whole pool, fees ÷ TVL). The fee APR shown at the suggested range moves with the pool's
// fees while the liquidity at the price stays, so earned ÷ shown is roughly the same ratio for it. A day with no fee or TVL figure, or an unconfirmed fee spike, is left out (never 0).
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export function accuracySql(day, ahead = 7) {
  if (!DAY_RE.test(day) || !Number.isInteger(ahead) || ahead < 1 || ahead > 90) throw new D1Error('request');
  const from = sqlStr(day), to = sqlStr(dayOf(Date.parse(day) + ahead * DAY));
  return `SELECT ${SCORE_WINDOWS.flatMap((w) => ['gem', 'fee_apr', 'net_apr', 'agg_apr'].map((c) => `s.${c}_${w}`)).join(', ')}, s.code, COUNT(d.day_utc), SUM(d.fees_usd), SUM(d.tvl_usd) `
    + `FROM pools AS p CROSS JOIN ${SCORE_TABLE} AS s ON s.pool_key = p.pool_key AND s.day_utc = ${from} `
    + `LEFT JOIN pool_day AS d ON d.pool_id = p.pool_id AND d.day_utc > ${from} AND d.day_utc <= ${to} AND d.fees_usd IS NOT NULL AND d.tvl_usd > 0 AND COALESCE(d.fees_unconfirmed, 0) = 0 `
    + 'GROUP BY p.pool_key';
}
const quant = (xs, q) => { const s = xs.filter(isNum).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };
const ranks = (xs) => { const s = xs.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]), r = []; for (let i = 0; i < s.length;) { let j = i; while (j < s.length && s[j][0] === s[i][0]) j++; for (let k = i; k < j; k++) r[s[k][1]] = (i + j - 1) / 2; i = j; } return r; };
function spearman(xs, ys) {
  if (xs.length < 10) return null;
  const a = ranks(xs), b = ranks(ys), m = (xs.length - 1) / 2;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) { sab += (a[i] - m) * (b[i] - m); saa += (a[i] - m) ** 2; sbb += (b[i] - m) ** 2; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null;
}
export const BANDS = Object.freeze([['60 or more', 60, 101], ['40 to 59', 40, 60], ['under 40', 0, 40]]);
// rows: accuracySql's. → { rows, short (too few settled days after it), codes, w: { <window>: { n, p10, p50, p90, within, rho, bands: [{ label, n, p50 }] } } }
export function accuracy(rows, { ahead = 7 } = {}) {
  const need = Math.ceil(ahead / 2), n0 = SCORE_WINDOWS.length * 4, st = { rows: rows.length, short: 0, codes: new Set(rows.map((r) => r[n0]).filter(Boolean)).size, w: {} };
  const seen = rows.map((r) => ({ r, earned: Number(r[n0 + 1]) >= need && r[n0 + 2] != null && Number(r[n0 + 3]) > 0 ? (365 * Number(r[n0 + 2])) / Number(r[n0 + 3]) : null }));
  st.short = seen.filter((x) => x.earned == null).length;
  SCORE_WINDOWS.forEach((w, i) => {
    const xs = seen.filter((x) => x.earned != null && isNum(x.r[4 * i + 3]) && x.r[4 * i + 3] > 0).map(({ r, earned }) => {
      const [gem, fee, net, agg] = r.slice(4 * i, 4 * i + 4), ratio = earned / agg;
      return { gem, ratio, net: isNum(fee) && isNum(net) ? fee * ratio - (fee - net) : null }; // the net it would have been: the fees it then earned, the costs as shown
    });
    const g = xs.filter((x) => isNum(x.gem) && isNum(x.net));
    st.w[w] = { n: xs.length, p10: quant(xs.map((x) => x.ratio), 0.1), p50: quant(xs.map((x) => x.ratio), 0.5), p90: quant(xs.map((x) => x.ratio), 0.9), within: xs.filter((x) => x.ratio >= 0.75 && x.ratio <= 1.25).length,
      rho: spearman(g.map((x) => x.gem), g.map((x) => x.net)), bands: BANDS.map(([label, a, b]) => { const y = xs.filter((x) => isNum(x.gem) && x.gem >= a && x.gem < b); return { label, n: y.length, p50: y.length >= 5 ? quant(y.map((x) => x.ratio), 0.5) : null }; }) };
  });
  return st;
}
const x2 = (x) => (x == null ? '—' : x.toFixed(2));
export function accuracyLines(st, day, ahead) {
  return [`${day}: ${fmt(st.rows)} pools' rows (${st.codes} code version${st.codes === 1 ? '' : 's'}); ${fmt(st.short)} with under ${Math.ceil(ahead / 2)} of the next ${ahead} days settled in the archive, left out`,
    ...SCORE_WINDOWS.map((w) => { const s = st.w[w];
      return `${w} APR shown against the next ${ahead} days (earned ÷ shown, whole-pool fees ÷ TVL): ${fmt(s.n)} pools, median ${x2(s.p50)}, p10 ${x2(s.p10)}, p90 ${x2(s.p90)}, within 25% ${s.n ? Math.round((100 * s.within) / s.n) : 0}%; `
        + `rank correlation of the score with the net then earned ${x2(s.rho)}; by score: ${s.bands.map((b) => `${b.label} ${fmt(b.n)} pools ${x2(b.p50)}`).join(', ')}`; })];
}

// ---- the check of the table itself (scripts/d1.mjs verify): counts only --------------------------------------------------------
// live, t: the restored live.json's pools and time (null: not compared). Its rows are compared column by column with the ones D1
// holds of that very scan; a scan D1 holds no row of (not one of the day's writes, or replaced since) is not compared.
const same = (a, b) => a === b || (isNum(a) && isNum(b) && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)));
export async function verifyScores(c, db, { live = null, t = null, exclude = [] } = {}) {
  const v = Number((await c.raw(db, 'SELECT MAX(version) FROM schema_migrations')).rows[0]?.[0]) || 0;
  if (v < SCORE_SCHEMA) return { ok: true, lines: [`${SCORE_TABLE}: not there yet (schema version ${v}; it comes with migration ${SCORE_SCHEMA}: d1 setup)`] };
  const gems = SCORE_WINDOWS.map((w) => `gem_${w} NOT BETWEEN 0 AND 100`).join(' OR ');
  const [n, days, a, b, codes, replaced, offDay, offGem, orphan] = (await c.raw(db, `SELECT COUNT(*), COUNT(DISTINCT day_utc), MIN(day_utc), MAX(day_utc), COUNT(DISTINCT code), COUNT(CASE WHEN revisions > 0 THEN 1 END), `
    + `COUNT(CASE WHEN date(scan_at, 'unixepoch') <> day_utc THEN 1 END), COUNT(CASE WHEN ${gems} THEN 1 END), COUNT(CASE WHEN pool_key NOT IN (SELECT pool_key FROM pools) THEN 1 END) FROM ${SCORE_TABLE}`)).rows[0].map((x) => (typeof x === 'string' ? x : Number(x) || 0));
  const bad = offDay + offGem + orphan;
  const lines = [`${SCORE_TABLE}: ${fmt(n)} rows over ${fmt(days)} days (${a || '—'} to ${b || '—'}), ${fmt(codes)} code versions, ${fmt(replaced)} replaced by a later scan of their day; `
    + `a scan outside its row's day ${fmt(offDay)}, a score outside 0 to 100 ${fmt(offGem)}, a pool not in pools ${fmt(orphan)}: ${bad ? 'FAIL' : 'pass'}`];
  if (!live || !isNum(t)) return { ok: !bad, lines };
  const want = new Map(scoreRows(live, { t, exclude }).map((r) => [r.pool_id, r])), scan = Math.floor(t / 1000), cols = SCORE_COLS.filter((x) => x !== 'code');
  const got = (await c.raw(db, `SELECT p.pool_id, ${cols.map((x) => `s.${x}`).join(', ')} FROM pools AS p CROSS JOIN ${SCORE_TABLE} AS s ON s.pool_key = p.pool_key AND s.day_utc = ${sqlStr(dayOf(t))} WHERE s.scan_at = ${scan}`)).rows;
  if (!got.length) return { ok: !bad, lines: [...lines, `${SCORE_TABLE} against the newest live.json: that scan is not the one stored for its day; not compared`] };
  const eq = got.filter((r) => { const w = want.get(r[0]); return w && cols.every((x, i) => same(r[i + 1] ?? null, w[x])); }).length;
  const ok = eq === got.length && got.length === want.size;
  return { ok: !bad && ok, lines: [...lines, `${SCORE_TABLE} against the newest live.json (the same scan): ${ok ? 'every row the same, column by column: pass' : `${fmt(eq)} rows the same, ${fmt(got.length - eq)} differ, ${fmt(Math.max(0, want.size - got.length))} missing: FAIL`}`] };
}
