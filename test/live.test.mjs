// The primary lease and the live mirror on the Worker (worker/api.mjs; docs/DATA.md "Primary lease and live data mirror"):
// the lease's SQL on real SQLite (node:sqlite) behind a D1-like binding, a made-up R2 bucket, the client signer
// (lib/livesig.mjs) against the Worker's own check, stale, bad and replayed signatures, two takers at once, the name
// allowlist and the sealed-envelope shape (shape only), the watchdog cron and its rate guard against a made-up GitHub, the
// assim-ls* guard on every Cloudflare call (a kt-* name throws before any request), the deploy's cron budget, and the
// archive's sealed copy leaving the lease row out. Made-up data and throwaway keys only.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENVELOPE_NAMES, LEASE_SQL, LIVE, LIVE_NAME_RE, ORIGINS, envelopeT, isKeysObj, isLockObj, leaseInput, liveShape, makeHandler, watchState } from '../worker/api.mjs';
import { LIVE_NAME_RE as CLIENT_NAME_RE } from '../lib/livesig.mjs';
import { ALL_FILES } from '../lib/store.mjs';
import { EMPTY_SHA, LIVE_NAMES, bodyHash, liveClient, liveKeyHex, liveWriteKey, sigHeaders, sigString, signature } from '../lib/livesig.mjs';
import { CfError, assertOwn, cfClient, guardPath } from '../lib/apiauth.mjs';
import { seal, newLockFile } from '../lib/lock.mjs';
import { isKeysFile } from '../lib/keyring.mjs';
import { EPHEMERAL, exportArchive } from '../lib/d1backup.mjs';
import { parseMigrations, SCHEMA_FILE } from '../lib/d1.mjs';
import { freeCronLimit, run as job } from '../scripts/worker.mjs';
import { ACCT, fakeCloud, fakeR2, LIMITS_MD } from './fakes/cloud.mjs';
import { inboxKeys } from '../lib/inbox.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const noSql = { skip: !sqlite && 'node:sqlite is not available' };

const NOW = Date.UTC(2026, 11, 12, 10, 0);
const MIN = 60e3;
const HOST = 'https://assim-ls-api.made-up.workers.dev';
const TOKEN = crypto.randomBytes(32);                 // a throwaway vault's inbox token
const KEY = liveWriteKey({ token: TOKEN });
const KEY_HEX = KEY.toString('hex');
const AES = crypto.randomBytes(32);
const sealed = (obj, t = NOW) => JSON.stringify(seal(obj, AES, { t }));
const oneWord = (r) => /^[a-z]+$/.test(r.body);

// ---- the fixture: the lease row on SQLite, a D1-like binding, a made-up R2 bucket, a clock, a made-up GitHub ---------------
function d1(db, { fail = false } = {}) {
  return { prepare(sql) { const st = { args: [], bind(...a) { return { ...st, args: a }; }, async all() { if (fail) throw new Error('SQLITE_ERROR: made-up secret detail'); return { results: db.prepare(sql).all(...this.args), success: true }; } }; return st; } };
}
// pace: loop/PACE's text (null: unreadable). Each run may carry run_started_at.
function github({ runs = [], dispatch = 204, down = false, runsStatus = 200, pace = 'full' } = {}) {
  const gh = { calls: [], runs, dispatch, down, runsStatus, pace };
  gh.fetch = async (url, o = {}) => {
    gh.calls.push({ url, method: o.method || 'GET', headers: o.headers, body: o.body ? JSON.parse(o.body) : null });
    if (gh.down) throw new TypeError('fetch failed');
    if (/\/runs\?/.test(url)) return gh.runsStatus === 200 ? new Response(JSON.stringify({ workflow_runs: gh.runs }), { status: 200 }) : new Response('oops', { status: gh.runsStatus });
    if (/\/dispatches$/.test(url)) return new Response(null, { status: gh.dispatch });
    if (/\/loop\/PACE$/.test(url) && gh.pace !== null) return new Response(gh.pace, { status: 200 });
    return new Response('{}', { status: 404 });
  };
  return gh;
}
function setup({ key = KEY_HEX, r2 = true, db = true, dbFail = false, gh = github(), ghToken = 'made-up-github-token-0123456789', leaseSql } = {}) {
  const clock = { t: NOW };
  const sq = sqlite ? new sqlite.DatabaseSync(':memory:') : null;
  const bucket = fakeR2(clock);
  const h = makeHandler({ now: () => clock.t, fetchImpl: gh.fetch, ...(leaseSql ? { leaseSql } : {}) });
  const env = { ...(db && sq ? { DB: d1(sq, { fail: dbFail }) } : {}), ...(r2 ? { LIVE: bucket } : {}), ...(key ? { LIVE_WRITE_KEY: key } : {}), ...(ghToken ? { GH_DISPATCH_TOKEN: ghToken } : {}) };
  const fetchImpl = async (url, o = {}) => h.fetch(new Request(url, { method: o.method || 'GET', headers: o.headers, ...(o.body != null ? { body: o.body } : {}) }), env);
  const client = liveClient({ base: HOST, key: KEY, fetchImpl, now: () => clock.t });
  // a raw request: signed with `sign` (the key, or another), optionally tampered
  async function raw(method, p, { body = null, sign = KEY, ts = clock.t, headers = {}, hashOf = body, origin = null, ip = '203.0.113.9' } = {}) {
    const hd = { 'cf-connecting-ip': ip, ...(sign ? sigHeaders(sign, method, p, hashOf, ts) : {}), ...headers };
    if (origin) hd.origin = origin;
    const r = await h.fetch(new Request(HOST + p, { method, headers: hd, ...(body != null ? { body } : {}) }), env);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, body: text, json, headers: r.headers };
  }
  const lease = (holder, op, ttl) => client.lease(op, holder, ttl);
  const row = () => sq.prepare("SELECT * FROM lease WHERE name = 'loop'").get();
  return { clock, sq, bucket, h, env, client, raw, lease, row, gh };
}

