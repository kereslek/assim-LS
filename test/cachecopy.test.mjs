// The market caches' sealed copy (scripts/cachecopy.mjs; backup.yml, offsite.yml's data/latest, restore-drill.yml): out/cache's market
// files sealed with the lock into <stamp>/cache/market.json, byte for byte, and nothing in plaintext; the check, the restore onto a
// new host, the rehearsal's check, the off-site copy's file list, and the backup branch taking it weekly. Planted faults: a
// plaintext cache in the copy, a flipped byte, a file changed. Made-up data only (MOCKUP · MADE-UP NUMBERS).
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { deriveKeys, isEnvelope, newLockFile, seal } from '../lib/lock.mjs';
import { migrateKeys } from '../lib/keyring.mjs';
import { CACHE_DIR, CACHE_FILE, MAX_KB, checkCopy, checkFolder, collect, isMarketCache, openCopy, openInto, sealInto } from '../scripts/cachecopy.mjs';
import { cacheDueOnBranch, folderTree, gitIn, rehearse } from '../scripts/backup.mjs';
import { walkFiles } from '../scripts/offsite.mjs';

const NOW = Date.UTC(2026, 11, 20, 18, 41), STAMP = '2026-12-20T1841Z';
const PASS = 'made-up passphrase for the caches copy', LOCK = newLockFile(PASS, 1000);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lps-cache-'));
// made-up market caches: each file holds a marker string that must never appear outside the sealed copy
const MARK = (n) => `made-up-marker-${n}-0x${'5e'.repeat(20)}`;
function cacheDir() {
  const dir = tmp();
  const files = {
    'history.json': { v: 1, entries: { 'ethereum:0x1': { day: '2026-12-20', t: NOW, pts: [[1, 2]], src: 'defillama', m: MARK('h') } } },
    'history-1h.json': { v: 1, entries: { 'ethereum:0x1': { t: NOW, pts: [[3600, 2.5]], m: MARK('hh') } } },
    'universe.json': { t: NOW, coins: [MARK('u')] }, 'links.json': { v: 1, cg: { m: MARK('l') } }, 'apis.json': { day: '2026-12-20', m: MARK('a') },
    'v3-created-ethereum.json': { v: 1, last: 24_000_000, m: MARK('ev') }, 'senders.json': { m: MARK('s') },
    'keyrpc-infura.json': { day: '2026-12-20', n: 5, m: MARK('k') }, 'd1raw.json': { v: 1, asked: { m: MARK('d') } }, 'notes.txt': MARK('x'),
  };
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), typeof v === 'string' ? v : JSON.stringify(v));
  fs.mkdirSync(path.join(dir, 'sub'));
  return dir;
}
function staged({ keys = true } = {}) {
  const root = tmp(), lockDir = path.join(root, 'lock'), folder = path.join(root, 'stage', STAMP);
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'lock.json'), JSON.stringify(LOCK));
  fs.mkdirSync(path.join(folder, 'lock'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'lock', 'lock.json'), JSON.stringify(LOCK));
  fs.writeFileSync(path.join(folder, 'lock.json'), JSON.stringify(LOCK));
  const d = deriveKeys(PASS, LOCK.salt, LOCK.iter);
  let vault = { aes: d.aes };
  if (keys) { const m = migrateKeys({ pass: d.aes, token: d.token, iter: 1000, t: NOW }); vault = m.v; fs.writeFileSync(path.join(folder, 'keys.json'), JSON.stringify(m.keysFile)); }
  fs.writeFileSync(path.join(folder, 'live.json'), JSON.stringify(seal({ v: 1, t: NOW - 5 * 60e3 }, vault.mdek ?? vault.aes, { t: NOW - 5 * 60e3 })));
  return { root, lockDir, folder, vault, stageDir: path.join(root, 'stage') };
}
const ENV = { LOCK_PASSPHRASE: PASS };
const quiet = () => { const lines = []; return { say: (s) => lines.push(String(s)), lines }; };
// every file under a folder whose bytes hold any cache's plaintext (a marker): the off-site copy must have none
const leaks = (dir) => walkFiles(dir).filter((f) => { const t = fs.readFileSync(f.abs, 'utf8'); return /made-up-marker-/.test(t); }).map((f) => f.rel);

