// The simulator's data store (worker/sim-store.mjs), its client (tools/simstore/client.mjs) and its deploy job
// (scripts/sim-store.mjs), against a made-up R2 bucket that honours conditions, hashes and paging as R2 does. Each rule the store
// keeps is one check, run on the real Worker and on a Worker with exactly that rule broken, which the check must catch.
import './gitenv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as REAL from '../worker/sim-store.mjs';
import * as C from '../tools/simstore/client.mjs';
import { BUCKET, WORKER, run } from '../scripts/sim-store.mjs';

const SRC = fs.readFileSync(new URL('../worker/sim-store.mjs', import.meta.url), 'utf8');
const pair = () => crypto.generateKeyPairSync('ed25519').privateKey, KEY = pair(), T0 = Date.UTC(2027, 0, 5, 12);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex'), tick = () => new Promise((r) => setImmediate(r));
const NAME = 'sim-base-2026-08-01.sqlite.gz', nameOf = (i) => `sim-base-2026-08-${String(i).padStart(2, '0')}.sqlite.gz`;

function bucket(clock, { page = 1000 } = {}) {
  const m = new Map(), ops = { read: 0, write: 0, list: 0 }; let e = 0;
  const meta = (k, o) => ({ key: k, size: o.body.length, etag: o.etag, uploaded: new Date(o.at), customMetadata: { ...o.meta } });
  return { m, ops,
    async head(k) { ops.read++; await tick(); const o = m.get(k); return o ? meta(k, o) : null; },
    async get(k) { ops.read++; await tick(); const o = m.get(k); return o ? { ...meta(k, o), body: new Blob([o.body]).stream(), text: async () => Buffer.from(o.body).toString() } : null; },
    async put(k, body, { onlyIf, sha256, customMetadata } = {}) {
      ops.write++; const u8 = Buffer.from(await new Response(body).arrayBuffer()); await tick(); // the bytes first, the conditions when they are all there
      const had = m.get(k); if (onlyIf instanceof Headers ? onlyIf.get('if-none-match') === '*' && had : onlyIf?.etagMatches && had?.etag !== onlyIf.etagMatches) return null;
      if (sha256 && sha(u8) !== sha256) throw new Error('put: The SHA-256 checksum you specified did not match what we received. (10037)');
      m.set(k, { body: u8, etag: `e${++e}`, meta: customMetadata, at: clock.t }); return meta(k, m.get(k));
    },
    async list({ prefix = '', cursor = null } = {}) { ops.list++; await tick(); const all = [...m].filter(([k]) => k.startsWith(prefix)), from = Number(cursor || 0); return { objects: all.slice(from, from + page).map(([k, o]) => meta(k, o)), truncated: from + page < all.length, cursor: String(from + page) }; } };
}
function store({ mod = REAL, limits = {}, page } = {}) {
  const clock = { t: T0 }, SIM = bucket(clock, { page }), env = { SIM, PUBLIC_KEY: C.publicOf(KEY) }, h = mod.makeHandler({ now: () => clock.t, limits: { ...REAL.STORE, ...limits } });
  const send = async ({ method = 'GET', name = '', body = null, key = KEY, change = {}, ...f } = {}) => {
    const req = { method, name, size: body?.length ?? 0, sha256: body ? sha(body) : REAL.EMPTY_SHA, time: clock.t, ...f }, headers = { ...C.signed(key, req), ...(body ? { 'content-length': String(body.length) } : {}), ...change.headers };
    const res = await h.fetch(new Request(`https://store.test/parts${(change.name ?? name) ? '/' + (change.name ?? name) : ''}`, { method: change.method ?? method, headers, ...(body ? { body, duplex: 'half' } : {}) }), env);
    return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()), get word() { return this.status === 200 ? 'ok' : this.body.toString(); } };
  };
  const fetchImpl = async (url, o = {}) => h.fetch(new Request(url, { method: o.method, headers: { ...o.headers, ...(o.body ? { 'content-length': String(o.body.length) } : {}) }, ...(o.body ? { body: o.body, duplex: 'half' } : {}) }), env);
  const cl = (x = {}) => C.client({ url: 'https://store.test', key: KEY, fetchImpl, now: () => (clock.t += 7), wait: async (ms) => { clock.t += ms; }, ...x });
  return { clock, SIM, env, h, send, client: cl, fetchImpl };
}
const names = (s) => [...s.SIM.m.keys()].filter((k) => k !== 'guard.json').sort(), touched = (s) => s.SIM.ops.read + s.SIM.ops.write + s.SIM.ops.list;
const BODY = Buffer.from('a made-up part');

