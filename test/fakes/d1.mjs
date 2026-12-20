// A made-up D1 REST API over an in-memory SQLite database (node:sqlite), as test/d1.test.mjs and test/d1backup.test.mjs use it inline:
// /query runs a statement (meta.rows_written = its changes), /raw returns { columns, rows } arrays (meta.rows_read = the rows
// returned, which is what D1 bills for a seek on the key). Every request is recorded; `fail(url, opts, n)` may answer instead;
// `other(url)` answers any host that is not the Cloudflare API (a network the test must prove is never asked). Made-up ids only.
// file: a database file instead of memory, so a scan run in a child process (test/fakes/d1-preload.mjs) and the test share it.
import { makeClient } from '../../lib/d1.mjs';

export const ACCT = '0123456789abcdef0123456789abcdef', TOKEN = 'made-up-token-value-raw', DBID = 'db-made-up-raw-0001';
export const ENV = Object.freeze({ CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN });

export function fakeD1(sqlite, { fail = null, other = null, dbExists = true, file = ':memory:' } = {}) {
  const db = new sqlite.DatabaseSync(file);
  const calls = [], net = [];
  const res = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.host !== 'api.cloudflare.com') { net.push(url); if (other) return other(url, opts); throw new TypeError('fetch failed'); }
    calls.push({ url, method: opts.method, body: opts.body });
    if (fail) { const f = fail(u, opts, calls.length); if (f) return typeof f === 'function' ? f() : f; }
    if (/\/d1\/database$/.test(u.pathname) && opts.method === 'GET') return res(200, { success: true, result: dbExists ? [{ uuid: DBID, name: 'assim-ls-archive' }].filter((d) => d.name === u.searchParams.get('name')) : [] });
    const m = /\/d1\/database\/([^/]+)\/(query|raw)$/.exec(u.pathname);
    if (!m || m[1] !== DBID) return res(404, { success: false, errors: [{ message: 'no route' }] });
    const { sql } = JSON.parse(opts.body);
    try {
      const st = db.prepare(sql);
      if (/^\s*(select|with)/i.test(sql)) {
        st.setReturnArrays?.(true);
        const got = st.all(), rows = got.map((r) => (Array.isArray(r) ? r : Object.values(r)));
        const columns = typeof st.columns === 'function' ? st.columns().map((c) => c.name) : [];
        return res(200, { success: true, result: [{ success: true, results: m[2] === 'raw' ? { columns, rows } : got, meta: { rows_read: rows.length, rows_written: 0 } }] });
      }
      const info = st.run();
      return res(200, { success: true, result: [{ success: true, results: [], meta: { changes: info.changes, rows_written: info.changes, rows_read: info.changes } }] });
    } catch (e) {
      return res(400, { success: false, errors: [{ code: 7500, message: `SQLITE_ERROR: ${e.message}` }] });
    }
  };
  const client = () => makeClient({ accountId: ACCT, token: TOKEN, fetchImpl, sleep: async () => {} });
  const all = (sql) => { const st = db.prepare(sql); return st.all(); };
  const one = (sql) => db.prepare(sql).get();
  return { db, calls, net, fetchImpl, client, all, one, sqls: () => calls.filter((x) => x.body).map((x) => JSON.parse(x.body).sql) };
}