test('the write key and the signature: HKDF of the vault\'s inbox token, the string to sign, the headers', () => {
  assert.equal(KEY.length, 32);
  assert.deepEqual(KEY, Buffer.from(crypto.hkdfSync('sha256', TOKEN, Buffer.alloc(0), Buffer.from('assim-ls-live-write'), 32)));
  assert.equal(liveKeyHex({ token: TOKEN }), KEY_HEX);
  assert.notDeepEqual(KEY, Buffer.from(crypto.hkdfSync('sha256', TOKEN, Buffer.alloc(0), Buffer.from('lps-inbox-x25519'), 32)), 'not the inbox key\'s seed');
  assert.notEqual(inboxKeys(TOKEN).publicB64, Buffer.from(KEY).toString('base64'));
  assert.throws(() => liveWriteKey({}), /bad keys/);
  assert.throws(() => liveWriteKey({ token: Buffer.alloc(8) }), /bad keys/);
  assert.equal(EMPTY_SHA, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sigString('post', '/lease', 1765533600, EMPTY_SHA), `POST\n/lease\n1765533600\n${EMPTY_SHA}`);
  const hd = sigHeaders(KEY, 'PUT', '/live/live.json', 'x', NOW);
  assert.match(hd['x-lps-sig'], /^\d{10}\.[0-9a-f]{64}$/);
  assert.equal(hd['x-lps-sha256'], bodyHash('x'));
  assert.equal(hd['x-lps-sig'].split('.')[1], signature(KEY, 'PUT', '/live/live.json', Math.floor(NOW / 1000), bodyHash('x')));
  assert.equal(liveClient({ base: 'http://example.com', key: KEY }), null, 'https only');
  assert.equal(liveClient({ base: HOST, key: Buffer.alloc(31) }), null);
  assert.equal(liveClient({ base: '', key: KEY }), null);
});

test('the lease: take, renew, release, ready and peek, each one statement; the answer\'s shape', noSql, async () => {
  const s = setup();
  let L = await s.lease('github', 'peek');
  assert.deepEqual(L, { ok: true, op: 'peek', holder: '', live: false, expires_ms: 0, renewed_ms: 0, ready_server_ms: 0, now: NOW, cron: { at: null, word: null, dispatched_ms: null } });
  L = await s.lease('github', 'take', 40);
  assert.equal(L.ok, true); assert.equal(L.holder, 'github'); assert.equal(L.live, true); assert.equal(L.expires_ms, NOW + 40 * MIN); assert.equal(L.renewed_ms, NOW);
  L = await s.lease('server', 'take', 15);
  assert.equal(L.ok, false, 'held by GitHub: the server is refused'); assert.equal(L.holder, 'github'); assert.equal(L.live, true);
  L = await s.lease('server', 'ready');
  assert.equal(L.ok, true); assert.equal(L.ready_server_ms, NOW); assert.equal(L.holder, 'github', 'ready never takes it');
  s.clock.t += 6 * MIN;
  L = await s.lease('github', 'renew', 40);
  assert.equal(L.ok, true); assert.equal(L.expires_ms, s.clock.t + 40 * MIN);
  L = await s.lease('server', 'release');
  assert.equal(L.ok, false, 'only the holder releases'); assert.equal(L.holder, 'github');
  L = await s.lease('github', 'release');
  assert.equal(L.ok, true); assert.equal(L.holder, ''); assert.equal(L.live, false); assert.equal(L.expires_ms, s.clock.t, 'released: idle from now');
  L = await s.lease('server', 'take', 15);
  assert.equal(L.ok, true); assert.equal(L.holder, 'server');
  // expiry: the lease is free once expires_ms has passed
  s.clock.t += 16 * MIN;
  L = await s.lease('github', 'peek');
  assert.equal(L.holder, 'server'); assert.equal(L.live, false, 'expired: held by nobody');
  L = await s.lease('github', 'take', 40);
  assert.equal(L.ok, true); assert.equal(L.holder, 'github');
  // input: only { holder, op, ttl_min }; ready is the server's; a ttl from 1 to 60 for take and renew
  for (const b of ['{', '[]', '{"holder":"github"}', '{"holder":"x","op":"peek"}', '{"holder":"github","op":"steal"}', '{"holder":"github","op":"take"}',
    '{"holder":"github","op":"take","ttl_min":0}', '{"holder":"github","op":"take","ttl_min":61}', '{"holder":"github","op":"take","ttl_min":1.5}',
    '{"holder":"github","op":"ready"}', '{"holder":"github","op":"peek","x":1}', '{"holder":"github","op":"peek","ttl_min":"5"}']) {
    const r = await s.raw('POST', '/lease', { body: b });
    assert.equal(r.status, 400, b); assert.equal(r.body, 'input');
  }
  assert.deepEqual(leaseInput('{"holder":"server","op":"renew","ttl_min":60}'), { holder: 'server', op: 'renew', ttl: 60 });
  assert.equal((await s.raw('POST', '/lease', { body: 'x'.repeat(1025) })).status, 413);
  assert.equal((await s.raw('GET', '/lease')).status, 405);
  assert.equal((await s.raw('POST', '/lease?x=1', { body: '{"holder":"github","op":"peek"}' })).status, 400, 'no query');
});

test('two takers at once: exactly one wins, every time; a renew by the loser never steals it', noSql, async () => {
  for (let i = 0; i < 20; i++) {
    const s = setup();
    if (i % 2) s.clock.t += i * MIN;
    const [a, b] = await Promise.all([s.lease('server', 'take', 15), s.lease('github', 'take', 40)]);
    assert.equal([a.ok, b.ok].filter(Boolean).length, 1, `round ${i}`);
    const winner = a.ok ? 'server' : 'github', loser = a.ok ? 'github' : 'server';
    assert.equal(s.row().holder, winner);
    assert.equal((await s.lease(loser, 'renew', 40)).ok, false);
    assert.equal(s.row().holder, winner);
  }
  // planted fault: a take without the holder guard lets the second taker steal it, and the check above catches it
  const leaky = { ...LEASE_SQL, take: "UPDATE lease SET holder = ?1, expires_ms = ?2, renewed_ms = ?3 WHERE name = 'loop' RETURNING name" };
  const s = setup({ leaseSql: leaky });
  const [a, b] = await Promise.all([s.lease('server', 'take', 15), s.lease('github', 'take', 40)]);
  assert.notEqual([a.ok, b.ok].filter(Boolean).length, 1, 'the leaky take lets both win');
  // planted fault: an expiry test the wrong way round never frees an expired lease
  const stuck = { ...LEASE_SQL, take: LEASE_SQL.take.replace('expires_ms < ?3', 'expires_ms > ?3 + 1e15') };
  const t = setup({ leaseSql: stuck });
  await t.lease('server', 'take', 1);
  t.clock.t += 5 * MIN;
  assert.equal((await t.lease('github', 'take', 40)).ok, false, 'the planted fault keeps an expired lease');
  const good = setup();
  await good.lease('server', 'take', 1);
  good.clock.t += 5 * MIN;
  assert.equal((await good.lease('github', 'take', 40)).ok, true, 'the real statement frees it');
});

