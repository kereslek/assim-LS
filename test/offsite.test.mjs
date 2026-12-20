// The off-site copy in R2 (scripts/offsite.mjs, lib/r2.mjs; docs/RESTORE.md "Off-site copy (R2)"). Made-up data only: a
// made-up git repository, a made-up backup folder, a made-up account id, token and keys, and a fake rclone that keeps the
// "bucket" in a temp folder. Checks: the bucket guard refuses any other name; the manifest's exact shape; weekly retention
// keeps the newest 4 and deletes only weekly keys; data/latest is replaced; a second run the same day skips; a flipped byte
// fails the run; a failed archive export keeps the previous copy marked stale; the size guard; the restore; and no printed
// line ever holds the account id, a key, the token, the endpoint or another bucket's name.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { BUCKET, MANIFEST, R2Error, assertBucket, cfClient, rcloneEnv, rcloneStore, redactor, resolveCreds, safeKey, weeklyToDrop, writableKey, sha256hex, masker, execRclone, assertRemoteArgs } from '../lib/r2.mjs';
import { runOffsite, restoreOffsite, manifestProblems, dueCheck, makeBundle, walkFiles, probe, docLines, isoSec, gitAuthEnv, main, decide, inQuiet, stampOf } from '../scripts/offsite.mjs';
import { newLockFile, seal } from '../lib/lock.mjs';
import { sealArchive, tableSha, TABLES } from '../lib/d1backup.mjs';
import { openFolderCopy } from '../scripts/d1.mjs';

