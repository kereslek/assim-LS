// The market caches' sealed copy (docs/RESTORE.md "The market caches"; .github/workflows/backup.yml, restore-drill.yml). The loop's
// out/cache holds public market data that is slow to read again (each token's daily and hourly price history, the CoinGecko
// universe, the v3 pools' creation events, the verified-contract checks, the senders' fingerprints, the API day counts…), and
// lives only in GitHub's actions cache (evicted after 7 days unused) or a server's disk. This seals it with the lock into the
// dated backup folder as <stamp>/cache/market.json, so it travels with the copy: the hourly artifact and the off-site copy in R2
// (data/latest/ is the newest hourly copy, byte for byte), so the vault's nightly folders too; never the backup branch (about 23 MB
// sealed a copy, 20 Dec 2026: scripts/backup.mjs daily --without cache). Never plaintext off GitHub.
//
//   node scripts/cachecopy.mjs seal --cache <out/cache> --out <staged backup folder> [--lock lock]
//   node scripts/cachecopy.mjs check --backup <dated folder> [--lock lock] [--optional] [--max-age-h N]
//   node scripts/cachecopy.mjs open --backup <dated folder> --to <out/cache> [--lock lock] [--force]
//
// seal: the files named in MARKET_CACHE (the keyed RPC providers' day counters and the D1 raw memory are bookkeeping: left out),
//   each one's exact text with its size, SHA-256 and time, as { v: 1, kind: 'market-cache', t, files: [{ name, size, sha256, mtime,
//   text }] }, sealed (AES-256-GCM, gzip first; lib/lock.mjs) under the folder's keys.json owner slot, the D1 copy's key (a wrong
//   passphrase stops before anything is read); opened and checked again before it is written; refused over MAX_KB sealed.
// check: opens the copy and recomputes every file's size and SHA-256; --optional passes a folder without one (a copy from before).
// open: writes the files back into a cache folder (each checked first; an existing file is kept unless --force), for a new host.
// Public output: counts, sizes, ages and yes/no only: never a file's content, a token, a pool or an amount.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isEnvelope, open, seal } from '../lib/lock.mjs';
import { folderRing } from './d1.mjs';

export const CACHE_DIR = 'cache', CACHE_FILE = 'market.json', KIND = 'market-cache';
export const MAX_KB = 45_000; // a sealed copy over this is not written (GitHub warns at 50 MB a file and refuses 100 MB)
const NAMES = Object.freeze(['history.json', 'history-1h.json', 'universe.json', 'links.json', 'etherscan.json', 'senders.json', 'v4book.json',
  'balance-slots.json', 'txs.json', 'cex.json', 'apis.json']);
// The market caches kept: the fixed names above, and each chain's v3 creation events (lib/evcache.mjs).
export const isMarketCache = (name) => NAMES.includes(name) || /^v3-created-[a-z0-9-]{1,24}\.json$/.test(name);
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const kb = (n) => Math.round(n / 1024).toLocaleString('en-US');

// The cache folder's market files: { files: [{ name, size, sha256, mtime, text }], left: names left out (counted, never named) }.
export function collect(dir) {
  const files = [];
  let left = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isFile()) continue;
    if (!isMarketCache(e.name)) { left++; continue; }
    const file = path.join(dir, e.name), text = fs.readFileSync(file, 'utf8');
    files.push({ name: e.name, size: Buffer.byteLength(text), sha256: sha(text), mtime: Math.round(fs.statSync(file).mtimeMs), text });
  }
  return { files, left };
}
export const build = (files, t) => ({ v: 1, kind: KIND, t, files });
export const sealCopy = (copy, key) => seal(copy, key, { t: copy.t });
// The first key that opens it, parsed; or a refusal.
export function openCopy(env, keys) {
  if (!isEnvelope(env)) throw new Error('refusing: the market caches\' copy is not a sealed envelope');
  for (const k of keys) { let text = null; try { text = open(env, k); } catch { text = null; } if (text != null) return JSON.parse(text); }
  throw new Error('refusing: the market caches\' copy does not open with the lock');
}
// Its shape, and every file's size and SHA-256 recomputed. Problems are words and counts only.
export function checkCopy(x) {
  const problems = [];
  if (!x || typeof x !== 'object' || x.v !== 1 || x.kind !== KIND || !Number.isFinite(x.t) || !Array.isArray(x.files)) return { ok: false, problems: ['not a market caches copy'], files: 0, bytes: 0 };
  let bad = 0, unknown = 0, bytes = 0;
  const seen = new Set();
  for (const f of x.files) {
    if (!f || typeof f.name !== 'string' || !isMarketCache(f.name) || seen.has(f.name)) { unknown++; continue; }
    seen.add(f.name);
    if (typeof f.text !== 'string' || Buffer.byteLength(f.text) !== f.size || sha(f.text) !== f.sha256) bad++;
    else bytes += f.size;
  }
  if (bad) problems.push(`${bad} file(s): size or checksum`);
  if (unknown) problems.push(`${unknown} file(s) not a market cache, or twice`);
  return { ok: problems.length === 0, problems, files: x.files.length, bytes };
}