test('signatures: no, malformed, stale, wrong-key, wrong-method, wrong-path, wrong-body and replayed-elsewhere requests are refused', noSql, async () => {
  const s = setup();
  const body = '{"holder":"github","op":"take","ttl_min":40}';
  assert.equal((await s.raw('POST', '/lease', { body })).status, 200, 'a good one passes');
  const bad = [
    ['no signature', { body, sign: null }],
    ['a malformed header', { body, sign: null, headers: { 'x-lps-sig': 'abc.def' } }],
    ['stale: 301 s old', { body, ts: s.clock.t - 301e3 }],
    ['from the future: 301 s', { body, ts: s.clock.t + 301e3 }],
    ['another key', { body, sign: crypto.randomBytes(32) }],
    ['the body changed after signing', { body: body.replace('40', '60'), hashOf: body }],
    ['a body hash header that disagrees', { body, headers: { 'x-lps-sha256': bodyHash('other') } }],
  ];
  for (const [what, o] of bad) {
    const r = await s.raw('POST', '/lease', o);
    assert.equal(r.status, 401, what); assert.equal(r.body, 'auth', what); assert.ok(oneWord(r));
  }
  // within the window still: 299 s
  assert.equal((await s.raw('POST', '/lease', { body, ts: s.clock.t - 299e3 })).status, 200);
  // a signature made for another method or path is refused where it is replayed
  const hd = sigHeaders(KEY, 'POST', '/lease', body, s.clock.t);
  const replay = await s.h.fetch(new Request(HOST + '/live/live.json', { method: 'PUT', headers: { ...hd }, body }), s.env);
  assert.equal(replay.status, 401);
  const asDelete = await s.h.fetch(new Request(HOST + '/live/live.json', { method: 'DELETE', headers: sigHeaders(KEY, 'PUT', '/live/live.json', '', s.clock.t) }), s.env);
  assert.equal(asDelete.status, 401);
  // no key bound: unavailable, never "anything goes"
  const nokey = setup({ key: null });
  assert.equal((await nokey.raw('POST', '/lease', { body })).status, 503);
  const shortKey = setup({ key: 'ab'.repeat(16) });
  assert.equal((await shortKey.raw('POST', '/lease', { body })).status, 503);
  // 60 refused signatures from one address in 10 minutes: 429 before any check, even for a good one; another address is fine
  const f = setup();
  for (let i = 0; i < 60; i++) await f.raw('POST', '/lease', { body, sign: crypto.randomBytes(32), ip: '198.51.100.7' });
  assert.equal((await f.raw('POST', '/lease', { body, ip: '198.51.100.7' })).status, 429);
  assert.equal((await f.raw('POST', '/lease', { body, ip: '198.51.100.8' })).status, 200);
});

