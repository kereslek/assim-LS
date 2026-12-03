// The D1 archive's jobs (.github/workflows/d1.yml, lib/d1.mjs, docs/DATA.md "D1 archive"):
//   node scripts/d1.mjs check    does the token work; does the database assim-ls-archive exist (yes/no)
//   node scripts/d1.mjs setup    create assim-ls-archive if missing; apply db/schema.sql's migrations not applied yet
//   node scripts/d1.mjs import   the sweep over the restored history.json (publish-data --restore first): every pool's days
//                                and settled hours D1 lacks or holds from a worse source, within the day's write budget
//   node scripts/d1.mjs verify   row counts and date ranges per table; N random pool-days of history.json against D1
//   node scripts/d1.mjs audit    the history's sanity gates (lib/sanity.mjs) on the archive: how many rows hold a figure the
//                                gates refuse (above $50B, fees above 10× the TVL, and with the restored history.json the
//                                days it refused a figure on: a pool price off market, the counters far above the volume); read-only
//   node scripts/d1.mjs fix      the same, nulling those fields (figure, source, rank) within the day's write budget; run
//                                only on the owner's yes, after a pass of the gated scanner rewrote history.json
// Needs CF_ACCOUNT_ID and CF_API_TOKEN (and LOCK_PASSPHRASE for import, verify, audit and fix). Prints yes/no, counts, dates
// and category words only: never the account, the token, the database id, a pool, an amount or an API message.
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DB_NAME, DAY, HOUR, LIMITS, D1Error, archivePools, compareDays, compareLines, dayOf, dayRows, makeClient, migrate, rankOf, RANK, sqlStr, sync, sanityFix, sanityLines } from '../lib/d1.mjs';

const fmt = (n) => Number(n).toLocaleString('en-US');
const hourText = (h) => (h == null ? '—' : new Date(Number(h) * HOUR).toISOString().slice(0, 13) + ':00Z');

// The restored market files (out/data, scripts/publish-data.mjs --restore), opened inside Actions only.
async function market() {
  const { openLock } = await import('../lib/lock.mjs');
  const { openStore } = await import('../lib/store.mjs');
  const { loadConfig } = await import('../lib/config.mjs');
  const { keys } = openLock();
  const store = openStore({ keys });
  const { unpackGt } = await import('../lib/feehist.mjs');
  const h = store.get('history.json'), l = store.get('live.json');
  if (!h?.pools) throw new D1Error('nohistory');
  let gt = null;
  try { gt = unpackGt(store.get('snapshots.json')?.gt); } catch { gt = null; } // the candle cache: how each day was valued
  return { history: h.pools, live: l?.pools || [], exclude: loadConfig({ keys }).config.leakSensitive || [], gt, t: h.t };
}

async function dbOf(c, say) {
  const db = await c.findDb(DB_NAME);
  say(`database ${DB_NAME} exists: ${db ? 'yes' : 'no'}`);
  return db;
}