const copyPath = (folder) => path.join(folder, CACHE_DIR, CACHE_FILE);
export function sealInto({ cacheDir, out, lockDir = 'lock', env = process.env, now = Date.now(), say = console.log }) {
  if (!out || !fs.existsSync(path.join(out, 'lock', 'lock.json'))) { say('market caches: staged backup folder: missing'); return 1; }
  if (fs.existsSync(path.join(out, CACHE_DIR))) { say('market caches: refusing: the folder holds a copy already; nothing written'); return 1; }
  const ring = folderRing(out, { lockDir, env }); // a wrong passphrase stops here: nothing read, nothing written
  if (!cacheDir || !fs.existsSync(cacheDir)) { say('market caches: none to copy (no cache folder)'); return 0; }
  const { files, left } = collect(cacheDir);
  if (!files.length) { say(`market caches: none to copy (${left} other files)`); return 0; }
  const copy = build(files, now), text = JSON.stringify(sealCopy(copy, ring.keyFor(CACHE_FILE)));
  const raw = files.reduce((a, f) => a + f.size, 0), size = Buffer.byteLength(text);
  if (size / 1024 > MAX_KB) { say(`market caches: sealed ${kb(size)} KB: over the ${kb(MAX_KB * 1024)} KB cap; nothing written`); return 1; }
  // opened and checked again before it is written: the lock's keys open it, every file's size and checksum are the read's
  const back = checkCopy(openCopy(JSON.parse(text), ring.openers(CACHE_FILE)));
  if (!back.ok || back.files !== files.length || back.bytes !== raw) { say(`market caches: sealed copy read back: FAIL (${back.problems.length} problems); nothing written`); return 1; }
  const dest = copyPath(out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text, { flag: 'wx' });
  if (fs.readFileSync(dest, 'utf8') !== text) { fs.rmSync(path.join(out, CACHE_DIR), { recursive: true, force: true }); say('market caches: written copy reads back: FAIL; removed'); return 1; }
  const newest = Math.max(...files.map((f) => f.mtime));
  say(`market caches: ${files.length} files, ${kb(raw)} KB → sealed ${kb(size)} KB (${other(left)}); newest file ${Math.max(0, Math.round((now - newest) / 360e3) / 10)} h old; opens with the lock and reads back: pass`);
  return 0;
}
const other = (n) => `${n} bookkeeping file${n === 1 ? '' : 's'} left out`;

export function checkFolder({ folder, lockDir = 'lock', env = process.env, optional = false, maxAgeH = null, now = Date.now(), say = console.log }) {
  const file = copyPath(folder ?? '');
  if (!folder || !fs.existsSync(file)) { say(`market caches' copy in the folder: no${optional ? ' (a copy from before it: pass)' : ': FAIL'}`); return optional ? 0 : 1; }
  const ring = folderRing(folder, { lockDir, env });
  let envl = null;
  try { envl = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { envl = null; }
  if (!isEnvelope(envl)) { say('market caches\' copy: not a sealed envelope: FAIL'); return 1; }
  const x = openCopy(envl, ring.openers(CACHE_FILE)), c = checkCopy(x);
  const age = Math.round((now - x.t) / 360e3) / 10, young = maxAgeH == null || (x.t <= now + 10 * 60e3 && now - x.t <= maxAgeH * 3600e3);
  say(`market caches' copy: ${kb(fs.statSync(file).size)} KB sealed; opens with the lock: yes; ${c.files} files, ${kb(c.bytes)} KB; sealed ${age} h ago; every file's size and checksum: ${c.ok ? 'pass' : `FAIL (${c.problems.join('; ')})`}${maxAgeH == null ? '' : `; at most ${maxAgeH} h old: ${young ? 'pass' : 'FAIL'}`}`);
  return c.ok && young && envl.t === x.t ? 0 : 1;
}

export function openInto({ folder, to, lockDir = 'lock', env = process.env, force = false, say = console.log }) {
  const file = copyPath(folder ?? '');
  if (!folder || !fs.existsSync(file) || !to) { say('market caches\' copy or target folder: missing'); return 1; }
  const ring = folderRing(folder, { lockDir, env });
  const x = openCopy(JSON.parse(fs.readFileSync(file, 'utf8')), ring.openers(CACHE_FILE)), c = checkCopy(x);
  if (!c.ok) { say(`market caches' copy: FAIL (${c.problems.join('; ')}); nothing written`); return 1; }
  fs.mkdirSync(to, { recursive: true });
  let wrote = 0, kept = 0;
  for (const f of x.files) {
    const dest = path.join(to, f.name);
    if (fs.existsSync(dest) && !force) { kept++; continue; }
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, f.text);
    fs.renameSync(tmp, dest);
    if (Number.isFinite(f.mtime)) fs.utimesSync(dest, new Date(), new Date(f.mtime));
    wrote++;
  }
  say(`market caches: ${wrote} files written, ${kept} kept (already there${force ? '' : '; --force replaces them'}); sealed ${new Date(x.t).toISOString().slice(0, 16)}Z`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2), arg = (k) => { const i = argv.indexOf(k); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined; };
  const lockDir = arg('--lock') || 'lock';
  let code = 1;
  try {
    if (argv[0] === 'seal') code = sealInto({ cacheDir: arg('--cache'), out: arg('--out'), lockDir });
    else if (argv[0] === 'check') code = checkFolder({ folder: arg('--backup'), lockDir, optional: argv.includes('--optional'), maxAgeH: arg('--max-age-h') != null ? Number(arg('--max-age-h')) : null });
    else if (argv[0] === 'open') code = openInto({ folder: arg('--backup'), to: arg('--to'), lockDir, force: argv.includes('--force') });
    else console.log('cachecopy: the command is seal, check or open');
  } catch (e) {
    const m = String(e?.message || '');
    console.log(`market caches: ${/^refusing: [^\n]{0,200}$/.test(m) ? m : /^(missing|bad|wrong) /.test(m) ? `lock ${m.split(' ')[0]}` : 'error'}`);
    code = 1;
  }
  process.exit(code);
}