// ---- the live mirror ------------------------------------------------------------------------------------------------
test('live mirror: a sealed file in, the same bytes out (no-store, noindex, CORS for both page hosts); index; newest wins; delete', noSql, async () => {
  const s = setup();
  const text = sealed({ v: 1, pools: [{ made: 'up' }] }, NOW - 5 * MIN);
  let r = await s.client.put('live.json', text);
  assert.equal(r.ok, true); assert.deepEqual(r.json, { ok: true, name: 'live.json', size: Buffer.byteLength(text), t: NOW - 5 * MIN, same: false });
  for (const origin of [null, ...ORIGINS]) {
    const g = await s.raw('GET', '/live/live.json', { sign: null, origin });
    assert.equal(g.status, 200); assert.equal(g.body, text, 'byte for byte');
    assert.equal(g.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.match(g.headers.get('cache-control'), /no-store/); assert.match(g.headers.get('x-robots-tag'), /noindex/);
    assert.equal(g.headers.get('access-control-allow-origin'), origin);
  }
  for (const o of ['https://example.com', 'https://assim-ls.pages.dev.evil.example', 'https://x.assim-ls.pages.dev', 'http://assim-ls.pages.dev', 'null']) {
    const g = await s.raw('GET', '/live/live.json', { sign: null, origin: o });
    assert.equal(g.status, 403, o); assert.equal(g.body, 'origin'); assert.equal(g.headers.get('access-control-allow-origin'), null);
  }
  const pre = await s.raw('OPTIONS', '/live/live.json', { sign: null, origin: ORIGINS[1] });
  assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-origin'), ORIGINS[1]);
  assert.match(pre.headers.get('access-control-allow-methods'), /^GET, OPTIONS$/);
  assert.equal(pre.headers.get('access-control-allow-headers'), null, 'nothing but a plain GET from a page');
  // the same bytes again: nothing written
  const puts = s.bucket.ops.put;
  r = await s.client.put('live.json', text);
  assert.equal(r.json.same, true); assert.equal(s.bucket.ops.put, puts);
  // an older copy is refused (409 older); a newer one replaces it
  r = await s.client.put('live.json', sealed({ v: 1, old: true }, NOW - 10 * MIN));
  assert.equal(r.status, 409); assert.equal(r.word, 'older');
  const newer = sealed({ v: 1 }, NOW);
  assert.equal((await s.client.put('live.json', newer)).json.t, NOW);
  assert.equal((await s.raw('GET', '/live/live.json', { sign: null })).body, newer);
  // the readable files: keys.json, lock.json, status.json, by their own shapes
  const lockFile = newLockFile('made-up passphrase', 1000);
  assert.equal((await s.client.put('lock.json', JSON.stringify(lockFile))).ok, true);
  assert.equal((await s.client.put('status.json', JSON.stringify({ lock: 'mismatch', since: NOW }))).ok, true);
  assert.equal((await s.client.put('history.json', sealed({ v: 1, made: 'up' }, NOW - 60 * MIN))).ok, true);
  const idx = await s.client.index();
  assert.equal(idx.status, 200);
  assert.deepEqual(idx.json.files.map((f) => [f.name, f.t]), [['history.json', NOW - 60 * MIN], ['live.json', NOW], ['lock.json', null], ['status.json', NOW]]);
  assert.ok(idx.json.files.every((f) => Number.isInteger(f.size) && f.size > 0 && f.uploaded === NOW));
  // kept 20 s in the isolate, then read again
  await s.client.put('backtest.json', sealed({ v: 1 }, NOW));
  assert.equal((await s.client.index()).json.files.length, 5, 'a write clears the cached index');
  const lists = s.bucket.ops.list;
  await s.client.index(); await s.client.index();
  assert.equal(s.bucket.ops.list, lists, 'the index is kept 20 s');
  // delete (signed); a GET of it is then 404
  assert.equal((await s.client.del('status.json')).ok, true);
  assert.equal((await s.raw('GET', '/live/status.json', { sign: null })).status, 404);
  assert.equal((await s.raw('DELETE', '/live/live.json', { sign: null })).status, 401, 'an unsigned delete');
  assert.equal((await s.raw('GET', '/live/config.json', { sign: null })).status, 404);
  // no bucket bound: unavailable
  const nob = setup({ r2: false });
  assert.equal((await nob.client.put('live.json', text)).status, 503);
  assert.equal((await nob.raw('GET', '/live/live.json', { sign: null })).status, 503);
});

test('live mirror: only the data branch\'s names; only sealed envelopes (shape, not content); keys, lock and status by their own shapes; 25 MB', noSql, async () => {
  const s = setup();
  const ok = sealed({ made: 'up' });
  for (const n of LIVE_NAMES) assert.match(n, /^[a-z]+\.json$/);
  // the allowlist is exactly the data branch's files (lib/store.mjs ALL_FILES, plus lock.json, keys.json, status.json), the
  // same on both sides; the sealed ones are exactly lib/store.mjs's data files
  assert.deepEqual([...LIVE_NAMES].sort(), [...ALL_FILES, 'lock.json', 'keys.json', 'status.json'].sort());
  assert.deepEqual([...ENVELOPE_NAMES].sort(), [...ALL_FILES].sort());
  assert.equal(String(LIVE_NAME_RE), String(CLIENT_NAME_RE));
  for (const n of LIVE_NAMES) assert.ok(LIVE_NAME_RE.test(n), n);
  for (const n of ['config.json', 'inbox.json', 'lock2.json', 'index.json', 'relay-log.json', 'x-main.json', 'live.json.bak', 'LIVE.json', 'guests', 'keys.json.json']) assert.equal(LIVE_NAME_RE.test(n), false, n);
  // names: anything outside the allowlist is refused before the body is looked at
  for (const n of ['config.json', 'inbox.json', 'lock2.json', 'index.json', 'relay-log.json', 'x-main.json', 'live.json.bak', 'LIVE.json', '..%2Flive.json', 'live.json/x', 'sub/live.json', '']) {
    const r = await s.raw('PUT', `/live/${n}`, { body: ok });
    assert.ok(r.status === 400 || r.status === 404, `${n}: ${r.status}`);
    assert.ok(!s.bucket.m.has(n));
  }
  // shapes refused for an envelope name
  const env = JSON.parse(ok);
  const variants = {
    'plain JSON': JSON.stringify({ pools: [{ id: '0x' + 'ab'.repeat(20), usd: 1234.5 }] }),
    'an extra readable field': JSON.stringify({ ...env, wallet: 'made-up' }),
    'an extra field after ct': ok.slice(0, -1) + ',"note":"plain text"}',
    'ct not last': JSON.stringify({ lock: 1, t: env.t, z: 1, ct: env.ct, iv: env.iv }),
    'no iv': JSON.stringify({ lock: 1, t: env.t, ct: env.ct }),
    'a short iv': JSON.stringify({ lock: 1, t: env.t, iv: 'AAAA', ct: env.ct }),
    'lock 2': JSON.stringify({ ...env, lock: 2 }),
    'z 2': JSON.stringify({ lock: 1, t: env.t, z: 2, iv: env.iv, ct: env.ct }),
    't a string': JSON.stringify({ lock: 1, t: String(env.t), iv: env.iv, ct: env.ct }),
    'a quote smuggled into ct': ok.replace(/"ct":"/, '"ct":"AAAA","x":"'),
    'a backslash in ct': ok.replace(/"ct":"(....)/, '"ct":"$1\\\\'),
    'a tiny ct': JSON.stringify({ lock: 1, t: env.t, iv: env.iv, ct: 'AAAA' }),
    'ct not base64-sized': ok.replace(/"ct":"/, '"ct":"A'),
    'an array': `[${ok}]`,
    'trailing junk': ok + 'x',
    'non-ASCII in the head': ok.replace('"lock"', '"locké"'),
    'not JSON': 'hello',
  };
  for (const [what, body] of Object.entries(variants)) {
    const r = await s.raw('PUT', '/live/live.json', { body });
    assert.equal(r.status, what === 'a backslash in ct' && Buffer.byteLength(body) > 65536 ? 401 : 400, what);
    assert.ok(!s.bucket.m.has('live.json'), what);
    assert.equal(envelopeT(new TextEncoder().encode(body)), null, what);
  }
  assert.equal(envelopeT(new TextEncoder().encode(ok)), env.t);
  assert.equal(envelopeT(new TextEncoder().encode(' \n' + JSON.stringify(env, null, 1) + '\n')), env.t, 'whitespace is fine');
  // keys.json, lock.json, status.json: their own shapes, and an envelope is not one of them
  const slot = () => ({ iv: crypto.randomBytes(12).toString('base64'), ct: crypto.randomBytes(48).toString('base64') });
  const keys = { keys: 2, t: NOW, iter: 1000, gsalt: crypto.randomBytes(16).toString('base64'), rsalt: null, owner: [slot()], recovery: null, mk: slot(), slots: [slot(), slot()] };
  assert.equal(isKeysFile(keys), true, 'the made-up keys file is a real one\'s shape');
  assert.equal(isKeysObj(keys), true);
  assert.equal((await s.client.put('keys.json', JSON.stringify(keys))).json.t, NOW);
  for (const k of [{ ...keys, extra: 1 }, { ...keys, owner: [] }, { ...keys, mk: { iv: 'x', ct: 'y' } }, { ...keys, recovery: slot() }, { ...keys, slots: [{ ...slot(), n: 'Made-up Friend' }] }]) {
    assert.equal(isKeysObj(k), isKeysFile(k), 'the Worker\'s rule is lib/keyring.mjs\'s');
    assert.equal((await s.client.put('keys.json', JSON.stringify(k))).status, 400);
  }
  assert.equal((await s.client.put('keys.json', ok)).status, 400);
  const lockFile = newLockFile('made-up passphrase', 1000);
  assert.equal(isLockObj(lockFile), true);
  assert.equal(liveShape('lock.json', new TextEncoder().encode(JSON.stringify({ ...lockFile, hint: 'x' }))).ok, false);
  assert.equal(liveShape('status.json', new TextEncoder().encode(JSON.stringify({ lock: 'mismatch', since: NOW, why: 'x' }))).ok, false);
  assert.equal(liveShape('status.json', new TextEncoder().encode(ok)).ok, false);
  // 25 MB: one byte over is refused (413) without being stored; a large good envelope goes in, its hash checked by R2
  const big = Buffer.from(JSON.stringify({ lock: 1, t: NOW, z: 1, iv: env.iv, ct: 'A'.repeat(LIVE.maxBytes - 100) }));
  assert.ok(big.length <= LIVE.maxBytes);
  assert.equal((await s.client.put('snapshots.json', big)).ok, true);
  const over = Buffer.concat([big, Buffer.alloc(LIVE.maxBytes - big.length + 1, 0x20)]);
  assert.equal((await s.client.put('history.json', over)).status, 413);
  assert.ok(!s.bucket.m.has('history.json'));
  // a large body that is not the signed one: R2's own checksum refuses it (401: it was not signed)
  const other = Buffer.from(big); other[200] = 0x42;
  const r = await s.raw('PUT', '/live/history.json', { body: other, hashOf: big });
  assert.equal(r.status, 401); assert.ok(!s.bucket.m.has('history.json'));
  // planted fault: a shape check that only looks at the head lets an extra field after ct through, and the test catches it
  const headOnly = (u8) => { const t = new TextDecoder().decode(u8.subarray(0, 200)); return /^\{"lock":1,"t":\d+/.test(t) ? 1 : null; };
  assert.notEqual(headOnly(new TextEncoder().encode(variants['an extra field after ct'])), envelopeT(new TextEncoder().encode(variants['an extra field after ct'])));
});

test('the archive API answers both page hosts and no other (the same rule as /live)', noSql, async () => {
  const s = setup();
  for (const o of ORIGINS) {
    const p = await s.h.fetch(new Request(HOST + '/v1/meta', { method: 'OPTIONS', headers: { origin: o, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } }), s.env);
    assert.equal(p.status, 204); assert.equal(p.headers.get('access-control-allow-origin'), o); assert.match(p.headers.get('access-control-allow-headers'), /authorization/);
    const r = await s.h.fetch(new Request(HOST + '/v1/meta', { headers: { origin: o } }), s.env);
    assert.equal(r.status, 401, 'a token is still needed'); assert.equal(r.headers.get('access-control-allow-origin'), o);
  }
  const r = await s.h.fetch(new Request(HOST + '/v1/meta', { headers: { origin: 'https://assim-ls.pages.dev.evil.example' } }), s.env);
  assert.equal(r.status, 403);
  assert.deepEqual([...ORIGINS], ['https://kereslek.github.io', 'https://assim-ls.pages.dev']);
});

// ---- the watchdog cron ------------------------------------------------------------------------------------------------
test('the watchdog cron at full pace: held or idle under an hour does nothing; idle over an hour with no loop run dispatches loop.yml once per 30 min', noSql, async () => {
  const s = setup();
  // a row never taken: idle since 1970; no loop run on GitHub: dispatch
  let w = await s.h.scheduled(s.env, s.clock.t);
  assert.equal(w, 'dispatched');
  const d = s.gh.calls.filter((c) => c.method === 'POST');
  assert.equal(d.length, 1);
  assert.equal(d[0].url, 'https://api.github.com/repos/kereslek/assim-LS/actions/workflows/loop.yml/dispatches');
  assert.deepEqual(d[0].body, { ref: 'claude/ecstatic-dirac-wkrqja', inputs: { mode: 'live', by: 'cf-watchdog' } });
  assert.equal(d[0].headers.authorization, 'Bearer made-up-github-token-0123456789');
  assert.ok(d[0].headers['user-agent']);
  assert.equal(s.row().cron_word, 'dispatched'); assert.equal(s.row().dispatched_ms, NOW);
  // 10 minutes later: still idle, but the rate guard holds (one dispatch per 30 minutes), before any request to GitHub
  s.clock.t += 10 * MIN;
  const before = s.gh.calls.length;
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'rate');
  assert.equal(s.gh.calls.length, before, 'no GitHub request while the guard holds');
  s.clock.t += 21 * MIN;
  s.gh.runs = [{ status: 'queued' }];
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'running', 'a loop run queued: nothing');
  s.gh.runs = [{ status: 'completed' }, { status: 'cancelled' }];
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'dispatched');
  // the lease held (by either): nothing, no request to GitHub at all
  const n = s.gh.calls.length;
  await s.lease('server', 'take', 15);
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'held');
  // expired 59 minutes ago: waiting; 61 minutes: idle again
  s.clock.t += 15 * MIN + 59 * MIN;
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'waiting');
  assert.equal(s.gh.calls.length, n, 'no GitHub request while held or waiting');
  s.clock.t += 2 * MIN;
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'dispatched');
  // a release counts from the release
  s.clock.t += 31 * MIN;
  await s.lease('github', 'take', 40);
  s.clock.t += 5 * MIN;
  await s.lease('github', 'release');
  s.clock.t += 30 * MIN;
  assert.equal(await s.h.scheduled(s.env, s.clock.t), 'waiting');
  // peek shows the last run
  const L = await s.lease('github', 'peek');
  assert.equal(L.cron.word, 'waiting'); assert.equal(L.cron.at, s.clock.t);
  assert.deepEqual([watchState({ holder: 'github', expires_ms: NOW + 1 }, NOW), watchState({ holder: '', expires_ms: NOW - 61 * MIN }, NOW), watchState({ holder: 'server', expires_ms: NOW - 59 * MIN }, NOW)], ['held', 'idle', 'waiting']);
});