const ACCT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'made-up-cloudflare-token-value-0123456789';
const TOKEN_ID = 'fedcba9876543210fedcba9876543210';
const RW_ID = 'made-up-bucket-access-key-id-77';
const RW_SECRET = 'made-up-bucket-secret-access-key-0123456789abcdef';
const ENDPOINT = `https://${ACCT}.r2.cloudflarestorage.com`;
const OTHER = ['kt-backups', 'some-other-private-bucket'];
const DAY = 86400e3;
const SAT = Date.parse('2026-12-12T00:21:00Z'), SUN = Date.parse('2026-12-13T00:21:00Z');   // before the quiet window
const tmp = (p = 'offsite-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

// ---- a fake rclone: the bucket is a folder; ModTime is the fake clock at upload ----------------------------------------
function fakeRclone(root, { clock = () => Date.now(), corrupt = null } = {}) {
  const calls = [], times = new Map();
  const ok = (out = '') => ({ status: 0, stdout: Buffer.isBuffer(out) ? out : Buffer.from(out), stderr: '' });
  const fail = (msg) => ({ status: 3, stdout: Buffer.alloc(0), stderr: `ERROR : ${msg} (endpoint ${ENDPOINT})` });
  const loc = (a) => { const m = /^:s3:([^/]+)(?:\/(.*))?$/.exec(a); return m ? { abs: path.join(root, m[1], m[2] || ''), key: m[2] || '' } : null; };
  const exec = (bin, args, { env } = {}) => {
    calls.push({ args: [...args], env });
    const pos = args.filter((a) => !a.startsWith('-'));
    const [cmd, a, b] = pos;
    if (cmd === 'lsjson') {
      const base = loc(a).abs;
      if (!fs.existsSync(base)) return ok('[]');
      const out = walkFiles(base).map((f) => ({ Path: f.rel, Name: path.basename(f.rel), Size: f.size, ModTime: new Date(times.get(f.rel) ?? 0).toISOString(), IsDir: false }));
      return ok(JSON.stringify(out));
    }
    if (cmd === 'copyto') {
      const s = loc(a), d = loc(b);
      const src = s ? s.abs : a, dst = d ? d.abs : b;
      if (!fs.existsSync(src)) return fail('directory not found');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      if (d) {
        times.set(d.key, clock());
        if (corrupt && corrupt(d.key)) { const buf = fs.readFileSync(dst); buf[0] ^= 1; fs.writeFileSync(dst, buf); }
      }
      return ok();
    }
    if (cmd === 'cat') { const s = loc(a); return fs.existsSync(s.abs) ? ok(fs.readFileSync(s.abs)) : fail('object not found'); }
    if (cmd === 'deletefile') { const s = loc(a); if (!fs.existsSync(s.abs)) return fail('object not found'); fs.rmSync(s.abs); return ok(); }
    return fail('unknown command');
  };
  return { exec, calls, times };
}

// ---- made-up sources ----------------------------------------------------------------------------------------------------
function makeRepo({ handover = true } = {}) {
  const dir = tmp('offsite-src-');
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), 'internal utilities\n');
  if (handover) fs.writeFileSync(path.join(dir, 'HANDOVER.md'), '# Handover (made up)\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'one');
  git(dir, 'tag', 'v1');
  git(dir, 'checkout', '-q', '--orphan', 'data'); fs.writeFileSync(path.join(dir, 'x.json'), '{"lock":1}'); git(dir, 'add', 'x.json'); git(dir, 'commit', '-q', '-m', 'data');
  git(dir, 'checkout', '-q', 'main');
  return dir;
}
function makeData(stamp, { extra = {} } = {}) {
  const dir = path.join(tmp('offsite-data-'), stamp);
  fs.mkdirSync(path.join(dir, 'lock'), { recursive: true });
  const files = { 'live.json': '{"lock":1,"t":1,"iv":"a","ct":"made-up"}', 'history.json': '{"lock":1,"t":2,"iv":"b","ct":"made-up"}', 'lock.json': '{"lock":1}', 'keys.json': '{"keys":2}', 'lock/lock.json': '{"lock":1}', 'lock/inbox.json': '{"v":1}', ...extra };
  for (const [n, t] of Object.entries(files)) { if (t == null) continue; fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true }); fs.writeFileSync(path.join(dir, n), t); }
  return dir;
}
const fakeArchive = (ok = true) => async ({ dataDir, dir }) => {
  if (!ok) return { ok: false, files: [] };
  fs.mkdirSync(path.join(dir, 'd1'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lock'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'd1', 'archive.json'), JSON.stringify({ lock: 1, t: Date.now(), iv: 'c', ct: crypto.randomBytes(64).toString('base64') }));
  fs.copyFileSync(path.join(dataDir, 'keys.json'), path.join(dir, 'keys.json'));
  fs.copyFileSync(path.join(dataDir, 'lock', 'lock.json'), path.join(dir, 'lock', 'lock.json'));
  return { ok: true, files: walkFiles(dir) };
};
function rig({ now = SAT, corrupt = null, repo = makeRepo() } = {}) {
  const root = tmp('offsite-bucket-'), work = tmp('offsite-work-'), lines = [];
  const clk = { t: now };
  const clock = () => clk.t;
  const fake = fakeRclone(root, { clock, corrupt });
  const creds = { accessKeyId: RW_ID, secretAccessKey: RW_SECRET, endpoint: ENDPOINT };
  const store = rcloneStore({ env: rcloneEnv(creds, { PATH: process.env.PATH }), exec: fake.exec, clock });
  const hide = redactor([ACCT, TOKEN, TOKEN_ID, RW_ID, RW_SECRET, ENDPOINT, sha256hex(TOKEN)]);
  const say = (s) => lines.push(hide(s));
  const raw = [];
  const sayRaw = (s) => { raw.push(String(s)); say(s); };
  const run = (o = {}) => runOffsite({ store, work, clock, say: sayRaw, bundle: () => makeBundle({ repo, work }), archive: fakeArchive(o.archiveOk ?? true), dataDir: o.data ?? makeData('2026-12-12T0017Z'), ...o });
  return { root, work, store, fake, lines, raw, clk, run, repo, bucketDir: path.join(root, BUCKET) };
}
const bucketKeys = (r) => (fs.existsSync(r.bucketDir) ? walkFiles(r.bucketDir).map((f) => f.rel).sort() : []);
const readManifest = (r) => JSON.parse(fs.readFileSync(path.join(r.bucketDir, MANIFEST), 'utf8'));

// ---- the guards -----------------------------------------------------------------------------------------------------------
test('the bucket guard refuses every other name, and never repeats it', async () => {
  assert.equal(assertBucket(BUCKET), BUCKET);
  for (const name of [...OTHER, 'assim-ls-backups2', 'ASSIM-LS-BACKUPS', '', null, undefined]) {
    assert.throws(() => assertBucket(name), (e) => e instanceof R2Error && e.category === 'bucket' && !String(e.message).includes(String(name || '#')));
    if (name !== undefined) assert.throws(() => rcloneStore({ bucket: name, env: {}, exec: () => { throw new Error('rclone must not run'); } }), (e) => e.category === 'bucket');
  }
  let fetched = 0;
  const cf = cfClient({ token: TOKEN, accountId: ACCT, fetchImpl: async () => { fetched++; return new Response('{}'); } });
  for (const name of OTHER) {
    await assert.rejects(cf.createBucket(name), (e) => e.category === 'bucket');
    await assert.rejects(cf.publicAccess(name), (e) => e.category === 'bucket');
    await assert.rejects(cf.disableR2dev(name), (e) => e.category === 'bucket');
  }
  assert.equal(fetched, 0, 'no request is sent for another bucket');
  // the command-line guard: only this bucket's root or a key under it
  assert.deepEqual(assertRemoteArgs(['lsjson', '-R', `:s3:${BUCKET}`]), ['lsjson', '-R', `:s3:${BUCKET}`]);
  assertRemoteArgs(['copyto', '/tmp/x', `:s3:${BUCKET}/data/latest/x`]);
  for (const a of [':s3:kt-backups', ':s3:kt-backups/x', `:s3:${BUCKET}2/x`, `:s3:${BUCKET}-other`, ':s3,provider=Cloudflare:kt-backups/x', ':local:/etc', ':s3:'])
    assert.throws(() => assertRemoteArgs(['copyto', '/tmp/x', a]), (e) => e.category === 'bucket' && !e.message.includes('kt-'));
  assert.throws(() => assertRemoteArgs(['lsjson', null]), (e) => e.category === 'bucket');
});

test('every rclone call names this bucket only; writes and deletes only the layout\'s keys; keys are safe local paths', () => {
  const r = rig();
  const f = path.join(r.work, 'x'); fs.writeFileSync(f, 'x');
  for (const bad of ['../x', 'a/../b', '/abs', 'a//b', '', 'data/latest/.hidden']) assert.throws(() => safeKey(bad), (e) => e.category === 'key');
  for (const bad of ['notes.txt', 'code/old.bundle', 'code/weekly-x.bundle', 'data/other/x.json', 'archive/x.json']) {
    assert.throws(() => writableKey(bad), (e) => e.category === 'key');
    assert.throws(() => r.store.put(f, bad), (e) => e.category === 'key');
    assert.throws(() => r.store.del(bad), (e) => e.category === 'key');
  }
  r.store.put(f, 'data/latest/x');
  r.store.list(); r.store.cat('data/latest/x'); r.store.get('data/latest/x', path.join(r.work, 'y')); r.store.del('data/latest/x');
  assert.ok(r.fake.calls.length >= 5);
  for (const c of r.fake.calls) {
    for (const a of c.args) if (a.startsWith(':')) assert.ok(a === `:s3:${BUCKET}` || a.startsWith(`:s3:${BUCKET}/`), 'a remote of this bucket only');
    for (const s of [RW_ID, RW_SECRET, ENDPOINT, ACCT]) assert.ok(!c.args.some((a) => a.includes(s)), 'no secret on a command line');
    assert.equal(c.env.RCLONE_S3_ACCESS_KEY_ID, RW_ID);
    assert.equal(c.env.RCLONE_S3_ENDPOINT, ENDPOINT);
    assert.equal(c.env.RCLONE_S3_PROVIDER, 'Cloudflare');
    assert.equal(c.env.RCLONE_S3_NO_CHECK_BUCKET, 'true');
  }
});

test('credentials: the bucket keys first, else the token\'s id and SHA-256; masked inside Actions only; rclone\'s own RCLONE_* dropped', async () => {
  const masked = [];
  const env = { CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN, GITHUB_ACTIONS: 'true' };
  const a = await resolveCreds(env, { verifyToken: async () => TOKEN_ID, mask: masker(env, (s) => masked.push(s)) });
  assert.equal(a.source, 'api token');
  assert.equal(a.accessKeyId, TOKEN_ID);
  assert.equal(a.secretAccessKey, crypto.createHash('sha256').update(TOKEN).digest('hex'));
  assert.equal(a.endpoint, ENDPOINT);
  for (const v of [TOKEN_ID, a.secretAccessKey, ENDPOINT, ACCT]) assert.ok(masked.includes(`::add-mask::${v}\n`));
  const b = await resolveCreds({ ...env, ASSIM_R2_RW_ACCESS_KEY_ID: RW_ID, ASSIM_R2_RW_SECRET_ACCESS_KEY: RW_SECRET }, { verifyToken: async () => { throw new Error('not asked'); }, mask: () => {} });
  assert.equal(b.source, 'bucket keys');
  assert.equal(b.accessKeyId, RW_ID);
  const ro = await resolveCreds({ ASSIM_R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com', ASSIM_R2_ACCESS_KEY_ID: 'ro-key-id-0001', ASSIM_R2_SECRET_ACCESS_KEY: 'ro-secret-0001' }, { mask: () => {} });
  assert.equal(ro.source, 'read-only bucket keys');
  assert.equal(ro.endpoint, 'https://example.r2.cloudflarestorage.com');
  assert.ok(ro.secrets.includes('ro-secret-0001'));
  await assert.rejects(resolveCreds({ ASSIM_R2_ENDPOINT: 'http://plain.example', ASSIM_R2_ACCESS_KEY_ID: 'a', ASSIM_R2_SECRET_ACCESS_KEY: 'b' }, { mask: () => {} }), (e) => e.category === 'endpoint');
  const quiet = [];
  await resolveCreds({ CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN }, { verifyToken: async () => TOKEN_ID, mask: masker({}, (s) => quiet.push(s)) });
  assert.equal(quiet.length, 0, 'no ::add-mask:: outside Actions');
  await assert.rejects(resolveCreds({ CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN }, { verifyToken: async () => null, mask: () => {} }), (e) => e.category === 'token');
  await assert.rejects(resolveCreds({ CF_ACCOUNT_ID: 'nope' }, { mask: () => {} }), (e) => e.category === 'noaccount');
  const e = rcloneEnv(a, { RCLONE_CONFIG: '/home/x/.config/rclone.conf', RCLONE_S3_ENDPOINT: 'https://elsewhere.example', PATH: '/bin' });
  assert.equal(e.RCLONE_S3_ENDPOINT, ENDPOINT);
  assert.notEqual(e.RCLONE_CONFIG, '/home/x/.config/rclone.conf');
  assert.equal(fs.readFileSync(e.RCLONE_CONFIG, 'utf8'), '');
});

test('weekly retention keeps the newest 4 by date and only ever names weekly bundle keys', () => {
  const keys = ['code/latest.bundle', 'HANDOVER.md', 'data/latest/live.json', 'code/weekly-2026-11-01.bundle', 'code/weekly-2026-11-08.bundle',
    'code/weekly-2026-11-15.bundle', 'code/weekly-2026-11-22.bundle', 'code/weekly-2026-11-29.bundle', 'code/weekly-2026-12-06.bundle', 'code/weekly-x.bundle'];
  assert.deepEqual(weeklyToDrop(keys), ['code/weekly-2026-11-01.bundle', 'code/weekly-2026-11-08.bundle']);
  assert.deepEqual(weeklyToDrop(keys.slice(0, 7)), []);
  assert.deepEqual(weeklyToDrop([]), []);
});

// ---- the run ----------------------------------------------------------------------------------------------------------------
test('a run uploads the exact layout, a manifest of exactly the documented shape listing every other object, and verifies', async () => {
  const r = rig();
  const res = await r.run();
  assert.equal(res.code, 0, r.lines.join('\n'));
  const keys = bucketKeys(r);
  assert.deepEqual(keys, ['HANDOVER.md', MANIFEST, 'archive/latest/d1/archive.json', 'archive/latest/keys.json', 'archive/latest/lock/lock.json', 'code/latest.bundle',
    'data/latest/history.json', 'data/latest/keys.json', 'data/latest/live.json', 'data/latest/lock.json', 'data/latest/lock/inbox.json', 'data/latest/lock/lock.json']);
  const m = readManifest(r);
  assert.deepEqual(Object.keys(m), ['version', 'project', 'created_utc', 'code', 'data', 'archive', 'files']);
  assert.deepEqual(Object.keys(m.code), ['file', 'branch', 'head', 'refs']);
  assert.deepEqual(Object.keys(m.data), ['dir', 'stamp']);
  assert.deepEqual(Object.keys(m.archive), ['dir', 'stamp', 'stale']);
  assert.equal(m.version, 1); assert.equal(m.project, 'assim-ls'); assert.equal(m.created_utc, '2026-12-12T00:21:00Z');
  assert.deepEqual(m.code, { file: 'code/latest.bundle', branch: 'main', head: git(r.repo, 'rev-parse', 'main'), refs: 3 });
  assert.deepEqual(m.data, { dir: 'data/latest/', stamp: '2026-12-12T0017Z' });
  assert.deepEqual(m.archive, { dir: 'archive/latest/', stamp: '2026-12-12T0021Z', stale: false });
  assert.deepEqual(m.files.map((f) => f.path), keys.filter((k) => k !== MANIFEST));
  for (const f of m.files) {
    assert.deepEqual(Object.keys(f), ['path', 'size', 'sha256', 'time_utc']);
    const abs = path.join(r.bucketDir, f.path);
    assert.equal(f.size, fs.statSync(abs).size);
    assert.equal(f.sha256, crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
    assert.equal(f.time_utc, '2026-12-12T00:21:00Z');
  }
  assert.deepEqual(manifestProblems(m), []);
  // the uploaded data copy is byte for byte the folder
  assert.equal(fs.readFileSync(path.join(r.bucketDir, 'data/latest/live.json'), 'utf8'), '{"lock":1,"t":1,"iv":"a","ct":"made-up"}');
  // the public summary, then the manifest; the manifest goes up last
  const sum = r.lines.find((l) => l.startsWith('offsite: code '));
  assert.match(sum, /^offsite: code \d[\d,]* MB \(refs 3\), data 2026-12-12T0017Z, archive 2026-12-12T0021Z, 12 files, 0\.00 GB in bucket, verified; weekly bundles 0; handover: yes$/);
  assert.ok(r.lines.includes('offsite: MANIFEST.json:'));
  const puts = r.fake.calls.filter((c) => c.args[0] === 'copyto' && c.args.at(-1).startsWith(':s3:'));
  assert.equal(puts.at(-1).args.at(-1), `:s3:${BUCKET}/${MANIFEST}`);
  // the bundle clones to every branch and tag
  const c = tmp('offsite-clone-');
  git(c, 'clone', '-q', '--mirror', path.join(r.bucketDir, 'code/latest.bundle'), 'm.git');
  assert.deepEqual(git(path.join(c, 'm.git'), 'for-each-ref', '--format=%(refname)').split('\n').sort(), ['refs/heads/data', 'refs/heads/main', 'refs/tags/v1']);
});

test('the manifest shape check refuses anything else (an extra key, a missing one, a bad hash or path)', () => {
  const good = { version: 1, project: 'assim-ls', created_utc: '2026-12-12T00:21:00Z', code: { file: 'code/latest.bundle', branch: 'main', head: 'a'.repeat(40), refs: 3 },
    data: { dir: 'data/latest/', stamp: '2026-12-12T0017Z' }, archive: { dir: 'archive/latest/', stamp: null, stale: true },
    files: [{ path: 'code/latest.bundle', size: 1, sha256: 'b'.repeat(64), time_utc: '2026-12-12T00:21:00Z' }] };
  assert.deepEqual(manifestProblems(good), []);
  const bad = (f) => { const x = structuredClone(good); f(x); return manifestProblems(x).length > 0; };
  assert.ok(bad((x) => { x.account = ACCT; }));
  assert.ok(bad((x) => { x.code.endpoint = ENDPOINT; }));
  assert.ok(bad((x) => { delete x.archive.stale; }));
  assert.ok(bad((x) => { x.files[0].sha256 = 'zz'; }));
  assert.ok(bad((x) => { x.files[0].path = '../x'; }));
  assert.ok(bad((x) => { x.files.push({ ...x.files[0] }); }));
  assert.ok(bad((x) => { x.files[0].note = 'x'; }));
  assert.ok(bad((x) => { x.files = []; }));
  assert.ok(bad((x) => { x.data.stamp = 'today'; }));
});

test('idempotent: a second run the same UTC day with no newer backup uploads nothing; forced, it is a full run; the next day it runs', async () => {
  const r = rig();
  assert.equal((await r.run()).code, 0);
  const before = r.fake.calls.length;
  r.clk.t = SAT + 5 * 3600e3;
  const again = await r.run();
  assert.equal(again.code, 0); assert.equal(again.skipped, true);
  assert.ok(r.lines.includes('offsite data refresh: no (not newer: data 2026-12-12T0017Z, the manifest\'s 2026-12-12T0017Z)'));
  assert.equal(r.fake.calls.slice(before).filter((c) => c.args[0] === 'copyto' && c.args.at(-1).startsWith(':s3:')).length, 0, 'nothing uploaded');
  const forced = await r.run({ force: true });
  assert.equal(forced.code, 0); assert.notEqual(forced.skipped, true);
  assert.equal(readManifest(r).created_utc, '2026-12-12T05:21:00Z');
  assert.deepEqual(dueCheck(readManifest(r), SAT + DAY), { due: true, why: 'the newest copy is from 2026-12-12' });
  assert.equal(dueCheck(null, SAT).due, true);
});

test('data/latest is replaced: the new folder\'s files, and no key of the old set it lacks', async () => {
  const r = rig();
  assert.equal((await r.run({ data: makeData('2026-12-12T0017Z', { extra: { 'snapshots.json': '{"lock":1,"t":3,"iv":"c","ct":"made-up"}' } }) })).code, 0);
  assert.ok(bucketKeys(r).includes('data/latest/snapshots.json'));
  r.clk.t = SAT + DAY;
  assert.equal((await r.run({ data: makeData('2026-12-13T0017Z', { extra: { 'history.json': null, 'backtest.json': '{"lock":1,"t":4,"iv":"d","ct":"made-up"}' } }) })).code, 0);
  const data = bucketKeys(r).filter((k) => k.startsWith('data/latest/'));
  assert.deepEqual(data, ['data/latest/backtest.json', 'data/latest/keys.json', 'data/latest/live.json', 'data/latest/lock.json', 'data/latest/lock/inbox.json', 'data/latest/lock/lock.json']);
  assert.equal(readManifest(r).data.stamp, '2026-12-13T0017Z');
  assert.deepEqual(readManifest(r).files.map((f) => f.path), bucketKeys(r).filter((k) => k !== MANIFEST));
});

test('Sundays add a weekly bundle; six Sundays later the newest 4 are kept and nothing else was deleted', async () => {
  const r = rig({ now: SUN });
  for (let w = 0; w < 6; w++) {
    r.clk.t = SUN + w * 7 * DAY;
    const res = await r.run();
    assert.equal(res.code, 0, r.lines.join('\n'));
  }
  const weekly = bucketKeys(r).filter((k) => k.startsWith('code/weekly-'));
  assert.deepEqual(weekly, ['code/weekly-2026-12-27.bundle', 'code/weekly-2027-01-03.bundle', 'code/weekly-2027-01-10.bundle', 'code/weekly-2027-01-17.bundle']);
  for (const k of ['HANDOVER.md', 'code/latest.bundle', 'archive/latest/d1/archive.json', 'data/latest/live.json']) assert.ok(bucketKeys(r).includes(k));
  const dels = r.fake.calls.filter((c) => c.args[0] === 'deletefile').map((c) => c.args.at(-1));
  assert.deepEqual(dels.filter((k) => !k.includes('/data/latest/')), [`:s3:${BUCKET}/code/weekly-2026-12-13.bundle`, `:s3:${BUCKET}/code/weekly-2026-12-20.bundle`]);
  // the carried weekly entries keep their own upload time and hash
  const m = readManifest(r);
  assert.equal(m.files.find((f) => f.path === 'code/weekly-2026-12-27.bundle').time_utc, '2026-12-27T00:21:00Z');
  // a weekday adds none
  r.clk.t = SUN + 6 * 7 * DAY - 2 * DAY;
  await r.run({ force: true });
  assert.equal(bucketKeys(r).filter((k) => k.startsWith('code/weekly-')).length, 4);
});

test('the check catches a flipped byte in an uploaded object (the run ends red)', async () => {
  const r = rig({ corrupt: (key) => key === 'data/latest/live.json' });
  const res = await r.run();
  assert.equal(res.code, 1);
  assert.ok(res.problems.includes('a downloaded object\'s SHA-256 differs'));
  assert.ok(r.lines.some((l) => /verify FAIL/.test(l)));
  const r2 = rig({ corrupt: (key) => key === 'code/latest.bundle' });
  assert.equal((await r2.run()).code, 1, 'the bundle too');
  const r3 = rig({ corrupt: (key) => key === MANIFEST });
  const res3 = await r3.run();
  assert.equal(res3.code, 1);
  assert.ok(res3.problems.includes('MANIFEST.json reads back different'));
});

test('a failed archive export keeps the previous archive/latest, marked stale with its stamp; the rest uploads; the run ends red', async () => {
  const r = rig();
  assert.equal((await r.run()).code, 0);
  const prev = readManifest(r);
  const prevArch = prev.files.filter((f) => f.path.startsWith('archive/latest/'));
  r.clk.t = SAT + DAY;
  const res = await r.run({ archiveOk: false, data: makeData('2026-12-13T0017Z') });
  assert.equal(res.code, 1);
  const m = readManifest(r);
  assert.deepEqual(m.archive, { dir: 'archive/latest/', stamp: prev.archive.stamp, stale: true });
  assert.deepEqual(m.files.filter((f) => f.path.startsWith('archive/latest/')), prevArch);
  assert.equal(m.data.stamp, '2026-12-13T0017Z');
  assert.ok(r.lines.some((l) => /archive 2026-12-12T0021Z \(stale: the export failed\)/.test(l)));
  // an export that throws counts as failed, never stops the run
  r.clk.t = SAT + 2 * DAY;
  const thrown = await r.run({ archive: async () => { throw new Error('boom'); }, data: makeData('2026-12-14T0017Z') });
  assert.equal(thrown.code, 1);
  assert.equal(readManifest(r).archive.stale, true);
  assert.equal(readManifest(r).data.stamp, '2026-12-14T0017Z');
  // never had one: stamp null
  const n = rig();
  assert.equal((await n.run({ archiveOk: false })).code, 1);
  assert.deepEqual(readManifest(n).archive, { dir: 'archive/latest/', stamp: null, stale: true });
});

test('HANDOVER.md missing: skipped and said; a copy already in the bucket is carried', async () => {
  const r = rig({ repo: makeRepo({ handover: false }) });
  assert.equal((await r.run()).code, 0);
  assert.ok(!bucketKeys(r).includes('HANDOVER.md'));
  assert.ok(r.lines.some((l) => /handover: missing$/.test(l)));
  const c = rig();
  assert.equal((await c.run()).code, 0);
  const first = readManifest(c).files.find((f) => f.path === 'HANDOVER.md');
  c.clk.t = SAT + DAY;
  const bare = makeRepo({ handover: false });
  assert.equal((await c.run({ bundle: () => makeBundle({ repo: bare, work: c.work }) })).code, 0);
  assert.deepEqual(readManifest(c).files.find((f) => f.path === 'HANDOVER.md'), first, 'carried with its own hash and time');
});

test('the size guard: a bucket that would pass 5 GB uploads nothing and ends red', async () => {
  const r = rig();
  fs.mkdirSync(path.join(r.bucketDir, 'code'), { recursive: true });
  const big = path.join(r.bucketDir, 'code', 'weekly-2026-12-06.bundle');
  fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 5e9);   // sparse: no disk used
  const res = await r.run();
  assert.equal(res.code, 1);
  assert.ok(r.lines.some((l) => /would hold 5\.\d\d GB after this run: over the 5\.00 GB guard; nothing uploaded: FAIL/.test(l)));
  assert.equal(r.fake.calls.filter((c) => c.args[0] === 'copyto' && c.args.at(-1).startsWith(':s3:')).length, 0);
});

// ---- the data refresh (later backups the same day) ------------------------------------------------------------------------
const remotePuts = (calls) => calls.filter((c) => c.args[0] === 'copyto' && c.args.at(-1).startsWith(':s3:')).map((c) => c.args.at(-1).slice(`:s3:${BUCKET}/`.length));
const snap = (r, keep) => Object.fromEntries(bucketKeys(r).filter(keep).map((k) => [k, { sha: crypto.createHash('sha256').update(fs.readFileSync(path.join(r.bucketDir, k))).digest('hex'), t: r.fake.times.get(k) }]));

test('a data refresh replaces only data/latest and the manifest: code, archive, weekly and HANDOVER untouched; old keys deleted before the manifest', async () => {
  const r = rig({ now: SUN });
  assert.equal((await r.run({ data: makeData('2026-12-13T0017Z', { extra: { 'snapshots.json': '{"lock":1,"t":3,"iv":"c","ct":"old"}' } }) })).code, 0);
  const before = readManifest(r);
  const other = (k) => !k.startsWith('data/latest/') && k !== MANIFEST;
  const kept = snap(r, other);
  assert.ok(Object.keys(kept).includes('code/weekly-2026-12-13.bundle') && Object.keys(kept).includes('archive/latest/d1/archive.json') && Object.keys(kept).includes('HANDOVER.md'));
  const n0 = r.fake.calls.length;
  r.clk.t = SUN + 19 * 3600e3;
  const res = await r.run({ data: makeData('2026-12-13T1920Z', { extra: { 'live.json': '{"lock":1,"t":9,"iv":"z","ct":"newer"}' } }) });
  assert.equal(res.code, 0, r.lines.join('\n'));
  assert.equal(res.refreshed, true);
  assert.ok(r.lines.some((l) => /^offsite data refresh: data 2026-12-13T1920Z \(was 2026-12-13T0017Z\), 6 files, 0\.00 GB in bucket, verified$/.test(l)), r.lines.join('\n'));
  const calls = r.fake.calls.slice(n0);
  const puts = remotePuts(calls);
  assert.ok(puts.length === 7 && puts.slice(0, -1).every((k) => k.startsWith('data/latest/')) && puts.at(-1) === MANIFEST, 'data files first, the manifest last, nothing else');
  const dels = calls.map((c, i) => [c, i]).filter(([c]) => c.args[0] === 'deletefile');
  assert.deepEqual(dels.map(([c]) => c.args.at(-1)), [`:s3:${BUCKET}/data/latest/snapshots.json`]);
  const mIdx = calls.findIndex((c) => c.args[0] === 'copyto' && c.args.at(-1) === `:s3:${BUCKET}/${MANIFEST}`);
  assert.ok(dels.every(([, i]) => i < mIdx), 'old keys are gone before the manifest is written');
  assert.deepEqual(snap(r, other), kept, 'code, archive, weekly and HANDOVER: the same bytes, never uploaded again');
  const m = readManifest(r);
  assert.deepEqual(manifestProblems(m), []);
  assert.equal(m.created_utc, before.created_utc);
  assert.deepEqual(m.code, before.code); assert.deepEqual(m.archive, before.archive);
  assert.deepEqual(m.data, { dir: 'data/latest/', stamp: '2026-12-13T1920Z' });
  assert.deepEqual(m.files.map((f) => f.path), bucketKeys(r).filter((k) => k !== MANIFEST));
  for (const f of m.files.filter((x) => other(x.path))) assert.deepEqual(f, before.files.find((x) => x.path === f.path));
  assert.equal(m.files.find((f) => f.path === 'data/latest/live.json').time_utc, '2026-12-13T19:21:00Z');
  assert.equal(fs.readFileSync(path.join(r.bucketDir, 'data/latest/live.json'), 'utf8'), '{"lock":1,"t":9,"iv":"z","ct":"newer"}');
  assert.equal((await restoreOffsite({ store: r.store, to: tmp('offsite-restore-'), say: () => {} })).ok, true);
  // a refresh catches a flipped byte too
  const c = rig({ corrupt: (k) => k === 'data/latest/history.json' && c.clk.t > SAT + 3600e3 });
  assert.equal((await c.run()).code, 0);
  c.clk.t = SAT + 10 * 3600e3;
  const bad = await c.run({ data: makeData('2026-12-12T1020Z') });
  assert.equal(bad.code, 1);
  assert.ok(bad.problems.includes('a downloaded object\'s SHA-256 differs'));
  assert.ok(c.lines.some((l) => /^offsite data refresh: .* verify FAIL/.test(l)));
});

test('the quiet window (00:30-03:30 UTC): no refresh and no day\'s copy starts in it; forced, a run does; not newer: no refresh', async () => {
  const r = rig();
  assert.equal((await r.run()).code, 0);
  const n0 = r.fake.calls.length;
  for (const hm of ['00:30', '01:00', '02:00', '03:29']) {
    r.clk.t = Date.parse(`2026-12-12T${hm}:00Z`);
    const res = await r.run({ data: makeData('2026-12-12T0220Z') });
    assert.equal(res.skipped, true, hm);
    assert.equal(r.lines.at(-1), 'offsite data refresh: no (quiet window 00:30-03:30 UTC)');
  }
  assert.equal(remotePuts(r.fake.calls.slice(n0)).length, 0, 'nothing uploaded in the window');
  r.clk.t = Date.parse('2026-12-12T03:30:00Z');
  assert.equal((await r.run({ data: makeData('2026-12-12T0220Z') })).refreshed, true, 'from 03:30 it refreshes');
  r.clk.t = Date.parse('2026-12-12T05:30:00Z');
  assert.equal((await r.run({ data: makeData('2026-12-12T0220Z') })).skipped, true);
  assert.equal(r.lines.at(-1), 'offsite data refresh: no (not newer: data 2026-12-12T0220Z, the manifest\'s 2026-12-12T0220Z)');
  assert.equal((await r.run({ data: makeData('2026-12-12T0017Z') })).skipped, true, 'an older backup: no');
  // the next day's copy waits for the window to end, unless forced
  r.clk.t = Date.parse('2026-12-13T01:00:00Z');
  const n1 = r.fake.calls.length;
  assert.equal((await r.run({ data: makeData('2026-12-13T0017Z') })).skipped, true);
  assert.match(r.lines.at(-1), /^offsite: no \(quiet window 00:30-03:30 UTC/);
  assert.equal(remotePuts(r.fake.calls.slice(n1)).length, 0);
  const forced = await r.run({ data: makeData('2026-12-13T0017Z'), force: true });
  assert.equal(forced.code, 0); assert.equal(readManifest(r).created_utc, '2026-12-13T01:00:00Z');
  // decide() on its own
  const prev = readManifest(r);
  assert.equal(decide(prev, Date.parse('2026-12-13T12:00:00Z'), { newest: '2026-12-13T1120Z' }).mode, 'refresh');
  assert.equal(decide(prev, Date.parse('2026-12-13T12:00:00Z'), { newest: '2026-12-13T0017Z' }).mode, 'none');
  assert.equal(decide(prev, Date.parse('2026-12-14T00:10:00Z')).mode, 'full');
  assert.equal(decide(prev, Date.parse('2026-12-14T00:40:00Z')).mode, 'none');
  assert.equal(decide(prev, Date.parse('2026-12-14T00:40:00Z'), { force: true }).mode, 'full');
  assert.deepEqual(['00:29', '00:30', '03:29', '03:30'].map((hm) => inQuiet(Date.parse(`2026-12-14T${hm}:00Z`))), [false, true, true, false]);
});

// The owner's vault job (tools/vault/75-assim-ls.sh, unchanged): its own verification (the Python part) over what it would
// download, after a day's copy and after a refresh. Its age checks use the real clock, so the times here are recent.
const VAULT = new URL('../tools/vault/75-assim-ls.sh', import.meta.url);
const havePython = spawnSync('python3', ['-c', 'pass'], { stdio: 'ignore' }).status === 0;
function vaultVerify(bucketDir) {
  const text = fs.readFileSync(VAULT, 'utf8');
  const py = text.slice(text.indexOf("<<'PY'\n") + 7, text.indexOf('\nPY\n'));
  const inc = tmp('offsite-vault-inc-'), weekly = tmp('offsite-vault-weekly-');
  for (const f of walkFiles(bucketDir)) {
    const dst = /^code\/weekly-.*\.bundle$/.test(f.rel) ? path.join(weekly, path.basename(f.rel)) : path.join(inc, f.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(f.abs, dst);
  }
  return spawnSync('python3', ['-I', '-', inc, weekly, '48'], { input: py, encoding: 'utf8' }).stdout.trim();
}
test('the vault\'s own verification passes after a day\'s copy and after a data refresh (and fails on a flipped byte)', { skip: !(havePython && fs.existsSync(VAULT)) && 'python3 or the vault script is missing' }, async () => {
  const now = Date.now(), day0 = Math.floor(now / DAY) * DAY;
  const tFull = day0 + 5 * 3600e3 <= now ? day0 + 5 * 3600e3 : day0 - DAY + 5 * 3600e3, tRef = tFull + 3 * 3600e3;
  const r = rig({ now: tFull });
  assert.equal((await r.run({ data: makeData(stampOf(tFull - 4 * 60e3)) })).code, 0);
  assert.match(vaultVerify(r.bucketDir), /^OK code\/latest\.bundle /);
  r.clk.t = tRef;
  const res = await r.run({ data: makeData(stampOf(tRef - 4 * 60e3), { extra: { 'history.json': null, 'backtest.json': '{"lock":1,"t":5,"iv":"e","ct":"x"}' } }) });
  assert.equal(res.refreshed, true, r.lines.join('\n'));
  assert.match(vaultVerify(r.bucketDir), /^OK code\/latest\.bundle /);
  const f = path.join(r.bucketDir, 'data/latest/backtest.json'), buf = fs.readFileSync(f); buf[2] ^= 1; fs.writeFileSync(f, buf);
  assert.match(vaultVerify(r.bucketDir), /^ERR data\/latest\/backtest\.json does not match its SHA-256/);
});

// ---- the restore ------------------------------------------------------------------------------------------------------------
test('the restore: every file against the manifest, the bundle cloned at the manifest\'s head; a flipped byte fails it', async () => {
  const r = rig({ now: SUN });
  assert.equal((await r.run()).code, 0);
  const to = tmp('offsite-restore-'), lines = [];
  const res = await restoreOffsite({ store: r.store, to, say: (s) => lines.push(s) });
  assert.equal(res.ok, true, lines.join('\n'));
  assert.equal(git(res.clone, 'rev-parse', 'HEAD'), git(r.repo, 'rev-parse', 'main'));
  assert.ok(fs.existsSync(path.join(to, 'data/latest/live.json')));
  assert.ok(!fs.existsSync(path.join(to, 'code/weekly-2026-12-13.bundle')), 'weekly bundles are checked, then not kept');
  assert.ok(lines.some((l) => /git clone of the bundle: [0-9a-f]{7,} \d{4}-\d\d-\d\dT/.test(l)));
  const buf = fs.readFileSync(path.join(r.bucketDir, 'data/latest/history.json')); buf[3] ^= 1;
  fs.writeFileSync(path.join(r.bucketDir, 'data/latest/history.json'), buf);
  const bad = await restoreOffsite({ store: r.store, to: tmp('offsite-restore-'), say: () => {} });
  assert.equal(bad.ok, false);
  fs.writeFileSync(path.join(r.bucketDir, 'data/latest/stray.json'), '{}');
  const lines2 = [];
  assert.equal((await restoreOffsite({ store: r.store, to: tmp('offsite-restore-'), say: (s) => lines2.push(s) })).ok, false);
  assert.ok(lines2.some((l) => /extra 1, missing 0\): FAIL/.test(l)));
});

test('archive/latest opens on its own: the sealed copy with its keys.json and lock, no other folder needed', () => {
  const pass = 'made-up passphrase for the archive test';
  const lock = newLockFile(pass, 1000);
  const dir = path.join(tmp('offsite-arch-'), 'archive', 'latest');
  fs.mkdirSync(path.join(dir, 'd1'), { recursive: true }); fs.mkdirSync(path.join(dir, 'lock'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lock', 'lock.json'), JSON.stringify(lock));
  const t = Date.now() - 3600e3;
  const archive = { v: 1, kind: 'd1-archive', db: 'assim-ls-archive', t, t1: t + 1000, schemaVersion: 2, read: 0,
    schema: TABLES.map((x) => ['table', x.name, x.name, `CREATE TABLE ${x.name} (x)`]), tables: TABLES.map((x) => ({ name: x.name, key: [...x.key], cols: [], n: 0, sha256: tableSha([], []), data: [] })) };
  const { aes } = (() => { const raw = crypto.pbkdf2Sync(pass, Buffer.from(lock.salt, 'base64'), lock.iter, 64, 'sha256'); return { aes: raw.subarray(0, 32) }; })();
  fs.writeFileSync(path.join(dir, 'd1', 'archive.json'), JSON.stringify(sealArchive(archive, aes)));
  const r = openFolderCopy(dir, { lockDir: path.join(dir, 'lock'), env: { LOCK_PASSPHRASE: pass }, maxAgeD: 3 });
  assert.equal(r.ok, true, r.lines.join('\n'));
  assert.throws(() => openFolderCopy(dir, { lockDir: path.join(dir, 'lock'), env: { LOCK_PASSPHRASE: 'wrong' } }));
  void seal;
});

// ---- nothing private in what is printed --------------------------------------------------------------------------------------
test('nothing private is printed: not the account id, the token, its id, a key, the endpoint, nor another bucket\'s name', async () => {
  // a run whose rclone fails with the endpoint in its error text, a run that passes, and the probe; console.* caught too
  const stray = [], saved = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) { saved[k] = console[k]; console[k] = (...a) => stray.push(a.join(' ')); }
  try { await privateCheck(stray); } finally { Object.assign(console, saved); }
});
async function privateCheck(stray) {
  await resolveCreds({ CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN }, { verifyToken: async () => TOKEN_ID, mask: () => {} });
  const r = rig({ now: SUN });
  await r.run();
  const failing = rcloneStore({ env: {}, exec: () => ({ status: 1, stdout: Buffer.alloc(0), stderr: `Failed: Put "${ENDPOINT}/${BUCKET}/x": 403 Forbidden key ${RW_ID}` }) });
  await assert.rejects(async () => failing.list(), (e) => e.category === 'auth' && !e.message.includes(ACCT));
  const bucketsSeen = [];
  const fetchImpl = async (url, opts) => {
    const u = String(url);
    const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/user/tokens/verify')) return json({ success: true, result: { id: TOKEN_ID, status: 'active' } });
    if (/\/r2\/buckets\?/.test(u)) { bucketsSeen.push(1); return json({ success: true, result: { buckets: [...OTHER.map((name) => ({ name })), { name: BUCKET }] }, result_info: {} }); }
    if (u.endsWith('/domains/managed')) return json({ success: true, result: { enabled: false, domain: `pub-${ACCT}.r2.dev` } });
    if (u.endsWith('/domains/custom')) return json({ success: true, result: { domains: [] } });
    return json({ success: false }, 404);
  };
  const probeLines = [];
  const hide = redactor([ACCT, TOKEN, TOKEN_ID, sha256hex(TOKEN), ENDPOINT]);
  const out = await probe({ env: { CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN, PATH: process.env.PATH }, say: (s) => probeLines.push(String(s)), exec: fakeRclone(tmp('offsite-pb-')).exec, fetchImpl });
  assert.equal(bucketsSeen.length, 1);
  assert.equal(out.exists, true); assert.equal(out.private, true);
  assert.ok(probeLines.some((l) => /buckets in the account: 3; assim-ls-backups exists: yes/.test(l)));
  assert.ok(probeLines.some((l) => /S3 with the API token's derived keys: lists the bucket: yes \(0 objects\); writes, reads back and deletes an object: yes/.test(l)));
  const all = [...r.raw, ...probeLines, ...stray];
  for (const s of [ACCT, TOKEN, TOKEN_ID, RW_ID, RW_SECRET, ENDPOINT, sha256hex(TOKEN), ...OTHER, 'r2.cloudflarestorage.com', 'pub-']) {
    assert.ok(!all.some((l) => l.includes(s)), `never printed: ${s.slice(0, 6)}…`);
  }
  // the printed manifest holds only keys, sizes, hashes, times, stamps, the branch and a commit sha
  const m = readManifest(r);
  const allowed = new Set(['version', 'project', 'created_utc', 'code', 'file', 'branch', 'head', 'refs', 'data', 'dir', 'stamp', 'archive', 'stale', 'files', 'path', 'size', 'sha256', 'time_utc']);
  const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { assert.ok(allowed.has(k), k); walk(v); } };
  walk(m);
  // the redactor hides a secret wherever it turns up
  assert.equal(redactor([ACCT])(`x ${ENDPOINT} y`), 'x https://***.r2.cloudflarestorage.com y');
  assert.equal(isoSec(SAT), '2026-12-12T00:21:00Z');
  assert.ok(gitAuthEnv('t0ken').GIT_CONFIG_VALUE_0.startsWith('AUTHORIZATION: basic '));
  assert.deepEqual(gitAuthEnv(''), {});
}

test('due: yes on an empty bucket; not set up (auth) skips green after a backup and ends red when scheduled; no secret printed', async () => {
  const env = { CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN, PATH: process.env.PATH };
  const out = [];
  const print = (s) => out.push(String(s));
  const ok = fakeRclone(tmp('offsite-due-')).exec;
  const clock = () => SAT + 9 * 3600e3;
  assert.equal(await main(['due'], { env, print, exec: ok, verifyToken: async () => TOKEN_ID, clock }), 0);
  assert.match(out.at(-1), /^offsite due: yes \(the day's copy: no manifest in the bucket yet\); credentials: api token$/);
  assert.equal(await main(['due'], { env, print, exec: ok, verifyToken: async () => TOKEN_ID, clock: () => SAT + 3600e3 }), 0);
  assert.match(out.at(-1), /^offsite: no \(quiet window 00:30-03:30 UTC/);
  const denied = () => ({ status: 1, stdout: Buffer.alloc(0), stderr: `AccessDenied: ${ENDPOINT} 403` });
  assert.equal(await main(['due'], { env: { ...env, GITHUB_EVENT_NAME: 'workflow_run' }, print, exec: denied, verifyToken: async () => TOKEN_ID }), 0);
  assert.match(out.at(-1), /^offsite due: no \(R2 not reachable with the credentials here: auth;/);
  assert.equal(await main(['due'], { env: { ...env, GITHUB_EVENT_NAME: 'schedule' }, print, exec: denied, verifyToken: async () => TOKEN_ID }), 1);
  assert.equal(await main(['due'], { env: { ...env, GITHUB_EVENT_NAME: 'schedule' }, print, exec: ok, verifyToken: async () => null }), 1);
  assert.match(out.at(-1), /^offsite due: no \(R2 credentials: token;/);
  for (const s of [ACCT, TOKEN, TOKEN_ID, ENDPOINT, sha256hex(TOKEN)]) assert.ok(!out.some((l) => l.includes(s)));
});

test('the docs lines: only the free-tier and limit lines of a page', () => {
  const html = '<html><script>var free=1</script><h2>Free tier</h2><table><tr><td>Storage</td><td>10 GB-month / month</td></tr><tr><td>Class A Operations</td><td>1 million requests / month</td></tr></table><p>Unrelated text about colours.</p><p>Object size: 5 TiB max; single upload 5 GiB</p></html>';
  const l = docLines(html);
  assert.ok(l.includes('Free tier'));
  assert.ok(l.some((x) => /Storage \| 10 GB-month/.test(x)));
  assert.ok(l.some((x) => /Object size/.test(x)));
  assert.ok(!l.some((x) => /colours|var free/.test(x)));
});

// ---- the real rclone (Ubuntu's 1.60, as in Actions) against a local S3 stand-in, when rclone is installed -----------------
const haveRclone = spawnSync('rclone', ['version'], { stdio: 'ignore' }).status === 0;
test('with the real rclone: a run, a skip, a restore; signed with the key from the environment, never one on a command line', { skip: !haveRclone && 'rclone is not installed here' }, async () => {
  const srv = spawn(process.execPath, [new URL('./fakes/s3.mjs', import.meta.url).pathname], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const url = await new Promise((resolve, reject) => { srv.stdout.on('data', (d) => { const m = /listening (\S+)/.exec(String(d)); if (m) resolve(m[1]); }); srv.on('exit', () => reject(new Error('fake s3 exited'))); });
    const env = rcloneEnv({ accessKeyId: RW_ID, secretAccessKey: RW_SECRET, endpoint: url }, { PATH: process.env.PATH, HOME: os.tmpdir() });
    const argvs = [];
    const exec = (bin, args, o) => { argvs.push(args); return execRclone(bin, args, o); };
    const repo = makeRepo(), work = tmp('offsite-real-'), lines = [];
    const store = rcloneStore({ env, exec });
    const go = (o = {}) => runOffsite({ store, work, clock: () => SUN, say: (l) => lines.push(l), bundle: () => makeBundle({ repo, work }), archive: fakeArchive(true), dataDir: makeData('2026-12-13T0017Z'), ...o });
    const res = await go();
    assert.equal(res.code, 0, lines.join('\n'));
    const keys = store.list().map((o) => o.key);
    assert.ok(keys.includes('code/weekly-2026-12-13.bundle') && keys.includes('code/latest.bundle') && keys.includes(MANIFEST));
    assert.deepEqual(res.manifest.files.map((f) => f.path), keys.filter((k) => k !== MANIFEST));
    for (const f of res.manifest.files) assert.match(f.time_utc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal((await go()).skipped, true);
    const back = await restoreOffsite({ store, to: tmp('offsite-real-restore-'), say: (l) => lines.push(l) });
    assert.equal(back.ok, true, lines.join('\n'));
    const seen = await (await fetch(`${url}/__seen`)).json();
    assert.deepEqual(seen.keys, [RW_ID], 'every request signed with the environment\'s key');
    for (const a of argvs) for (const s of [RW_ID, RW_SECRET, url]) assert.ok(!a.some((x) => x.includes(s)), 'no key or endpoint on a command line');
  } finally { srv.kill(); }
});
