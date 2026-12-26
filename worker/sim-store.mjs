// The Worker assim-ls-sim-store: takes in, lists and hands back the wallet simulator's finished data parts
// (tools/simstore/README.md) in the R2 bucket assim-ls-sim (binding SIM). Public market data and made-up wallets only.
//   GET  /parts          the list: names, sizes, hashes, what is used and what is left
//   HEAD /parts/<name>   one part's size and hash
//   GET  /parts/<name>   the part
//   PUT  /parts/<name>   a new part
// Every request carries an Ed25519 signature; the Worker holds the public key only (plain text binding PUBLIC_KEY), the private
// key never leaves the machine that uploads. Signed: method, name, size, SHA-256 and time, so nothing in a request can be
// changed. Without a good signature the bucket is never touched and nothing is told.
// What the Worker holds to, whoever has the key (R2 is free up to 10 GB, shared with the account's other buckets, so a
// stolen key must not be able to run up a bill): 90 MB a part, 1.5 GB in all, 2,000 signed requests a UTC day (and 60 a minute
// in one place); a request counts once and within 2 minutes; a part that exists is never replaced; there is no way to delete one.
// Requests are kept apart by one small object, guard.json, changed only by compare-and-swap: the requests seen in the last
// minutes, the uploads under way (their sizes count before they arrive, and for a week, longer than any connection lasts, so
// neither many at once nor very slow ones can pass the cap) and the day's count. Losing it loses only that. R2 takes one change a second of one object: quicker requests answer 503 'busy', and the
// client waits (tools/simstore/client.mjs).
export const STORE = Object.freeze({ maxPart: 90_000_000, cap: 1_500_000_000, skewMs: 120_000, perDay: 2_000, perMinute: 60, pendingMs: 7 * 86400_000 });
export const NAME_RE = /^(?:sim-(?:ethereum|base)-(?:20\d\d-(?:0[1-9]|1[0-2])|lists)|run-[a-z0-9]{1,16}-20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))-\d\d\.sqlite\.gz$/;
export const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
// What is signed. name: '' for the list; size 0 and EMPTY_SHA when the request has no body; time: unix ms.
export const message = ({ method, name, size, sha256, time }) => `assim-ls-sim-store/1\n${method}\n${name}\n${size}\n${sha256}\n${time}`;

const HEAD = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff' };
const say = (status, word) => new Response(word, { status, headers: { ...HEAD, 'content-type': 'text/plain; charset=utf-8' } });
const json = (x) => new Response(JSON.stringify(x), { status: 200, headers: { ...HEAD, 'content-type': 'application/json; charset=utf-8' } });
const bytes = (s) => { try { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); } catch { return new Uint8Array(0); } };
const P = 'parts/', GUARD = 'guard.json';