test('the cron at economy pace (loop/PACE, also when it can not be read): one start a slot, never within 4 hours of the last run, by=cf-schedule', noSql, async () => {
  const at = (s) => Date.parse(`2026-12-27T${s}:00Z`), run = (t) => ({ status: 'completed', conclusion: 'success', run_started_at: new Date(t).toISOString() });
  for (const pace of ['# notes\neconomy\n', null, 'nonsense']) {
    const s = setup({ gh: github({ pace, runs: [run(at('05:00')), run(at('05:00') - 8 * 60 * MIN)] }) }), posts = () => s.gh.calls.filter((c) => c.method === 'POST');
    assert.equal(await s.h.scheduled(s.env, at('12:50')), 'paced', 'idle for hours, but this slot has had its run');
    assert.equal(posts().length, 0); assert.equal(s.row().dispatched_ms, 0, 'nothing claimed');
    assert.equal(await s.h.scheduled(s.env, at('13:00')), 'dispatched');
    assert.deepEqual(posts()[0].body, { ref: 'claude/ecstatic-dirac-wkrqja', inputs: { mode: 'live', by: 'cf-schedule' } });
    assert.equal(posts()[0].headers.authorization, 'Bearer made-up-github-token-0123456789');
    assert.ok(s.gh.calls.filter((c) => /PACE$/.test(c.url)).every((c) => !c.headers.authorization), 'the token goes to the GitHub API only');
    s.gh.runs = [run(at('13:00')), ...s.gh.runs];
    assert.equal(await s.h.scheduled(s.env, at('14:30')), 'paced');
    // a run by hand at 19:30: the 21:00 slot waits for its 4 hours
    s.gh.runs = [run(at('19:30')), ...s.gh.runs];
    assert.equal(await s.h.scheduled(s.env, at('21:10')), 'paced'); assert.equal(await s.h.scheduled(s.env, at('23:30')), 'dispatched');
  }
  // no run listed at all: a start is due; a dispatch GitHub refused is tried again after the 30 minutes
  const r = setup({ gh: github({ pace: 'economy', dispatch: 422 }) });
  assert.equal(await r.h.scheduled(r.env, at('13:00')), 'refused'); assert.equal(await r.h.scheduled(r.env, at('13:10')), 'rate'); assert.equal(await r.h.scheduled(r.env, at('13:40')), 'refused');
});