// ---- the rules: name → a check that is true when the Worker keeps the rule
const RULES = {
  async 'only the key\'s own signature, over exactly this request; without one the bucket is never touched'(mod) {
    const s = store({ mod }), P = { method: 'PUT', name: NAME, body: BODY };
    const tries = [await s.send({ ...P, key: pair() }), await s.send({ ...P, change: { headers: { 'x-sim-sig': 'A'.repeat(86) } } }), await s.send({ ...P, change: { name: nameOf(2) } }), await s.send({ ...P, change: { headers: { 'x-sim-sha256': sha('x') } } }),
      await s.send({ ...P, change: { headers: { 'x-sim-size': '15' } } }), await s.send({ ...P, change: { headers: { 'x-sim-time': String(T0 + 1) } } }), await s.send({ change: { method: 'PUT', name: NAME } }), await s.send({ change: { headers: { 'x-sim-sig': '' } } }), await s.send({ key: pair() })];
    return tries.every((r) => r.word === 'auth' && r.status === 401) && touched(s) === 0 && (await s.send(P)).word === 'ok';
  },
  async 'a request counts within two minutes of its time only'(mod) { const s = store({ mod }); return (await s.send({ time: T0 - 120_001 })).word === 'time' && (await s.send({ time: T0 + 120_001 })).word === 'time' && touched(s) === 0 && (await s.send({ time: T0 - 119_000 })).word === 'ok'; },
  async 'and once: the same request again is refused for as long as its time would still count'(mod) {
    const s = store({ mod }), time = T0 + 100_000; if ((await s.send({ time })).word !== 'ok') return false;
    for (let t = T0; t <= T0 + 240_000; t += 20_000) { s.clock.t = t; if (!['replay', 'time'].includes((await s.send({ time })).word)) return false; if (t % 60_000 === 0 && (await s.send()).word !== 'ok') return false; } // others go on, and old notes are cleared
    return true;
  },
  async 'a cut-off upload sent again by somebody else is refused'(mod) { const s = store({ mod }), P = { method: 'PUT', name: NAME, body: BODY }; await s.send({ ...P, body: Buffer.from('x'.repeat(14)), sha256: sha(BODY) }); return names(s).length === 0 && (await s.send(P)).word === 'replay'; },
  async 'bytes that do not have the signed hash are not kept'(mod) { const s = store({ mod }), r = await s.send({ method: 'PUT', name: NAME, body: BODY, sha256: sha('something else') }); return r.word === 'hash' && r.status === 422 && names(s).length === 0; },
  async 'a part that exists is never replaced, not even by two uploads at once'(mod) {
    const s = store({ mod }), other = Buffer.from('another part!!'); await s.send({ method: 'PUT', name: NAME, body: BODY });
    const again = await s.send({ method: 'PUT', name: NAME, body: other, time: T0 + 1 });
    // two uploads of one name overlap: the first is let in, and its bytes are still arriving while the second comes and ends
    const put = s.SIM.put; let first = true, begun, ended; const started = new Promise((r) => { begun = r; }), done = new Promise((r) => { ended = r; });
    s.SIM.put = async (k, ...x) => { if (k === 'parts/' + nameOf(9) && first) { first = false; begun(); await done; } return put(k, ...x); };
    const slow = s.send({ method: 'PUT', name: nameOf(9), body: BODY }); await started; const quick = await s.send({ method: 'PUT', name: nameOf(9), body: other, time: T0 + 1 }); ended();
    return again.word === 'exists' && s.SIM.m.get('parts/' + NAME).body.equals(BODY) && quick.word === 'ok' && (await slow).word === 'exists' && s.SIM.m.get('parts/' + nameOf(9)).body.equals(other);
  },
  async '90 MB a part, and the length must be the signed one'(mod) { const s = store({ mod, limits: { maxPart: 20 } }); return (await s.send({ method: 'PUT', name: NAME, body: Buffer.alloc(21) })).word === 'size' && (await s.send({ method: 'PUT', name: NAME, body: BODY, size: 3 })).word === 'length' && touched(s) === 0 && (await s.send({ method: 'PUT', name: NAME, body: Buffer.alloc(20) })).word === 'ok'; },
  async 'the cap holds one after the other, long apart'(mod) { const s = store({ mod, limits: { cap: 100 }, page: 2 }); const r = []; for (let i = 1; i <= 7; i++) { r.push((await s.send({ method: 'PUT', name: nameOf(i), body: Buffer.alloc(19) })).word); s.clock.t += REAL.STORE.pendingMs + 1; } return r.join() === 'ok,ok,ok,ok,ok,full,full'; },
  async 'and for many uploads at once'(mod) {
    // each comes in while the bytes of all before it are still arriving
    const s = store({ mod, limits: { cap: 100 } }), put = s.SIM.put, on = []; let go, waiting = 0; const gate = new Promise((r) => { go = r; }); s.SIM.put = async (k, ...x) => { if (k.startsWith('parts/')) { waiting++; await gate; } return put(k, ...x); };
    for (let i = 1; i <= 12; i++) { let ended = false; const w = waiting; on.push(s.send({ method: 'PUT', name: nameOf(i), body: Buffer.alloc(19) }).then((r) => { ended = true; return r.word; })); while (!ended && waiting === w) await tick(); }
    go(); const r = await Promise.all(on); return r.filter((x) => x === 'ok').length === 5 && r.filter((x) => x === 'full').length === 7;
  },
  async 'and for a large upload still arriving when a small one of the same name fails, or a day goes by'(mod) {
    const s = store({ mod, limits: { cap: 100 } }), put = s.SIM.put; let go, first = true; const gate = new Promise((r) => { go = r; }); s.SIM.put = async (k, ...x) => { if (k.startsWith('parts/') && first) { first = false; await gate; } return put(k, ...x); };
    const large = s.send({ method: 'PUT', name: nameOf(1), body: Buffer.alloc(60) }); while (first) await tick(); const small = await s.send({ method: 'PUT', name: nameOf(1), body: BODY, sha256: sha('no'), time: T0 + 1 });
    s.clock.t += 86400_000; const other = await s.send({ method: 'PUT', name: nameOf(2), body: Buffer.alloc(60) }); go(); return small.word === 'hash' && other.word === 'full' && (await large).word === 'ok';
  },
  async 'only names of parts'(mod) { const s = store({ mod }); for (const name of ['guard.json', 'x', 'sim-base-2026-13-01.sqlite.gz', 'sim-solana-2026-08-01.sqlite.gz', 'sim-base-2026-08-01.sqlite.gz.exe', '..%2Fguard.json', 'run-pilot-20261340-01.sqlite.gz', 'run-A-20261226-01.sqlite.gz']) if ((await s.send({ method: 'PUT', name, body: BODY })).word !== 'name') return false; return touched(s) === 0; },
  async 'a day\'s count, and past it nothing that R2 bills as a write or a listing'(mod) {
    const s = store({ mod, limits: { perDay: 5 } }); for (let i = 0; i < 5; i++) if ((await s.send({ time: T0 + i })).word !== 'ok') return false; const { write, list } = s.SIM.ops;
    if ((await s.send({ time: T0 + 9 })).word !== 'today' || (await s.send({ method: 'PUT', name: NAME, body: BODY })).word !== 'today' || s.SIM.ops.write !== write || s.SIM.ops.list !== list) return false; s.clock.t += 86400_000; return (await s.send()).word === 'ok';
  },
};
// each rule broken by one change to the Worker's text: the check of that rule must fail
const BREAK = [
  ['only the key\'s own signature, over exactly this request; without one the bucket is never touched', 'if (!(await verified(env, H(\'x-sim-sig\'), message(r)))) return say(401, \'auth\');', ''],
  ['a request counts within two minutes of its time only', 'if (Math.abs(t - r.time) > limits.skewMs) return say(401, \'time\');', ''],
  ['and once: the same request again is refused for as long as its time would still count', 'if (seen[id]) return { no: [401, \'replay\'] };', ''],
  ['and once: the same request again is refused for as long as its time would still count', 'seen[id] = r.time + limits.skewMs + 1000;', 'seen[id] = t + limits.skewMs + 1000;'],
  ['a cut-off upload sent again by somebody else is refused', 'if (seen[id]) return { no: [401, \'replay\'] };', ''],
  ['bytes that do not have the signed hash are not kept', '{ sha256: r.sha256, onlyIf', '{ onlyIf'],
  ['a part that exists is never replaced, not even by two uploads at once', "sha256: r.sha256, onlyIf: new Headers({ 'if-none-match': '*' }),", 'sha256: r.sha256,'],
  ['90 MB a part, and the length must be the signed one', ' || r.size > limits.maxPart', ''],
  ['90 MB a part, and the length must be the signed one', "H('content-length') !== String(r.size) || ", ''],
  ['the cap holds one after the other, long apart', "cursor = l.truncated ? l.cursor : null; } while (cursor);", 'cursor = null; } while (cursor);'], // only the first page counted
  ['and for many uploads at once', 'pending[r.name] = {', 'const gone = {'],
  ['and for a large upload still arriving when a small one of the same name fails, or a day goes by', 'Math.max(r.size, pending[r.name]?.size || 0)', 'r.size'],
  ['and for a large upload still arriving when a small one of the same name fails, or a day goes by', 'until: t + limits.pendingMs', 'until: t + 6 * 3600_000'],
  ['only names of parts', "if (m[1] && !NAME_RE.test(r.name)) return say(400, 'name');", ''],
  ['a day\'s count, and past it nothing that R2 bills as a write or a listing', "if (n >= limits.perDay) return { no: [429, 'today'] };", ''],
];
for (const [rule, ok] of Object.entries(RULES)) test('store: ' + rule, async () => { assert.equal(await ok(REAL), true); });
test('store: each rule broken on purpose is caught by its own check', async () => {
  for (const [rule, a, b] of BREAK) {
    assert.ok(SRC.split(a).length === 2, 'planted where it should be: ' + a);
    const mod = await import('data:text/javascript,' + encodeURIComponent(SRC.replace(a, b)));
    let r; try { r = await RULES[rule](mod); } catch { r = false; } assert.equal(r, false, `not caught: ${rule} / ${a.slice(0, 50)}`);
  }
});