export async function run(mode, { env = process.env, say = (s) => console.log(`d1 ${mode}: ${s}`), fetchImpl, load = market, sample = Number(env.D1_SAMPLE) > 0 ? Math.min(2000, Number(env.D1_SAMPLE)) : 1000, now = Date.now() } = {}) {
  const c = makeClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, ...(fetchImpl ? { fetchImpl } : {}) });
  if (mode === 'check') {
    const ok = await c.verify();
    say(`token works: ${ok ? 'yes' : 'no'}`);
    if (!ok) return 1;
    const db = await dbOf(c, say);
    if (db) {
      let v = null;
      try { v = (await c.raw(db, 'SELECT MAX(version) FROM schema_migrations')).rows[0]?.[0] ?? null; } catch { v = null; }
      say(`schema version: ${v ?? 'none yet'}`);
    }
    return 0;
  }
  if (mode === 'setup') {
    let db = await c.findDb(DB_NAME);
    if (db) say(`database ${DB_NAME}: already there`);
    else { db = await c.createDb(DB_NAME); say(`database ${DB_NAME}: created`); }
    const m = await migrate(c, db);
    say(`schema: ${m.applied} migration${m.applied === 1 ? '' : 's'} applied now, version ${m.version} of ${m.known} known`);
    const t = (await c.raw(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pools', 'pool_day', 'pool_hour', 'meta', 'schema_migrations')")).rows.length;
    say(`tables present: ${t} of 5`);
    return t === 5 ? 0 : 1;
  }
  if (mode === 'import') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    const m = await load();
    const t0 = Date.now();
    const r = await sync(c, db, { ...m, now, sweep: true, fromGroup: 0, deadline: t0 + 25 * 60e3 });
    say(`${fmt(r.pools)} pools; written: ${fmt(r.poolRows)} pool rows, ${fmt(r.days)} day rows, ${fmt(r.hours)} hour rows (sent ${fmt(r.daysSent)} day and ${fmt(r.hoursSent)} hour rows D1 lacked or held from a worse source)`);
    say(`groups done ${r.groupsDone} of ${r.groups}${r.cut ? `; stopped by the ${r.cut} cap: run import again${r.cut === 'budget' ? ' after 00:00 UTC (the day\'s write budget)' : ''}, it resumes` : '; complete'}; ${Math.round((Date.now() - t0) / 1000)} s, ${c.stats.calls} calls`);
    return 0;
  }
  if (mode === 'verify') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    const q = (await c.raw(db, 'SELECT (SELECT COUNT(*) FROM pools), (SELECT COUNT(*) FROM pool_day), (SELECT MIN(day_utc) FROM pool_day), (SELECT MAX(day_utc) FROM pool_day), '
      + '(SELECT COUNT(*) FROM pool_hour), (SELECT MIN(hour) FROM pool_hour), (SELECT MAX(hour) FROM pool_hour), (SELECT COUNT(*) FROM pool_day WHERE revisions > 0), '
      + "(SELECT COUNT(*) FROM pool_day WHERE fees_rank = 3), (SELECT COUNT(*) FROM pool_day WHERE fees_rank = 2), (SELECT COUNT(*) FROM pool_day WHERE fees_rank = 1), (SELECT n FROM meta WHERE k = " + sqlStr('w:' + dayOf(now)) + ')')).rows[0] || [];
    const [pools, days, dMin, dMax, hours, hMin, hMax, revised, ds, dx, de, wToday] = q;
    say(`pools ${fmt(pools)}; pool_day ${fmt(days)} rows (${dMin ?? '—'} to ${dMax ?? '—'}; fees from swaps ${fmt(ds)}, counters ${fmt(dx)}, estimated ${fmt(de)}, unread ${fmt(days - ds - dx - de)}; revised ${fmt(revised)}); `
      + `pool_hour ${fmt(hours)} rows (${hourText(hMin)} to ${hourText(hMax)}); written today ${fmt(wToday ?? 0)} of the ${fmt(LIMITS.daily)} budget`);
    // the cross-check: random pool-days over 4 days old (a newer day may still gain its candle's prices), D1 against history.json
    // over the pools D1 holds days of (an import a budget cut leaves the rest to its next run; coverage says how far it is)
    const m = await load();
    const cutoff = Math.floor(now / DAY) * DAY - 4 * DAY;
    const held = new Set((await c.raw(db, 'SELECT pool_id FROM pool_day GROUP BY pool_id')).rows.map((x) => x[0]));
    const ps = archivePools(m.history, m.live, m.exclude, m.gt);
    say(`coverage: D1 holds days of ${fmt(ps.filter((p) => held.has(p.id)).length)} of the ${fmt(ps.length)} pools in history.json${ps.every((p) => held.has(p.id)) ? '' : ' (the import resumes with its next run or the loop\'s daily sweep)'}`);
    const cand = ps.filter((p) => held.has(p.id)).flatMap((p) => dayRows(p.id, p.hp, p.rate, p.valuedAt, p.dyn)).filter((r) => Date.parse(r.day_utc) < cutoff);
    for (let i = cand.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [cand[i], cand[j]] = [cand[j], cand[i]]; }
    const pick = cand.slice(0, sample), got = new Map();
    for (let i = 0; i < pick.length; i += 50) {
      const part = pick.slice(i, i + 50);
      const sql = 'SELECT pool_id, day_utc, fees_usd, fees_src, volume_usd, volume_src, tvl_usd, tvl_src, price, valued, written_at FROM pool_day WHERE '
        + part.map((r) => `(pool_id = ${sqlStr(r.pool_id, 66)} AND day_utc = ${sqlStr(r.day_utc)})`).join(' OR ');
      for (const x of (await c.raw(db, sql)).rows) got.set(`${x[0]}|${x[1]}`, x);
    }
    const st = compareDays(pick, got, { now });
    for (const l of compareLines(st)) say(l);
    const { match, revalued, behind, differ, missing } = st;
    say(`cross-check: ${pick.length} random pool-days of those pools (of ${fmt(cand.length)} over 4 days old): ${match} match, ${revalued} revalued consistently (D1 keeps the first figure at a pass's prices), `
      + `${behind} behind (a better source or the day's close since: the next sweep), ${differ} differ, ${missing} missing${m.gt ? '' : ' (no candle cache: every day counted as valued at a pass\'s prices)'}`);
    const ok = pick.length > 0 && differ === 0 && missing === 0;
    say(ok ? 'PASS' : 'FAIL');
    return ok ? 0 : 1;
  }
  if (mode === 'audit' || mode === 'fix') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    let m = null;
    try { m = await load(); } catch (e) { say(`history.json: ${e instanceof D1Error ? e.category : 'unread'} (the SQL rules only)`); }
    const pools = m ? archivePools(m.history, m.live, m.exclude, m.gt) : null;
    const write = mode === 'fix';
    const r = await sanityFix(c, db, { pools, write, now });
    for (const l of sanityLines(r, { write })) say(l);
    return write && r.cut ? 1 : 0;
  }
  say('mode is check, setup, import, verify, audit or fix: no');
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const mode = process.argv[2];
  run(mode).then((code) => process.exit(code), (e) => {
    const lock = /^(missing|bad|wrong) /.exec(String(e?.message))?.[1]; // the lock's own words (lib/lock.mjs), never a value
    console.log(`d1 ${mode}: error ${e instanceof D1Error ? e.category : lock ? `lock ${lock}` : 'internal'}`);
    process.exit(1);
  });
}