test('the watchdog cron never fails: no token, GitHub down or refusing, no database, a D1 error; two crons at once dispatch once', noSql, async () => {
  const a = setup({ ghToken: null });
  assert.equal(await a.h.scheduled(a.env, NOW), 'no token');
  assert.equal(a.row().cron_word, 'no token'); assert.equal(a.gh.calls.length, 0);
  const b = setup({ gh: github({ down: true }) });
  assert.equal(await b.h.scheduled(b.env, NOW), 'github');
  assert.equal(b.row().dispatched_ms, 0, 'nothing claimed when GitHub could not be read');
  const c = setup({ gh: github({ dispatch: 422 }) });
  assert.equal(await c.h.scheduled(c.env, NOW), 'refused');
  const e = setup({ gh: github({ runsStatus: 500 }) });
  assert.equal(await e.h.scheduled(e.env, NOW), 'github');
  assert.equal(e.gh.calls.filter((x) => x.method === 'POST').length, 0, 'the run list unread: no dispatch');
  const f = setup({ db: false });
  assert.equal(await f.h.scheduled(f.env, NOW), 'nodb');
  const g = setup({ dbFail: true });
  assert.equal(await g.h.scheduled(g.env, NOW), 'error');
  // two cron runs at once (an overlap at the edge): the claim lets one through
  const h = setup();
  const words = await Promise.all([h.h.scheduled(h.env, NOW), h.h.scheduled(h.env, NOW), h.h.scheduled(h.env, NOW)]);
  assert.equal(words.filter((x) => x === 'dispatched').length, 1, words.join(','));
  assert.equal(h.gh.calls.filter((x) => x.method === 'POST').length, 1);
  // planted fault: a claim with no time test dispatches on every run, and the count above catches it
  const k = setup({ leaseSql: { ...LEASE_SQL, claim: "UPDATE lease SET dispatched_ms = ?1 WHERE name = 'loop' AND ?2 = ?2 RETURNING name" } });
  await Promise.all([k.h.scheduled(k.env, NOW), k.h.scheduled(k.env, NOW), k.h.scheduled(k.env, NOW)]);
  assert.notEqual(k.gh.calls.filter((x) => x.method === 'POST').length, 1);
  // the deployed entry wires the cron to the handler
  const mod = await import('../worker/index.mjs');
  assert.equal(typeof mod.default.scheduled, 'function');
  let waited = null;
  mod.default.scheduled({ scheduledTime: NOW }, {}, { waitUntil: (p) => { waited = p; } });
  assert.equal(await waited, 'nodb');
});