test('store: no way to delete, no answer that can be cached or that tells a stranger anything; closed without its key', async () => {
  assert.ok(!/\.delete\(/.test(SRC)); const s = store();
  for (const method of ['DELETE', 'POST', 'PATCH', 'OPTIONS']) assert.equal((await s.send({ change: { method, name: NAME } })).status, 405);
  for (const u of ['/', '/part', '/parts/', '/parts?x=1', '/guard.json', '/parts/a/b']) { const r = await s.h.fetch(new Request('https://store.test' + u), s.env); assert.deepEqual([r.status, await r.text()], [404, 'notfound']); assert.match(r.headers.get('cache-control'), /no-store/); assert.equal(r.headers.get('access-control-allow-origin'), null); }
  for (const env of [{ SIM: s.SIM }, { SIM: s.SIM, PUBLIC_KEY: '' }, { PUBLIC_KEY: s.env.PUBLIC_KEY }, { SIM: s.SIM, PUBLIC_KEY: 'AAAA' }]) assert.ok((await s.h.fetch(new Request('https://store.test/parts', { headers: C.signed(KEY, { method: 'GET', time: T0 }) }), env)).status >= 400);
  assert.equal(touched(s), 0);
  // a guard file somebody spoiled only loses its notes
  s.SIM.m.set('guard.json', { body: Buffer.from('not json'), etag: 'x', at: T0 }); assert.equal((await s.send()).word, 'ok');
  assert.ok(SRC.includes('maxPart: 90_000_000') && SRC.includes('cap: 4_000_000_000'));
});

test('client: parts go in once and come back the same; a lost answer, a busy store and a damaged copy', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-sims-')), a = path.join(d, 'a'), b = path.join(d, 'b'), said = []; fs.mkdirSync(a); const log = (x) => said.push(x);
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(a, nameOf(i)), crypto.randomBytes(500 * i)); fs.writeFileSync(path.join(a, 'index.json'), '{}');
  const s = store(), c = s.client();
  assert.deepEqual(await C.push(c, a, log), { sent: 3, ok: true }); assert.deepEqual(await C.push(c, a, log), { sent: 0, ok: true }); assert.deepEqual(names(s), [1, 2, 3].map((i) => 'parts/' + nameOf(i)));
  assert.equal(await C.pull(c, b, { log }), 3); for (let i = 1; i <= 3; i++) assert.ok(fs.readFileSync(path.join(a, nameOf(i))).equals(fs.readFileSync(path.join(b, nameOf(i))))); assert.equal(await C.pull(c, b, { log }), 0);
  // another part under a name that is taken: said, never written
  fs.writeFileSync(path.join(a, nameOf(1)), 'changed'); await assert.rejects(C.push(c, a, log), /another part of this name/);
  // the answer to an upload is lost: the second try finds the part there
  let cut = true; const lossy = s.client({ fetchImpl: async (u, o) => { const r = await s.fetchImpl(u, o); if (o.method === 'PUT' && cut) { cut = false; throw new TypeError('fetch failed'); } return r; } });
  assert.equal(await lossy.put(nameOf(4), Buffer.from('four')), 'there');
  // busy twice: tried again, signed anew
  let busy = 2; const slow = s.client({ fetchImpl: async (u, o) => (busy-- > 0 ? new Response('busy', { status: 503 }) : s.fetchImpl(u, o)) }); assert.equal((await slow.list()).parts.length, 4);
  // more than a minute takes: told so, waited, done
  const many = store({ limits: { perMinute: 3 } }), mc = many.client(); for (let i = 0; i < 7; i++) assert.equal((await mc.list()).ok, true);
  // refused for good: no second try; a part changed in the bucket or on the way is not taken
  let n = 0; const no = s.client({ key: pair(), fetchImpl: async (u, o) => { n++; return s.fetchImpl(u, o); } }); await assert.rejects(no.list(), /auth \(401\)/); assert.equal(n, 1);
  s.SIM.m.get('parts/' + nameOf(2)).body = Buffer.from('spoiled'); await assert.rejects(c.get(nameOf(2)), /damaged/);
  await assert.rejects(c.put('guard.json', BODY), /name/); assert.throws(() => C.client({ url: 'http://store.test', key: KEY }), /https/);
  fs.rmSync(d, { recursive: true });
});

