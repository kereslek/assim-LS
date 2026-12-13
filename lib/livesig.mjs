// The live mirror's and the lease's client side (docs/DATA.md "Primary lease and live data mirror"): the write key, the
// request signature, and a small client for POST /lease and PUT/DELETE /live/<name> on the Worker assim-ls-api. The GitHub
// loop (scripts/loop.mjs, lib/lease.mjs), the server kit (tools/server/) and the worker job (scripts/worker.mjs) import it.
//   write key   HKDF-SHA256(ikm = the vault's inbox token (openLock().keys.token), salt = empty, info 'assim-ls-live-write', 32 bytes)
//   signature   x-lps-sig: <ts>.<hex HMAC-SHA256(key, METHOD \n path \n ts \n sha256hex(body))>, ts in unix seconds (±300 s)
//               x-lps-sha256: sha256hex(body) (required on PUT /live: R2 checks the body against it)
// The client never throws and never returns a key, a body or the Worker's text: { ok, status, json, word }.
import crypto from 'node:crypto';

export const LIVE_INFO = 'assim-ls-live-write';
export const SIG_HEADER = 'x-lps-sig', HASH_HEADER = 'x-lps-sha256';
export const SKEW_S = 300;
export const MAX_BYTES = 25 * 1024 * 1024;
export const HOLDERS = Object.freeze(['server', 'github']);
export const OPS = Object.freeze(['take', 'renew', 'release', 'ready', 'peek']);
// the data branch's files (scripts/publish-data.mjs: lock.json, keys.json, status.json and lib/store.mjs ALL_FILES)
export const LIVE_NAMES = Object.freeze(['live.json', 'history.json', 'backtest.json', 'log.json', 'snapshots.json', 'owner.json', 'guests.json', 'keys.json', 'lock.json', 'status.json']);
export const LIVE_NAME_RE = /^(?:live|history|backtest|log|snapshots|owner|guests|keys|lock|status)\.json$/;
export const EMPTY_SHA = crypto.createHash('sha256').update('').digest('hex');

// The write key from the vault openLock() returns (keys.token: 32 bytes). Never printed, never written to a file.
export function liveWriteKey(keys) {
  const t = keys?.token;
  if (!Buffer.isBuffer(t) || t.length < 32) throw new Error('bad keys: no inbox token to derive the write key from');
  return Buffer.from(crypto.hkdfSync('sha256', t, Buffer.alloc(0), Buffer.from(LIVE_INFO), 32));
}
export const liveKeyHex = (keys) => liveWriteKey(keys).toString('hex');

const asBuf = (body) => (body == null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body), 'utf8'));
export const bodyHash = (body) => crypto.createHash('sha256').update(asBuf(body)).digest('hex');
export const sigString = (method, path, ts, hashHex) => `${String(method).toUpperCase()}\n${path}\n${ts}\n${hashHex}`;
export function signature(key, method, path, ts, hashHex) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('bad key: the write key is 32 bytes');
  return crypto.createHmac('sha256', key).update(sigString(method, path, ts, hashHex)).digest('hex');
}
// The two headers for a request. now: ms (a test moves it).
export function sigHeaders(key, method, path, body, now = Date.now()) {
  const ts = Math.floor(now / 1000), h = bodyHash(body);
  return { [SIG_HEADER]: `${ts}.${signature(key, method, path, ts, h)}`, [HASH_HEADER]: h };
}

// base: the Worker's https origin (env LIVE_API). Returns null without a base or a key (the caller says "unread").
export function liveClient({ base, key, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 20_000 } = {}) {
  if (!base || !Buffer.isBuffer(key) || key.length !== 32) return null;
  let origin;
  try { const u = new URL(String(base)); if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/.test(u.hostname))) return null; origin = u.origin; } catch { return null; }
  const stats = { calls: 0, failed: 0 };
  async function call(method, path, { body = null, sign = true, timeout = timeoutMs } = {}) {
    stats.calls++;
    const headers = sign ? sigHeaders(key, method, path, body, now()) : {};
    if (body != null) headers['content-type'] = 'application/json';
    let res;
    try { res = await fetchImpl(origin + path, { method, headers, ...(body != null ? { body } : {}), signal: AbortSignal.timeout(timeout) }); }
    catch (e) { stats.failed++; return { ok: false, status: 0, json: null, word: e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network' }; }
    let text = '';
    try { text = await res.text(); } catch { text = ''; }
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    const word = res.ok ? 'ok' : /^[a-z]{2,16}$/.test(text) ? text : `http${res.status}`;
    if (!res.ok) stats.failed++;
    return { ok: res.ok, status: res.status, json: res.ok ? json : null, word };
  }
  return {
    stats,
    // the lease's answer (docs/DATA.md), or null when it can't be read (network, a refusal, an odd answer)
    async lease(op, holder, ttlMin = null) {
      if (!OPS.includes(op) || !HOLDERS.includes(holder)) return null;
      const body = JSON.stringify({ holder, op, ...(op === 'take' || op === 'renew' ? { ttl_min: ttlMin } : {}) });
      const r = await call('POST', '/lease', { body });
      const j = r.json;
      if (!r.ok || !j || typeof j.ok !== 'boolean' || typeof j.holder !== 'string' || !Number.isFinite(j.now)) return null;
      return j;
    },
    async put(name, body) {
      if (!LIVE_NAME_RE.test(name)) return { ok: false, status: 0, json: null, word: 'name' };
      return call('PUT', `/live/${name}`, { body: asBuf(body), timeout: Math.max(timeoutMs, 120_000) });
    },
    del: (name) => (LIVE_NAME_RE.test(name) ? call('DELETE', `/live/${name}`) : Promise.resolve({ ok: false, status: 0, json: null, word: 'name' })),
    index: () => call('GET', '/live/index.json', { sign: false }),
  };
}