// ---- the assim-ls* guard -------------------------------------------------------------------------------------------------
test('only assim-ls* resources: every kt-* Worker, bucket, Pages project or KV title throws before any request', async () => {
  for (const n of ['kt-relay', 'kt-pulse', 'kt-backups', 'kt-anything', 'assim', 'assim-lsx', 'assim-ls-', 'ASSIM-LS-API', 'assim-ls-api/../kt-relay', '']) assert.throws(() => assertOwn(n), CfError, n);
  for (const n of ['assim-ls-api', 'assim-ls-live', 'assim-ls-auth', 'assim-ls', 'assim-ls-backups']) assert.equal(assertOwn(n), n);
  for (const p of ['/workers/scripts/kt-relay', '/workers/scripts/kt-pulse/schedules', '/r2/buckets/kt-backups', '/r2/buckets/kt-backups/objects/x', '/pages/projects/kt-site',
    '/workers/scripts/kt%2Drelay', '/storage/kv/namespaces/kt-cache', '/workers/durable_objects/namespaces/kt-x']) assert.throws(() => guardPath(p), (e) => e instanceof CfError && e.category === 'name', p);
  for (const p of ['/workers/scripts', '/workers/scripts/assim-ls-api/secrets', '/r2/buckets', '/r2/buckets/assim-ls-live', '/storage/kv/namespaces', `/storage/kv/namespaces/${'e'.repeat(32)}/keys?limit=1`, '/d1/database?name=assim-ls-archive', '/pages/projects/assim-ls'])
    assert.equal(guardPath(p), p);
  // through the client: no request leaves for a kt-* name
  const calls = [];
  const c = cfClient({ accountId: ACCT, token: 'made-up', fetchImpl: async (u, o) => { calls.push([o.method, u]); return new Response(JSON.stringify({ success: true, result: {} })); } });
  await assert.rejects(() => c.call('GET', '/workers/scripts/kt-relay/settings'), /cf name/);
  await assert.rejects(() => c.call('PUT', '/r2/buckets/kt-backups'), /cf name/);
  await assert.rejects(() => c.call('DELETE', '/pages/projects/kt-site'), /cf name/);
  await assert.rejects(() => c.r2Has('kt-backups'), /cf name/);
  await assert.rejects(() => c.r2Create('kt-backups'), /cf name/);
  await assert.rejects(() => c.nsCreate('kt-cache'), /cf name/);
  assert.equal(calls.length, 0, 'not one request');
  await c.r2Has('assim-ls-live');
  assert.equal(calls.length, 1);
  // the script summary never hands out another Worker's name
  const c2 = cfClient({ accountId: ACCT, token: 'made-up', fetchImpl: async () => new Response(JSON.stringify({ success: true, result: [{ id: 'kt-relay', handlers: ['scheduled'] }, { id: 'assim-ls-api', handlers: ['fetch', 'scheduled'] }] })) });
  const sum = await c2.scriptsSummary();
  assert.deepEqual(sum, [{ own: false, scheduled: true, crons: null }, { own: true, scheduled: true, crons: null }]);
  assert.ok(!JSON.stringify(sum).includes('kt-'));
  // planted fault: a guard that only checks the prefix "assim" lets a look-alike through, and the list above catches it
  const loose = (n) => /^assim/.test(n);
  assert.equal(loose('assim-lsx') && loose('assim'), true);
});