export function makeHandler({ now = Date.now, limits = STORE } = {}) {
  let key = null, pace = { minute: 0, n: 0 }; // per isolate: the imported public key, and this minute's signed requests
  async function verified(env, sig, msg) {
    if (key?.text !== env.PUBLIC_KEY) { const raw = bytes(String(env.PUBLIC_KEY || '')); if (raw.length !== 32) return null; key = { text: env.PUBLIC_KEY, k: await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']) }; }
    const s = bytes(sig); return s.length === 64 && crypto.subtle.verify({ name: 'Ed25519' }, key.k, s, new TextEncoder().encode(msg));
  }
  async function listed(env) {
    const o = []; let cursor;
    do { const l = await env.SIM.list({ prefix: P, include: ['customMetadata'], ...(cursor ? { cursor } : {}) }); for (const x of l.objects) o.push({ name: x.key.slice(P.length), size: x.size, sha256: x.customMetadata?.sha256 ?? null, at: x.uploaded instanceof Date ? x.uploaded.toISOString() : null }); cursor = l.truncated ? l.cursor : null; } while (cursor);
    return o;
  }
  // Once per signed request, all or nothing: not seen before, within the day's count and, for an upload, room for its size.
  // The day's count is looked at before anything R2 bills as a write or a listing. → { no: [status, word] } or { held }
  async function admit(env, r, t) {
    const id = `${r.method} ${r.name} ${r.time}`, day = new Date(t).toISOString().slice(0, 10), minute = Math.floor(t / 60_000);
    if (pace.minute !== minute) pace = { minute, n: 0 };
    if (++pace.n > limits.perMinute) return { no: [429, 'rate'] };
    let held = null;
    for (let i = 0; i < 2; i++) {
      const o = await env.SIM.get(GUARD); let G = {}; if (o) { try { G = JSON.parse(await o.text()) || {}; } catch { G = {}; } }
      const live = (m) => Object.fromEntries(Object.entries(m || {}).filter(([, x]) => (x.until ?? x) > t)), seen = live(G.seen), pending = live(G.pending), n = G.day === day ? G.n : 0;
      if (seen[id]) return { no: [401, 'replay'] };
      if (n >= limits.perDay) return { no: [429, 'today'] };
      if (r.method === 'PUT' || !r.name) held ??= await listed(env);
      if (r.method === 'PUT' && !held.some((x) => x.name === r.name)) { // an upload that ended is in the list or still pending: never in neither
        const names = new Set(held.map((x) => x.name)), used = held.reduce((a, x) => a + x.size, 0) + Object.entries(pending).reduce((a, [k, x]) => a + (k === r.name || names.has(k) ? 0 : x.size), 0);
        const size = Math.max(r.size, pending[r.name]?.size || 0); // two uploads of one name: the larger may be the one that lands
        if (used + size > limits.cap) return { no: [507, 'full'] };
        pending[r.name] = { size, until: t + limits.pendingMs };
      }
      seen[id] = r.time + limits.skewMs + 1000;
      const put = await env.SIM.put(GUARD, JSON.stringify({ day, n: n + 1, seen, pending }), { onlyIf: o ? { etagMatches: o.etag } : new Headers({ 'if-none-match': '*' }) }).catch(() => null);
      if (put) return { held };
    }
    return { no: [503, 'busy'] };
  }
  async function route(req, env) {
    const u = new URL(req.url), m = /^\/parts(?:\/([^/]+))?$/.exec(u.pathname), t = now(), H = (k) => req.headers.get(k) || '';
    if (!m || u.search) return say(404, 'notfound');
    if (!['GET', 'HEAD', 'PUT'].includes(req.method) || (!m[1] && req.method !== 'GET')) return say(405, 'method');
    if (!env.SIM || !env.PUBLIC_KEY) return say(503, 'unavailable');
    if (!/^\d{13}$/.test(H('x-sim-time')) || !/^\d{1,12}$/.test(H('x-sim-size')) || !/^[0-9a-f]{64}$/.test(H('x-sim-sha256')) || !/^[\w-]{86}$/.test(H('x-sim-sig'))) return say(401, 'auth');
    const r = { method: req.method, name: m[1] || '', size: Number(H('x-sim-size')), sha256: H('x-sim-sha256'), time: Number(H('x-sim-time')) }, put = r.method === 'PUT';
    if (!(await verified(env, H('x-sim-sig'), message(r)))) return say(401, 'auth');
    if (Math.abs(t - r.time) > limits.skewMs) return say(401, 'time');
    if (m[1] && !NAME_RE.test(r.name)) return say(400, 'name');
    if (!put && (r.size !== 0 || r.sha256 !== EMPTY_SHA)) return say(400, 'body');
    if (put && (!(r.size > 0) || r.size > limits.maxPart)) return say(413, 'size');
    if (put && (H('content-length') !== String(r.size) || !req.body)) return say(400, 'length');
    const { no, held } = await admit(env, r, t); if (no) return say(...no);
    if (put) {
      if (held.some((x) => x.name === r.name)) return say(409, 'exists');
      let o; // R2 itself checks the hash as the bytes arrive, and refuses when the name was taken meanwhile
      try { o = await env.SIM.put(P + r.name, req.body, { sha256: r.sha256, onlyIf: new Headers({ 'if-none-match': '*' }), customMetadata: { sha256: r.sha256 }, httpMetadata: { contentType: 'application/gzip' } }); } catch (e) { return /checksum|sha-?256|digest|10037/i.test(String(e?.message)) ? say(422, 'hash') : say(503, 'retry'); }
      return o ? json({ ok: true, name: r.name, size: o.size, sha256: r.sha256 }) : say(409, 'exists');
    }
    if (!r.name) { const used = held.reduce((a, x) => a + x.size, 0); return json({ ok: true, parts: held, used, left: Math.max(0, limits.cap - used), cap: limits.cap, max_part: limits.maxPart, build: env.BUILD || null }); }
    const o = r.method === 'HEAD' ? await env.SIM.head(P + r.name) : await env.SIM.get(P + r.name); if (!o) return say(404, 'missing');
    return new Response(r.method === 'HEAD' ? null : o.body, { status: 200, headers: { ...HEAD, 'content-type': 'application/gzip', 'x-sim-size': String(o.size), 'x-sim-sha256': o.customMetadata?.sha256 || '' } });
  }
  return { async fetch(req, env) { try { return await route(req, env); } catch { return say(500, 'internal'); } } };
}