test('client: the private key is made outside the repository, for its owner only, and never replaced or printed', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-simk-')), f = path.join(d, 'k', 'upload.key'), a = C.keygen(f), b = C.keygen(f);
  assert.deepEqual([a.made, b.made, C.publicOf(a.key) === C.publicOf(b.key), fs.statSync(f).mode & 0o777, fs.statSync(path.dirname(f)).mode & 0o777], [true, false, true, 0o600, 0o700]);
  assert.throws(() => C.keygen(new URL('../upload.key', import.meta.url).pathname), /repository/); fs.chmodSync(f, 0o644); assert.throws(() => C.readKey(f), /chmod 600/);
  const { spawnSync } = await import('node:child_process'); fs.chmodSync(f, 0o600);
  const r = spawnSync(process.execPath, [new URL('../tools/simstore/client.mjs', import.meta.url).pathname, 'keygen'], { env: { ...process.env, SIM_STORE_KEY: f }, encoding: 'utf8' }), secret = fs.readFileSync(f, 'utf8').split('\n')[1];
  assert.match(r.stdout, /[\w-]{43}\n$/); assert.ok(secret.length > 40 && !(r.stdout + r.stderr).includes(secret)); assert.ok(!(r.stdout + r.stderr).includes(a.key.export({ format: 'jwk' }).d));
  assert.match(fs.readFileSync(new URL('../worker/sim-store.pub', import.meta.url), 'utf8'), /^[\w-]{43}\n$/); fs.rmSync(d, { recursive: true });
});