test('the deploy: lease row, bucket, both secrets, the cron within the free plan\'s limit; never a kt-* request; public lines only', noSql, async () => {
  const PUBLIC = /^[\w .,:;()'’\-—–/<>=+·]*$/u;
  const clock = { t: NOW };
  const go = async (cf, env = {}, lines = []) => job('deploy', { env: { ...cf.env, ...env }, fetchImpl: cf.fetchImpl, wait: async (ms) => { clock.t += ms; }, clock: () => clock.t, say: (s) => lines.push(s), lock: { keys: { token: TOKEN } } });
  const cf = fakeCloud({ sqlite, clock });
  const lines = [];
  assert.equal(await go(cf, { GH_DISPATCH_TOKEN: 'made-up-github-token-0123456789' }, lines), 0, lines.join('\n'));
  assert.ok(cf.buckets.has('assim-ls-live'));
  assert.equal(cf.script.secrets.get('LIVE_WRITE_KEY'), KEY_HEX, 'the key the loop derives');
  assert.equal(cf.script.secrets.get('GH_DISPATCH_TOKEN'), 'made-up-github-token-0123456789');
  assert.deepEqual(cf.script.schedules, ['*/10 * * * *']);
  assert.ok(cf.db.prepare("SELECT name FROM lease WHERE name = 'loop'").get(), 'the lease row');
  assert.ok(lines.includes('ready: archive API yes; lease yes; live mirror yes; watchdog cron yes'));
  assert.ok(lines.some((l) => /^cron triggers: the free plan allows 5 an account \(Cloudflare's docs, read now\); other Workers' crons 2; this Worker wants 1$/.test(l)));
  assert.ok(lines.every((l) => PUBLIC.test(l) && !l.includes(KEY_HEX) && !l.includes('made-up-github') && !l.includes(ACCT)), lines.join('\n'));
  assert.ok(!cf.calls.some((c) => /kt-/.test(c.path)), 'no request names a kt-* resource');
  // the Worker now answers a signed lease and the mirror through its host
  const lc = liveClient({ base: 'https://assim-ls-api.made-up-sub.workers.dev', key: KEY, fetchImpl: cf.fetchImpl, now: () => clock.t });
  assert.equal((await lc.lease('take', 'github', 40)).ok, true);
  assert.equal((await lc.put('live.json', sealed({ v: 1 }, clock.t))).ok, true);
  // deploy again: secrets kept without the token, the bucket and the row left as they are
  const l2 = [];
  assert.equal(await go(cf, {}, l2), 0, l2.join('\n'));
  assert.equal(cf.script.secrets.get('GH_DISPATCH_TOKEN'), 'made-up-github-token-0123456789', 'kept by keep_bindings');
  assert.ok(l2.includes('R2 bucket assim-ls-live: already there'));
  assert.ok(l2.some((l) => l.startsWith('secret GH_DISPATCH_TOKEN: skipped')));
  // a full account: 5 other crons → the cron is not set and the deploy says so (and fails)
  const full = fakeCloud({ sqlite, clock, others: [1, 2, 3, 4, 5].map((i) => ({ id: `kt-w${i}`, handlers: ['scheduled'] })) });
  const l3 = [];
  assert.equal(await go(full, {}, l3), 1);
  assert.ok(l3.includes('watchdog cron: off (it would pass the free plan\'s 5)'));
  assert.deepEqual(full.script.schedules, []);
  assert.ok(!full.calls.some((c) => c.path.endsWith('/schedules') && c.method === 'PUT'));
  // docs unread: the last known number; Cloudflare refusing anyway: off, said plainly
  const nodocs = fakeCloud({ sqlite, clock, docs: null, others: [], cronLimit: 0 });
  const l4 = [];
  assert.equal(await go(nodocs, {}, l4), 1);
  assert.ok(l4.some((l) => l.includes('docs unread: the last known 5')));
  assert.ok(l4.some((l) => /^watchdog cron: off \(Cloudflare refused: request, codes 10063\)$/.test(l)), l4.join('\n'));
  // no R2 rights: the archive API still deploys, the run fails and says what is missing
  const nor2 = fakeCloud({ sqlite, clock, fail: (u, o) => (/\/r2\/buckets/.test(u.pathname) ? new Response(JSON.stringify({ success: false, errors: [{ code: 10042, message: 'made-up' }] }), { status: 403 }) : null) });
  const l5 = [];
  assert.equal(await go(nor2, {}, l5), 1);
  assert.ok(l5.some((l) => /^R2 bucket assim-ls-live: no \(auth, codes 10042; the token needs Workers R2 Storage: Edit\)$/.test(l)), l5.join('\n'));
  assert.ok(nor2.script.uploaded && !nor2.script.uploaded.metadata.bindings.some((b) => b.type === 'r2_bucket'));
  assert.ok(l5.some((l) => /^smoke: \/v1\/meta .*: pass$/.test(l)));
  // no passphrase for the job: no key, said plainly, the run fails
  const nokey = fakeCloud({ sqlite, clock });
  const l6 = [];
  assert.equal(await job('deploy', { env: nokey.env, fetchImpl: nokey.fetchImpl, wait: async (ms) => { clock.t += ms; }, clock: () => clock.t, say: (s) => l6.push(s) }), 1);
  assert.ok(l6.includes('live write key: no (LOCK_PASSPHRASE is not set for this job)'));
  assert.ok(!nokey.script.secrets.has('LIVE_WRITE_KEY'));
});

test('the free plan\'s cron limit read from Cloudflare\'s docs (markdown or HTML); nothing else mistaken for it', () => {
  assert.equal(freeCronLimit(LIMITS_MD), 5);
  assert.equal(freeCronLimit('<table><tr><th>Feature</th><th>Free</th><th>Paid</th></tr><tr><td><a href="/x">Cron Triggers</a></td><td>3</td><td>250</td></tr></table>'), 3);
  assert.equal(freeCronLimit('| Cron Triggers | 5 | 250 |'), 5);
  assert.equal(freeCronLimit('You can have up to 5 Cron Triggers per Worker.'), null, 'prose is not the table');
  assert.equal(freeCronLimit(''), null);
  assert.equal(freeCronLimit(null), null);
});

test('the archive\'s sealed copy leaves the lease row out, and still refuses any other unknown table', noSql, async () => {
  const db = new sqlite.DatabaseSync(':memory:');
  for (const m of parseMigrations(fs.readFileSync(SCHEMA_FILE, 'utf8'))) for (const s of m.statements) db.exec(s);
  db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  db.exec('INSERT INTO schema_migrations VALUES (1, 1), (2, 2)');
  db.exec(LEASE_SQL.table); db.exec(LEASE_SQL.row);
  const c = { async raw(_id, sql) { const rows = db.prepare(sql).all(); return { columns: rows[0] ? Object.keys(rows[0]) : [], rows: rows.map((r) => Object.values(r)), meta: { rows_read: rows.length } }; } };
  assert.deepEqual([...EPHEMERAL], ['lease']);
  const { archive } = await exportArchive(c, 'db');
  assert.ok(!archive.tables.some((t) => t.name === 'lease'));
  assert.ok(!archive.schema.some((r) => r[2] === 'lease'));
  db.exec('CREATE TABLE other (k TEXT PRIMARY KEY)');
  await assert.rejects(() => exportArchive(c, 'db'), /1 table\(s\) the copy does not know/);
});

test('the deployed modules stay import-free and quiet; the live section is documented and wired in the workflows', () => {
  const api = fs.readFileSync(new URL('../worker/api.mjs', import.meta.url), 'utf8');
  assert.equal(/^import /m.test(api), false);
  assert.equal(/console\.|process\./.test(api), false);
  const data = fs.readFileSync(new URL('../docs/DATA.md', import.meta.url), 'utf8');
  assert.match(data, /^## Primary lease and live data mirror/m);
  for (const w of ['x-lps-sig', 'x-lps-sha256', 'assim-ls-live-write', 'LIVE_WRITE_KEY', 'GH_DISPATCH_TOKEN', 'ASSIM_GH_TOKEN', 'assim-ls-live', '*/10 * * * *', 'https://assim-ls.pages.dev']) assert.ok(data.includes(w), w);
  const loop = fs.readFileSync(new URL('../.github/workflows/loop.yml', import.meta.url), 'utf8');
  assert.match(loop, /options: \[manual, self, watchdog, cf-watchdog, cf-schedule\]/);
  assert.match(loop, /out\/loop\/standby[\s\S]*the server is primary[\s\S]*node scripts\/publish-data\.mjs --own-keys/);
  assert.match(loop, /grep -q "'live-push'" scripts\/loop\.mjs; then node scripts\/loop\.mjs live-push \|\| true/);
  const wd = fs.readFileSync(new URL('../.github/workflows/watchdog.yml', import.meta.url), 'utf8');
  assert.match(wd, /LIVE_API: https:\/\/assim-ls-api\./);
  assert.match(wd, /LOCK_PASSPHRASE: \$\{\{ secrets\.LOCK_PASSPHRASE \}\}/);
  const wk = fs.readFileSync(new URL('../.github/workflows/worker.yml', import.meta.url), 'utf8');
  assert.match(wk, /GH_DISPATCH_TOKEN: \$\{\{ \(inputs\.mode == 'deploy'\) && secrets\.ASSIM_GH_TOKEN \|\| '' \}\}/);
  assert.match(wk, /LOCK_PASSPHRASE: \$\{\{ \(inputs\.mode == 'sync' \|\| inputs\.mode == 'deploy'\) && secrets\.LOCK_PASSPHRASE \|\| '' \}\}/);
  assert.match(wk, /test\/live\.test\.mjs/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-live-'));
  fs.rmSync(tmp, { recursive: true });
});