test('seal: the market caches, byte for byte, sealed with the lock under the folder\'s owner slot; bookkeeping files left out; no plaintext; counts only', () => {
  const dir = cacheDir(), s = staged(), q = quiet();
  assert.equal(sealInto({ cacheDir: dir, out: s.folder, lockDir: s.lockDir, env: ENV, now: NOW, say: q.say }), 0, q.lines.join('\n'));
  const file = path.join(s.folder, CACHE_DIR, CACHE_FILE), env = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(isEnvelope(env) && env.t === NOW && env.z === 1);
  assert.deepEqual(leaks(s.root), [], 'no cache plaintext anywhere in the staged folder');
  const x = openCopy(env, [s.vault.aes]);
  assert.throws(() => openCopy(env, [s.vault.mdek]), /does not open/, 'not the market key guests hold');
  assert.deepEqual(x.files.map((f) => f.name), ['apis.json', 'history-1h.json', 'history.json', 'links.json', 'senders.json', 'universe.json', 'v3-created-ethereum.json']);
  for (const f of x.files) assert.equal(f.text, fs.readFileSync(path.join(dir, f.name), 'utf8'), f.name);
  assert.ok(checkCopy(x).ok);
  assert.ok(!isMarketCache('keyrpc-infura.json') && !isMarketCache('d1raw.json') && isMarketCache('v3-created-base.json'));
  assert.match(q.lines[0], /^market caches: 7 files, [\d,]+ KB → sealed [\d,]+ KB \(3 bookkeeping files left out\); newest file [\d.]+ h old; opens with the lock and reads back: pass$/);
  assert.ok(!q.lines.join('\n').includes('history') && !/made-up-marker/.test(q.lines.join('\n')), 'no file name, no content');
  // a second copy into the same folder is refused; a wrong passphrase stops before anything is read; no cache folder: nothing
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(sealInto({ cacheDir: dir, out: s.folder, lockDir: s.lockDir, env: ENV, now: NOW, say: () => {} }), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const s2 = staged();
  assert.throws(() => sealInto({ cacheDir: dir, out: s2.folder, lockDir: s2.lockDir, env: { LOCK_PASSPHRASE: 'not it' }, now: NOW, say: () => {} }));
  assert.ok(!fs.existsSync(path.join(s2.folder, CACHE_DIR)));
  const q3 = quiet();
  assert.equal(sealInto({ cacheDir: path.join(dir, 'nope'), out: s2.folder, lockDir: s2.lockDir, env: ENV, now: NOW, say: q3.say }), 0);
  assert.deepEqual(q3.lines, ['market caches: none to copy (no cache folder)']);
  // the legacy lock (no keys.json yet): the lock's own key
  const s4 = staged({ keys: false });
  assert.equal(sealInto({ cacheDir: dir, out: s4.folder, lockDir: s4.lockDir, env: ENV, now: NOW, say: () => {} }), 0);
  assert.ok(checkCopy(openCopy(JSON.parse(fs.readFileSync(path.join(s4.folder, CACHE_DIR, CACHE_FILE), 'utf8')), [deriveKeys(PASS, LOCK.salt, LOCK.iter).aes])).ok);
  assert.ok(MAX_KB < 50_000);
});

test('check and open: every file\'s size and checksum; a flipped byte or a changed file fails; a folder without a copy passes only as optional; open restores the files (kept unless forced)', () => {
  const dir = cacheDir(), s = staged();
  sealInto({ cacheDir: dir, out: s.folder, lockDir: s.lockDir, env: ENV, now: NOW, say: () => {} });
  const q = quiet();
  assert.equal(checkFolder({ folder: s.folder, lockDir: s.lockDir, env: ENV, now: NOW + 3600e3, maxAgeH: 50, say: q.say }), 0, q.lines.join('\n'));
  assert.match(q.lines[0], /^market caches' copy: [\d,]+ KB sealed; opens with the lock: yes; 7 files, [\d,]+ KB; sealed 1 h ago; every file's size and checksum: pass; at most 50 h old: pass$/);
  assert.equal(checkFolder({ folder: s.folder, lockDir: s.lockDir, env: ENV, now: NOW + 51 * 3600e3, maxAgeH: 50, say: () => {} }), 1, 'too old');
  // planted: a changed file inside the copy; a flipped byte of the envelope
  const file = path.join(s.folder, CACHE_DIR, CACHE_FILE), env = JSON.parse(fs.readFileSync(file, 'utf8'));
  const x = openCopy(env, [s.vault.aes]);
  x.files[1].text = x.files[1].text.replace('2.5', '2.6');
  assert.deepEqual(checkCopy(x).problems, ['1 file(s): size or checksum']);
  const ct = Buffer.from(env.ct, 'base64'); ct[ct.length >> 1] ^= 1;
  assert.throws(() => openCopy({ ...env, ct: ct.toString('base64') }, [s.vault.aes]), /does not open/);
  // optional: a backup folder from before the copy existed
  const empty = staged();
  assert.equal(checkFolder({ folder: empty.folder, lockDir: empty.lockDir, env: ENV, say: () => {} }), 1);
  assert.equal(checkFolder({ folder: empty.folder, lockDir: empty.lockDir, env: ENV, optional: true, say: () => {} }), 0);
  // open onto a new host's empty cache folder: every file back, byte for byte; an existing file kept unless --force
  const to = path.join(tmp(), 'cache');
  const qo = quiet();
  assert.equal(openInto({ folder: s.folder, to, lockDir: s.lockDir, env: ENV, say: qo.say }), 0);
  for (const f of collect(dir).files) assert.equal(fs.readFileSync(path.join(to, f.name), 'utf8'), f.text, f.name);
  assert.ok(!fs.existsSync(path.join(to, 'keyrpc-infura.json')));
  fs.writeFileSync(path.join(to, 'apis.json'), '{"newer":1}');
  assert.equal(openInto({ folder: s.folder, to, lockDir: s.lockDir, env: ENV, say: () => {} }), 0);
  assert.equal(fs.readFileSync(path.join(to, 'apis.json'), 'utf8'), '{"newer":1}');
  assert.equal(openInto({ folder: s.folder, to, lockDir: s.lockDir, env: ENV, force: true, say: () => {} }), 0);
  assert.equal(fs.readFileSync(path.join(to, 'apis.json'), 'utf8'), fs.readFileSync(path.join(dir, 'apis.json'), 'utf8'));
  assert.ok(!/made-up-marker/.test(qo.lines.join('\n')));
});

test('the off-site copy carries the sealed caches and no plaintext: the backup folder offsite uploads holds cache/market.json, an envelope; the rehearsal checks it; a plaintext cache is caught', () => {
  const dir = cacheDir(), s = staged();
  sealInto({ cacheDir: dir, out: s.folder, lockDir: s.lockDir, env: ENV, now: NOW + 60e3, say: () => {} });
  const files = walkFiles(s.folder).map((f) => f.rel);
  assert.ok(files.includes('cache/market.json'), files.join(', '));
  assert.ok(isEnvelope(JSON.parse(fs.readFileSync(path.join(s.folder, 'cache', 'market.json'), 'utf8'))));
  assert.deepEqual(leaks(s.folder), []);
  const q = quiet();
  const r = rehearse({ backupsDir: s.stageDir, lockDir: s.lockDir, now: NOW + 2 * 60e3, say: q.say });
  assert.equal(r.ok, true, q.lines.join('\n'));
  assert.equal(r.cacheCopy, true);
  assert.ok(q.lines.some((l) => l === "rehearsal: the market caches' copy is a sealed envelope sealed within 30 min after the backup: pass"));
  // planted: a plaintext cache in the copy (the seal skipped): the leak check and the rehearsal both catch it
  const p = staged();
  fs.mkdirSync(path.join(p.folder, 'cache'));
  fs.writeFileSync(path.join(p.folder, 'cache', 'market.json'), JSON.stringify({ v: 1, kind: 'market-cache', t: NOW, files: collect(dir).files }));
  assert.deepEqual(leaks(p.folder), ['cache/market.json']);
  assert.equal(rehearse({ backupsDir: p.stageDir, lockDir: p.lockDir, now: NOW + 2 * 60e3, say: () => {} }).ok, false);
  assert.equal(checkFolder({ folder: p.folder, lockDir: p.lockDir, env: ENV, optional: true, say: () => {} }), 1, 'present but not sealed: never "optional"');
});

test('the backup branch: the caches\' copy weekly (the D1 copy\'s rule), every hourly copy always; daily leaves the folder out otherwise', () => {
  const repo = tmp(), git = gitIn(repo);
  git(['init', '-q', '-b', 'backup']);
  const add = (stamp, withCache) => {
    fs.mkdirSync(path.join(repo, stamp, 'lock'), { recursive: true });
    fs.writeFileSync(path.join(repo, stamp, 'lock', 'lock.json'), '{}');
    if (withCache) { fs.mkdirSync(path.join(repo, stamp, 'cache'), { recursive: true }); fs.writeFileSync(path.join(repo, stamp, 'cache', 'market.json'), '{}'); }
    git(['add', '-A']); git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', stamp]);
  };
  add('2026-12-14T0010Z', true);   // Monday: the week's copy
  add('2026-12-15T0012Z', false);
  assert.equal(cacheDueOnBranch({ repo, stamp: '2026-12-20T0011Z', by: 'loop' }).due, false, 'this ISO week has one');
  assert.equal(cacheDueOnBranch({ repo, stamp: '2026-12-21T0011Z', by: 'loop' }).due, true, 'a new week: the day\'s first copy takes it');
  assert.equal(cacheDueOnBranch({ repo, stamp: '2026-12-15T0300Z', by: 'loop' }).due, false, 'not the day\'s first copy');
  assert.equal(cacheDueOnBranch({ repo, stamp: '2026-12-20T1841Z', by: 'manual' }).due, true, 'by hand: always');
  // daily --without cache: the folder's tree lacks it; without the flag it is there
  const s = staged();
  sealInto({ cacheDir: cacheDir(), out: s.folder, lockDir: s.lockDir, env: ENV, now: NOW, say: () => {} });
  const names = (tree) => git(['ls-tree', tree]).split('\n').map((l) => l.split('\t')[1]);
  assert.ok(names(folderTree(git, s.folder)).includes('cache'));
  assert.ok(!names(folderTree(git, s.folder, ['cache'])).includes('cache'));
  assert.ok(names(folderTree(git, s.folder, ['cache'])).includes('live.json'));
  assert.ok(execFileSync('git', ['--version']).length > 0);
});