// ---- the deploy job, against a made-up Cloudflare
function cloud({ has = false, open = false, answers = null } = {}) {
  const calls = [], up = {}; const ok = (result) => new Response(JSON.stringify({ success: true, result }));
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url), p = u.pathname.replace('/client/v4/accounts/' + 'a1'.repeat(16), ''), method = o.method || 'GET'; calls.push(`${method} ${u.host}${p}`);
    if (u.host === `${WORKER}.made-up.workers.dev`) { if (answers) return new Response(answers); const h = REAL.makeHandler(); return up.on ? h.fetch(new Request(url, { headers: o.headers }), { SIM: bucket({ t: 0 }), PUBLIC_KEY: up.meta.bindings[1].text }) : new Response('', { status: 404 }); }
    if (p === `/r2/buckets/${BUCKET}`) return has || up.bucket ? ok({}) : new Response(JSON.stringify({ success: false, errors: [{ code: 10006 }] }), { status: 404 });
    if (p === '/r2/buckets') { up.bucket = JSON.parse(o.body).name; return ok({}); } if (p.endsWith('/domains/managed')) return ok({ enabled: open });
    if (p === `/workers/scripts/${WORKER}`) { up.meta = JSON.parse(await o.body.get('metadata').text()); up.files = [...o.body.keys()]; return ok({}); }
    if (p.endsWith('/subdomain') && method === 'POST') { up.on = JSON.parse(o.body).enabled; return ok({}); } if (p === '/workers/subdomain') return ok({ subdomain: 'made-up' }); return new Response('{}', { status: 404 });
  };
  const said = [], go = (mode, x = {}) => run(mode, { env: { CF_ACCOUNT_ID: 'a1'.repeat(16), CF_API_TOKEN: 'made-up-token', BUILD: 'b'.repeat(40) }, say: (l) => said.push(l), fetchImpl, wait: async () => {}, ...x }); return { calls, up, said, go };
}
test('deploy: bucket, Worker, address, refusals seen; only assim-ls* touched; nothing secret bound or printed; off closes the address', async () => {
  const c = cloud(); assert.equal(await c.go('deploy'), 0, c.said.join('\n'));
  assert.equal(c.up.bucket, 'assim-ls-sim'); assert.deepEqual(c.up.meta.bindings.map((b) => [b.type, b.name]), [['r2_bucket', 'SIM'], ['plain_text', 'PUBLIC_KEY'], ['plain_text', 'BUILD']]); assert.deepEqual(c.up.files, ['metadata', 'index.mjs', 'sim-store.mjs']);
  assert.equal(c.said.at(-1), 'PASS'); assert.ok(c.said.includes(`Worker host: ${WORKER}.made-up.workers.dev`)); assert.ok(!/a1a1|made-up-token/.test(c.said.join('\n')));
  assert.ok(c.calls.every((x) => /made-up\.workers\.dev\/parts$|\/(?:r2\/buckets(?:$|\/assim-ls-sim(?:$|\/))|workers\/(?:scripts\/assim-ls-sim-store(?:$|\/)|subdomain$))/.test(x)), c.calls.join('\n')); assert.ok(!c.calls.some((x) => /^DELETE/.test(x)));
  assert.equal(await c.go('off'), 0); assert.equal(c.up.on, false); assert.equal(await cloud().go('x'), 1);
  // planted: a Worker that lets strangers in, a bucket with a public address, a public key that is none
  const f = cloud({ answers: '{"ok":true}' }); assert.equal(await f.go('deploy'), 1); assert.equal(f.said.at(-1), 'FAIL');
  const o = cloud({ open: true }); assert.equal(await o.go('deploy'), 1); assert.equal(o.up.meta, undefined); const k = cloud(); assert.equal(await k.go('deploy', { pub: 'no key\n' }), 1); assert.equal(k.calls.length, 0);
});
test('the deployed entry exports a handler only; the workflow starts by hand only and tests first', async () => {
  const e = await import('../worker/sim-store-index.mjs'); assert.deepEqual([Object.keys(e), Object.keys(e.default)], [['default'], ['fetch']]);
  const y = fs.readFileSync(new URL('../.github/workflows/sim-store.yml', import.meta.url), 'utf8'); assert.ok(/^on:\n {2}workflow_dispatch:/m.test(y) && !/schedule:|push:|pull_request/.test(y)); assert.ok(y.indexOf('simstore.test.mjs') < y.indexOf('scripts/sim-store.mjs "$MODE"'));
});
