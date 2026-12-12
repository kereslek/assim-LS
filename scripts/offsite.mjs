// The daily off-site copy in Cloudflare R2 (docs/RESTORE.md "Off-site copy (R2)"; .github/workflows/offsite.yml,
// restore-drill.yml; lib/r2.mjs). Assumes GitHub could lock the account without warning: the bucket assim-ls-backups holds
// everything needed to start again elsewhere.
//
//   node scripts/offsite.mjs due [--force] [--newest <the newest backup's stamp>]
//   node scripts/offsite.mjs run --repo <git URL or path> --data <newest dated backup folder> [--data-stamp <stamp>]
//        [--lock lock] [--work <dir>] [--force]
//   node scripts/offsite.mjs restore --to <dir>
//   node scripts/offsite.mjs probe [--repo <git URL>]      (Actions only: the credentials and the bucket, yes/no)
//   node scripts/offsite.mjs docs                           (Actions only: R2's free tier and limits, public lines)
//
// The bucket, exactly:
//   code/latest.bundle              git bundle create --all of a git clone --mirror: every branch and tag, all history
//   code/weekly-<YYYY-MM-DD>.bundle the same on Sundays (UTC); the newest 4 kept (only weekly-*.bundle keys are ever deleted)
//   data/latest/…                   the newest sealed data backup folder, byte for byte (it stays sealed); replaced each run
//   archive/latest/…                d1/archive.json: a fresh sealed copy of the D1 archive (scripts/d1.mjs backup, sealed with
//                                   the owner slot of keys.json), with that keys.json and lock/lock.json beside it, so it opens
//                                   on its own (d1.mjs restore-check --offline --backup archive/latest --lock archive/latest/lock);
//                                   kept, marked stale, when the export fails
//   HANDOVER.md                     the default branch's, when it has one
//   MANIFEST.json                   uploaded last: { version, project, created_utc, code, data, archive, files } where files
//                                   lists every other object with its size, SHA-256 and upload time
// run: the day's copy when today's (UTC) MANIFEST.json is not there yet (or --force); once it is, a data refresh: data/latest
//   replaced by a newer backup (byte for byte, the keys it lacks deleted), then MANIFEST.json rewritten (data.stamp and files;
//   created_utc, code and archive unchanged). No run starts in the quiet window 00:30-03:30 UTC (the vault's nightly pull),
//   unless forced. Refuses before uploading anything when the bucket
//   would hold more than 5 GB; after the uploads reads MANIFEST.json back byte for byte, lists the bucket (every key and size
//   against the manifest) and downloads every object written in this run (SHA-256). Ends red on any mismatch, over 5 GB, or
//   a failed archive export (the rest is uploaded all the same).
// restore: downloads every object the manifest lists, checks sizes and SHA-256 and that the bucket holds nothing else, clones
//   the bundle (git log -1, its head and refs against the manifest) and verifies it; the drill then opens data/latest and
//   archive/latest with the lock (scripts/restore.mjs drill, scripts/d1.mjs restore-check --offline) from the clone.
// Environment (a rented server needs the same): CF_ACCOUNT_ID (the endpoint; or ASSIM_R2_ENDPOINT), ASSIM_R2_RW_ACCESS_KEY_ID +
// ASSIM_R2_RW_SECRET_ACCESS_KEY (preferred) or CF_API_TOKEN (S3 keys derived from it; restores also take the vault's read-only
// ASSIM_R2_ACCESS_KEY_ID + ASSIM_R2_SECRET_ACCESS_KEY), CF_API_TOKEN + LOCK_PASSPHRASE for the archive's export, OFFSITE_GIT_TOKEN
// for a private repo's mirror. Tools: node 22, git, rclone.
// Public output: sizes, counts, dates, stamps, a public commit sha, yes/no and category words; never the account, a key, the
// endpoint or another bucket's name (every line goes through the redactor; rclone's own messages are never printed).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUCKET, KEEP_WEEKLY, MANIFEST, SIZE_CAP, WEEKLY_RE, R2Error, assertBucket, cfClient, masker, rcloneEnv, rcloneStore, redactor,
  resolveCreds, safeKey, weeklyToDrop } from '../lib/r2.mjs';

export const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{4}Z$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const isoSec = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
export const stampOf = (t) => new Date(t).toISOString().slice(0, 16).replace(':', '') + 'Z';
const mb = (n) => Math.round(n / 1e6).toLocaleString('en-US');
const gb = (n) => (n / 1e9).toFixed(2);
const D1_SCRIPT = fileURLToPath(new URL('./d1.mjs', import.meta.url));

export function sha256File(file) {
  const h = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
// Every file under dir (no links), as [{ rel, abs, size }] with '/' in rel, sorted.
export function walkFiles(dir) {
  const out = [];
  const go = (d, pre) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(d, e.name), rel = pre ? `${pre}/${e.name}` : e.name;
      if (e.isDirectory()) go(abs, rel);
      else if (e.isFile()) out.push({ rel, abs, size: fs.statSync(abs).size });
    }
  };
  go(dir, '');
  return out;
}

// ---- the manifest ---------------------------------------------------------------------------------------------------
const exactKeys = (x, keys) => !!x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === keys.length && keys.every((k, i) => Object.keys(x)[i] === k);
// Problems with a manifest's shape (words only); [] when it is exactly the documented shape.
export function manifestProblems(m) {
  const p = [];
  if (!exactKeys(m, ['version', 'project', 'created_utc', 'code', 'data', 'archive', 'files'])) return ['not the manifest shape'];
  if (m.version !== 1) p.push('version');
  if (m.project !== 'assim-ls') p.push('project');
  if (!ISO_RE.test(m.created_utc)) p.push('created_utc');
  const c = m.code;
  if (!exactKeys(c, ['file', 'branch', 'head', 'refs']) || c.file !== 'code/latest.bundle' || typeof c.branch !== 'string' || !c.branch
    || !/^[0-9a-f]{40}$/.test(c.head) || !Number.isInteger(c.refs) || c.refs < 1) p.push('code');
  if (!exactKeys(m.data, ['dir', 'stamp']) || m.data.dir !== 'data/latest/' || !STAMP_RE.test(m.data.stamp)) p.push('data');
  const a = m.archive;
  if (!exactKeys(a, ['dir', 'stamp', 'stale']) || a.dir !== 'archive/latest/' || !(a.stamp === null || STAMP_RE.test(a.stamp)) || typeof a.stale !== 'boolean') p.push('archive');
  if (!Array.isArray(m.files)) p.push('files');
  else {
    const seen = new Set();
    for (const f of m.files) {
      let ok = exactKeys(f, ['path', 'size', 'sha256', 'time_utc']) && Number.isInteger(f.size) && f.size >= 0 && /^[0-9a-f]{64}$/.test(f.sha256) && ISO_RE.test(f.time_utc) && f.path !== MANIFEST && !seen.has(f.path);
      try { safeKey(f?.path); } catch { ok = false; }
      if (!ok) { p.push('a file entry'); break; }
      seen.add(f.path);
    }
    if (!p.length && !m.files.some((f) => f.path === m.code.file)) p.push('the bundle is not among the files');
  }
  return p;
}
export function parseManifest(buf) {
  if (!buf) return null;
  try { const m = JSON.parse(String(buf)); return manifestProblems(m).length ? null : m; } catch { return null; }
}
// Is a run due? Not when the bucket's manifest was created today (UTC), unless forced.
export function dueCheck(prev, now, force = false) {
  if (force) return { due: true, why: 'forced' };
  if (!prev) return { due: true, why: 'no manifest in the bucket yet' };
  if (prev.created_utc.slice(0, 10) === isoDay(now)) return { due: false, why: `today's copy is there (created ${prev.created_utc})` };
  return { due: true, why: `the newest copy is from ${prev.created_utc.slice(0, 10)}` };
}

// ---- the code: a bundle of the whole repository ------------------------------------------------------------------------
// The token rides in git's environment (as actions/checkout sets it), never on a command line or in a URL.
export function gitAuthEnv(token) {
  if (!token) return {};
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` };
}
const gitRun = (cwd, env) => (args, { buffer = false } = {}) => {
  try {
    const out = execFileSync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
    return buffer ? out : out.toString('utf8').trim();
  } catch { throw new R2Error(`git-${args[0]}`); }
};
// git clone --mirror, only branches and tags kept (GitHub's read-only pull refs are not the project's), then
// git bundle create --all and git bundle verify. Returns { file, size, sha256, branch, head, refs, branches, tags, handover }.
export function makeBundle({ repo, work, gitEnv = {} }) {
  if (!repo) throw new R2Error('norepo');
  const mirror = path.join(work, 'mirror.git'), file = path.join(work, 'latest.bundle');
  fs.rmSync(mirror, { recursive: true, force: true });
  fs.rmSync(file, { force: true });
  gitRun(work, gitEnv)(['clone', '--mirror', '--quiet', repo, mirror]);
  const g = gitRun(mirror, gitEnv);
  const all = g(['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean);
  for (const r of all.filter((x) => !x.startsWith('refs/heads/') && !x.startsWith('refs/tags/'))) g(['update-ref', '-d', r]);
  const refs = g(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags']).split('\n').filter(Boolean).sort();
  const headRef = g(['symbolic-ref', 'HEAD']);
  if (!headRef.startsWith('refs/heads/') || !refs.some((r) => r.endsWith(` ${headRef}`))) throw new R2Error('nohead');
  const head = g(['rev-parse', 'HEAD']);
  g(['bundle', 'create', '--quiet', file, '--all']);
  g(['bundle', 'verify', '--quiet', file]);
  const listed = g(['bundle', 'list-heads', file]).split('\n').filter((l) => / refs\/(heads|tags)\//.test(l)).sort();
  if (listed.join('\n') !== refs.join('\n')) throw new R2Error('bundle-refs');
  let handover = null;
  try { g(['cat-file', '-e', 'HEAD:HANDOVER.md']); handover = g(['show', 'HEAD:HANDOVER.md'], { buffer: true }); } catch { handover = null; }
  const size = fs.statSync(file).size;
  return { file, size, sha256: sha256File(file), branch: headRef.slice('refs/heads/'.length), head, refs: refs.length,
    branches: refs.filter((r) => r.includes(' refs/heads/')).length, tags: refs.filter((r) => r.includes(' refs/tags/')).length, handover, mirror };
}

// ---- the archive: a fresh sealed copy of D1 (scripts/d1.mjs backup) ----------------------------------------------------------
// A staging folder like a dated backup folder (lock/lock.json and keys.json from the data copy, so the copy is sealed under the
// same owner slot), then d1.mjs backup into it. Its lines (counts, sizes, category words: vetted for the public log) go to say.
export function exportArchive({ dataDir, lockDir, dir, env = process.env, say = console.log }) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'lock'), { recursive: true });
  const lockFile = path.join(dataDir, 'lock', 'lock.json');
  if (!fs.existsSync(lockFile)) { say('offsite: archive: the data copy has no lock/lock.json'); return { ok: false, files: [] }; }
  fs.copyFileSync(lockFile, path.join(dir, 'lock', 'lock.json'));
  const keys = path.join(dataDir, 'keys.json');
  if (fs.existsSync(keys)) fs.copyFileSync(keys, path.join(dir, 'keys.json'));
  const r = spawnSync(process.execPath, [D1_SCRIPT, 'backup', '--out', dir, '--lock', lockDir], { env, encoding: 'utf8', maxBuffer: 1 << 24 });
  for (const l of String(r.stdout || '').split('\n').filter(Boolean)) say(`offsite: archive: ${l}`);
  const ok = r.status === 0 && fs.existsSync(path.join(dir, 'd1', 'archive.json'));
  // archive/latest/ opens on its own: the sealed copy with the keys.json it is sealed under and the lock (unchanged bytes)
  return { ok, files: ok ? walkFiles(dir).filter((f) => ['d1/archive.json', 'keys.json', 'lock/lock.json'].includes(f.rel)) : [] };
}

// ---- the run ----------------------------------------------------------------------------------------------------------------
// The quiet window: no upload starts between 00:30 and 03:30 UTC, when the owner's vault pulls (03:00 Budapest: 02:00 UTC in
// winter, 01:00 in summer), so a nightly pull never sees a half-replaced data/latest. A forced run (dispatch, force) ignores it.
export const QUIET = Object.freeze({ from: 30, to: 210 });   // minutes after 00:00 UTC
export const inQuiet = (t) => { const d = new Date(t), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= QUIET.from && m < QUIET.to; };
// What this run does: 'full' (the day's copy: code, weekly, archive, data, handover, manifest), 'refresh' (today's copy is
// there: data/latest replaced by a newer backup, then the manifest), or nothing, with the line to print.
export function decide(prev, now, { force = false, newest = null } = {}) {
  const d = dueCheck(prev, now, force);
  if (d.due) {
    if (!force && inQuiet(now)) return { mode: 'none', line: 'offsite: no (quiet window 00:30-03:30 UTC, the vault\'s pull; the day\'s copy waits for the next run after it)' };
    return { mode: 'full', line: `offsite due: yes (the day's copy: ${d.why})` };
  }
  if (inQuiet(now)) return { mode: 'none', line: 'offsite data refresh: no (quiet window 00:30-03:30 UTC)' };
  if (newest != null && !(String(newest) > prev.data.stamp)) return { mode: 'none', line: `offsite data refresh: no (not newer: data ${newest}, the manifest's ${prev.data.stamp})` };
  return { mode: 'refresh', line: `offsite due: yes (data refresh: ${newest != null ? `data ${newest} is newer than the manifest's ${prev.data.stamp}` : `the manifest's data is ${prev.data.stamp}`})` };
}

// The data copy's files, or a refusal line.
function dataSet(dataDir, dataStamp) {
  const stamp = dataStamp || path.basename(path.resolve(dataDir || '.'));
  if (!dataDir || !fs.existsSync(dataDir) || !STAMP_RE.test(stamp)) return { error: 'the data copy: missing or not a dated folder: FAIL' };
  const files = walkFiles(dataDir);
  if (!files.length || !files.some((f) => f.rel === 'lock/lock.json')) return { error: 'the data copy holds no lock/lock.json: FAIL' };
  return { stamp, files };
}

// The uploads and what they replace, then the manifest (written last) and the checks. plan: [{ key, abs, size?, sha256? }];
// drop: keys to delete (after the uploads, before the manifest); make(files) builds the manifest from the bucket's listing.
// Returns { error } before anything is uploaded (the size guard), else { manifest, text, listing, problems, total, rehashed }.
function upload({ store, work, listing, prev, prevBuf, plan, drop, make, clock }) {
  for (const p of plan) { safeKey(p.key); p.size ??= fs.statSync(p.abs).size; p.sha256 ??= sha256File(p.abs); }
  // the size guard, before anything is uploaded
  const after = new Map(listing.map((o) => [o.key, o.size]));
  for (const k of drop) after.delete(k);
  for (const p of plan) after.set(p.key, p.size);
  after.set(MANIFEST, Math.max(prevBuf?.length || 0, 2000 + 200 * after.size));
  const projected = [...after.values()].reduce((s, n) => s + n, 0);
  if (projected > SIZE_CAP) return { error: `the bucket would hold ${gb(projected)} GB after this run: over the ${gb(SIZE_CAP)} GB guard; nothing uploaded: FAIL` };

  // up, then what the run replaces goes (before the manifest is written, so it never lists a key that is gone)
  for (const p of plan) store.put(p.abs, p.key);
  for (const k of drop) store.del(k);

  // the manifest: every object but itself
  listing = store.list();
  const problems = [];
  const prevFiles = new Map((prev?.files || []).map((f) => [f.path, f]));
  const wrote = new Map(plan.map((p) => [p.key, p]));
  const files = [];
  let rehashed = 0;
  for (const o of listing) {
    if (o.key === MANIFEST) continue;
    const w = wrote.get(o.key), pf = prevFiles.get(o.key);
    if (w) {
      if (o.size !== w.size) problems.push('an uploaded object has another size in the bucket');
      files.push({ path: o.key, size: w.size, sha256: w.sha256, time_utc: isoSec(o.time ?? clock()) });
    } else if (pf && pf.size === o.size) {
      files.push({ path: pf.path, size: pf.size, sha256: pf.sha256, time_utc: pf.time_utc });
    } else {
      if (pf) problems.push('a carried object changed size');
      const tmp = path.join(work, 'verify', 'carried');
      store.get(o.key, tmp);
      files.push({ path: o.key, size: fs.statSync(tmp).size, sha256: sha256File(tmp), time_utc: isoSec(o.time ?? clock()) });
      fs.rmSync(tmp, { force: true });
      rehashed++;
    }
  }
  for (const p of plan) if (!listing.some((o) => o.key === p.key)) problems.push('an uploaded object is not in the bucket');
  for (const k of drop) if (listing.some((o) => o.key === k)) problems.push('a replaced object is still in the bucket');
  const manifest = make(files);
  const shape = manifestProblems(manifest);
  if (shape.length) return { error: `the manifest fails its own shape (${shape.join(', ')}); not uploaded: FAIL`, uploaded: true };
  const text = JSON.stringify(manifest, null, 1) + '\n';
  const mfile = path.join(work, MANIFEST);
  fs.writeFileSync(mfile, text);
  store.put(mfile, MANIFEST);

  // the checks: the manifest byte for byte, every key and size, every object written now by SHA-256
  if (!store.cat(MANIFEST).equals(Buffer.from(text))) problems.push('MANIFEST.json reads back different');
  listing = store.list();
  const want = new Map(files.map((f) => [f.path, f.size]));
  want.set(MANIFEST, Buffer.byteLength(text));
  for (const o of listing) {
    if (!want.has(o.key)) problems.push('an object the manifest does not list');
    else if (want.get(o.key) !== o.size) problems.push('a size differs from the manifest');
  }
  for (const k of want.keys()) if (!listing.some((o) => o.key === k)) problems.push('a manifest entry is not in the bucket');
  for (const p of plan) {
    const tmp = path.join(work, 'verify', 'object');
    store.get(p.key, tmp);
    if (sha256File(tmp) !== p.sha256) problems.push('a downloaded object\'s SHA-256 differs');
    fs.rmSync(tmp, { force: true });
  }
  const total = listing.reduce((s, o) => s + o.size, 0);
  if (total > SIZE_CAP) problems.push(`the bucket holds ${gb(total)} GB: over the ${gb(SIZE_CAP)} GB guard`);
  return { manifest, text, listing, problems: [...new Set(problems)], total, rehashed };
}

// deps: store (lib/r2.mjs rcloneStore), bundle () => makeBundle(...), archive ({ dataDir, dir }) => exportArchive(...), clock, say.
export async function runOffsite({ store, bundle, archive, dataDir, dataStamp = null, work, force = false, clock = Date.now, say = console.log }) {
  assertBucket(store.bucket);
  const t0 = clock(), today = isoDay(t0), sunday = new Date(t0).getUTCDay() === 0;
  const listing = store.list();
  const prevBuf = listing.some((o) => o.key === MANIFEST) ? store.cat(MANIFEST) : null;
  const prev = parseManifest(prevBuf);
  if (prevBuf && !prev) say('offsite: the previous MANIFEST.json does not parse as a manifest (every object is hashed again)');
  const quick = decide(prev, t0, { force });
  if (quick.mode === 'none') { say(quick.line); return { code: 0, skipped: true }; }
  fs.mkdirSync(work, { recursive: true });
  const ds = dataSet(dataDir, dataStamp);
  if (ds.error) { say(`offsite${quick.mode === 'refresh' ? ' data refresh' : ''}: ${ds.error}`); return { code: 1 }; }
  if (quick.mode === 'refresh') return refreshRun({ store, work, listing, prev, prevBuf, ds, clock, say });

  // the day's copy
  const { stamp, files: data } = ds;
  const b = bundle();
  const exportStamp = stampOf(clock());
  let arch;
  try { arch = await archive({ dataDir, dir: path.join(work, 'arch', exportStamp) }); } catch (e) {
    say(`offsite: archive: error ${e instanceof R2Error ? e.category : 'internal'}`);
    arch = { ok: false, files: [] };
  }
  const handoverFile = path.join(work, 'HANDOVER.md');
  if (b.handover) fs.writeFileSync(handoverFile, b.handover);
  const plan = [
    ...data.map((f) => ({ key: `data/latest/${f.rel}`, abs: f.abs })),
    ...(arch.ok ? arch.files.map((f) => ({ key: `archive/latest/${f.rel}`, abs: f.abs })) : []),
    ...(b.handover ? [{ key: 'HANDOVER.md', abs: handoverFile }] : []),
    { key: 'code/latest.bundle', abs: b.file, size: b.size, sha256: b.sha256 },
    ...(sunday ? [{ key: `code/weekly-${today}.bundle`, abs: b.file, size: b.size, sha256: b.sha256 }] : []),
  ];
  const newKeys = new Set(plan.map((p) => p.key));
  const keysNow = listing.map((o) => o.key);
  const drop = [
    ...keysNow.filter((k) => k.startsWith('data/latest/') && !newKeys.has(k)),
    ...(arch.ok ? keysNow.filter((k) => k.startsWith('archive/latest/') && !newKeys.has(k)) : []),
    ...weeklyToDrop([...keysNow, ...newKeys], KEEP_WEEKLY).filter((k) => keysNow.includes(k)),
  ];
  let archStamp = null;
  const u = upload({ store, work, listing, prev, prevBuf, plan, drop, clock, make: (files) => {
    const archHeld = files.some((f) => f.path.startsWith('archive/latest/'));
    archStamp = arch.ok ? exportStamp : archHeld ? prev?.archive?.stamp ?? null : null;
    return {
      version: 1, project: 'assim-ls', created_utc: isoSec(clock()),
      code: { file: 'code/latest.bundle', branch: b.branch, head: b.head, refs: b.refs },
      data: { dir: 'data/latest/', stamp },
      archive: { dir: 'archive/latest/', stamp: archStamp, stale: !arch.ok },
      files,
    };
  } });
  if (u.error) { say(`offsite: ${u.error}`); return { code: 1 }; }
  const weekly = u.listing.filter((o) => WEEKLY_RE.test(o.key)).length;
  say(`offsite: code ${mb(b.size)} MB (refs ${b.refs}), data ${stamp}, archive ${archStamp ?? 'none'}${arch.ok ? '' : ' (stale: the export failed)'}, `
    + `${u.listing.length} files, ${gb(u.total)} GB in bucket, ${u.problems.length ? `verify FAIL (${u.problems.join('; ')})` : 'verified'}`
    + `; weekly bundles ${weekly}${sunday ? ` (this Sunday's added)` : ''}; handover: ${b.handover ? 'yes' : 'missing'}${u.rehashed ? `; objects hashed from the bucket ${u.rehashed}` : ''}`);
  say('offsite: MANIFEST.json:');
  for (const l of u.text.trimEnd().split('\n')) say(l);
  return { code: u.problems.length || !arch.ok ? 1 : 0, manifest: u.manifest, problems: u.problems, total: u.total };
}

// A data refresh (later backups the same day): data/latest replaced by the newer backup, byte for byte (the keys it lacks
// deleted), then the manifest rewritten with the new data stamp and files: created_utc (the day's copy), code and archive
// stay as they are. Never touches code/, archive/, the weekly bundles or HANDOVER.md.
function refreshRun({ store, work, listing, prev, prevBuf, ds, clock, say }) {
  const d = decide(prev, clock(), { newest: ds.stamp });
  if (d.mode !== 'refresh') { say(d.line); return { code: 0, skipped: true }; }
  const plan = ds.files.map((f) => ({ key: `data/latest/${f.rel}`, abs: f.abs }));
  const newKeys = new Set(plan.map((p) => p.key));
  const drop = listing.map((o) => o.key).filter((k) => k.startsWith('data/latest/') && !newKeys.has(k));
  const u = upload({ store, work, listing, prev, prevBuf, plan, drop, clock,
    make: (files) => ({ ...prev, data: { dir: 'data/latest/', stamp: ds.stamp }, files }) });
  if (u.error) { say(`offsite data refresh: ${u.error}`); return { code: 1 }; }
  say(`offsite data refresh: data ${ds.stamp} (was ${prev.data.stamp}), ${plan.length} files, ${gb(u.total)} GB in bucket, `
    + `${u.problems.length ? `verify FAIL (${u.problems.join('; ')})` : 'verified'}${u.rehashed ? `; objects hashed from the bucket ${u.rehashed}` : ''}`);
  return { code: u.problems.length ? 1 : 0, manifest: u.manifest, problems: u.problems, total: u.total, refreshed: true };
}

// ---- the restore (the drill's R2 part) -----------------------------------------------------------------------------------------
export async function restoreOffsite({ store, to, say = console.log }) {
  assertBucket(store.bucket);
  const checks = [];
  const check = (name, ok, more = '') => { checks.push(!!ok); say(`r2 restore: ${name}${more ? ` (${more})` : ''}: ${ok ? 'pass' : 'FAIL'}`); return !!ok; };
  fs.mkdirSync(to, { recursive: true });
  const listing = store.list();
  if (!check('MANIFEST.json in the bucket', listing.some((o) => o.key === MANIFEST))) return { ok: false };
  const buf = store.cat(MANIFEST);
  fs.writeFileSync(path.join(to, MANIFEST), buf);
  let m = null;
  try { m = JSON.parse(String(buf)); } catch { m = null; }
  const shape = m ? manifestProblems(m) : ['unparsable'];
  if (!check(`the manifest's shape (created ${m?.created_utc ?? '—'}, ${Array.isArray(m?.files) ? m.files.length : 0} files)`, !shape.length, shape.join(', '))) return { ok: false };
  let good = 0, bytes = 0;
  for (const f of m.files) {
    const local = path.join(to, safeKey(f.path));
    try { store.get(f.path, local); } catch { continue; }
    const ok = fs.statSync(local).size === f.size && sha256File(local) === f.sha256;
    if (ok) { good++; bytes += f.size; }
    if (WEEKLY_RE.test(f.path)) fs.rmSync(local, { force: true });   // checked; the clone below uses latest.bundle
  }
  check(`every file downloaded, its size and SHA-256 as the manifest says`, good === m.files.length, `${good} of ${m.files.length}, ${gb(bytes)} GB`);
  const listed = new Set(listing.map((o) => o.key)), named = new Set(m.files.map((f) => f.path));
  const extra = [...listed].filter((k) => k !== MANIFEST && !named.has(k)).length, missing = [...named].filter((k) => !listed.has(k)).length;
  check('the bucket holds exactly the manifest\'s objects', !extra && !missing, `extra ${extra}, missing ${missing}`);
  const bundle = path.join(to, 'code', 'latest.bundle'), clone = path.join(to, 'clone');
  let head = null, log = '—', branches = 0, tags = 0, cloned = false;
  try {
    fs.rmSync(clone, { recursive: true, force: true });
    gitRun(to, {})(['clone', '--quiet', bundle, clone]);
    const g = gitRun(clone, {});
    log = g(['log', '-1', '--format=%h %cI']);
    head = g(['rev-parse', 'HEAD']);
    const heads = g(['ls-remote', bundle]).split('\n').filter(Boolean);
    branches = heads.filter((l) => l.includes('\trefs/heads/')).length;
    tags = heads.filter((l) => l.includes('\trefs/tags/')).length;
    cloned = true;
  } catch { cloned = false; }
  check(`git clone of the bundle: ${log}`, cloned);
  check('its HEAD is the manifest\'s head of its default branch', cloned && head === m.code.head);
  check(`its refs: ${branches} branches, ${tags} tags; the manifest's ${m.code.refs}`, cloned && branches + tags === m.code.refs && branches >= 1);
  let verified = false;
  try { gitRun(clone, {})(['bundle', 'verify', '--quiet', bundle]); verified = true; } catch { verified = false; }
  check('git bundle verify', cloned && verified);
  const ok = checks.every(Boolean);
  say(`r2 restore (files and code): ${checks.filter(Boolean).length} of ${checks.length} checks pass; data ${m.data.stamp}, archive ${m.archive.stamp ?? 'none'}${m.archive.stale ? ' (stale)' : ''}`);
  return { ok, manifest: m, clone };
}

// ---- the probe (Actions only; yes/no and counts) ------------------------------------------------------------------------------
export async function probe({ env = process.env, say = console.log, exec, fetchImpl, repo = null, work = null } = {}) {
  const has = (k) => (env[k] ? 'yes' : 'no');
  say(`offsite probe: secrets present: CF_ACCOUNT_ID ${has('CF_ACCOUNT_ID')}, CF_API_TOKEN ${has('CF_API_TOKEN')}, ASSIM_R2_RW_ACCESS_KEY_ID ${has('ASSIM_R2_RW_ACCESS_KEY_ID')}, `
    + `ASSIM_R2_RW_SECRET_ACCESS_KEY ${has('ASSIM_R2_RW_SECRET_ACCESS_KEY')}, LOCK_PASSPHRASE ${has('LOCK_PASSPHRASE')}`);
  const out = { token: false, list: null, exists: false, created: false, s3: {} };
  let cf = null;
  try { cf = cfClient({ token: env.CF_API_TOKEN, accountId: env.CF_ACCOUNT_ID, ...(fetchImpl ? { fetchImpl } : {}) }); } catch (e) { say(`offsite probe: Cloudflare API: ${e.category || 'error'}`); }
  let tokenId = null;
  if (cf) {
    try { const v = await cf.verify(); tokenId = v?.id ?? null; out.token = !!v; masker(env)(tokenId); say(`offsite probe: token works: ${v ? `yes (${v.kind} token)` : 'no'}`); } catch (e) { say(`offsite probe: token verify: ${e.category || 'error'}`); }
    try {
      const s = await cf.bucketStatus();
      out.list = true; out.exists = s.exists;
      say(`offsite probe: the token lists R2 buckets: yes; buckets in the account: ${s.count}; ${BUCKET} exists: ${s.exists ? 'yes' : 'no'}`);
    } catch (e) { out.list = false; say(`offsite probe: the token lists R2 buckets: no (${e.category || 'error'}${e.category === 'auth' ? ': it lacks the permission Account → Workers R2 Storage (Read or Edit)' : ''})`); }
    if (out.list && !out.exists) {
      try { out.created = await cf.createBucket(BUCKET); out.exists = out.created; say(`offsite probe: create ${BUCKET}: ${out.created ? 'yes (created)' : 'no (answer)'}`); }
      catch (e) { say(`offsite probe: create ${BUCKET}: no (${e.category || 'error'}${e.category === 'auth' ? ': it lacks the permission Account → Workers R2 Storage: Edit' : ''})`); }
    } else if (out.exists) say(`offsite probe: create ${BUCKET}: not needed (it exists)`);
    if (out.exists) {
      try {
        let pa = await cf.publicAccess(BUCKET);
        if (pa.r2dev) { const off = await cf.disableR2dev(BUCKET); say(`offsite probe: the r2.dev public URL was on; turned off: ${off ? 'yes' : 'no'}`); pa = await cf.publicAccess(BUCKET); }
        out.private = !pa.r2dev && pa.custom === 0;
        say(`offsite probe: public access: r2.dev URL ${pa.r2dev ? 'ON' : 'off'}; custom domains ${pa.custom}; private: ${out.private ? 'yes' : 'NO'}`);
      } catch (e) { say(`offsite probe: public access: unread (${e.category || 'error'})`); }
    }
  }
  // S3: each credential source that is there, a list and a write / read back / delete of one small object
  const sources = [];
  if (env.ASSIM_R2_RW_ACCESS_KEY_ID && env.ASSIM_R2_RW_SECRET_ACCESS_KEY) {
    // R2's S3 keys: an Access Key ID of 32 hex characters, a Secret Access Key of 64 (shape only, never a character of them)
    const id = String(env.ASSIM_R2_RW_ACCESS_KEY_ID), sec = String(env.ASSIM_R2_RW_SECRET_ACCESS_KEY);
    const shape = (v, n) => (/^[0-9a-f]+$/i.test(v.trim()) && v.trim().length === n ? 'yes' : `no (${v.trim().length} characters${v !== v.trim() ? ', spaces or line breaks around it' : ''}${/^[0-9a-f]+$/i.test(v.trim()) ? '' : ', not only hex'})`);
    say(`offsite probe: bucket keys look right: Access Key ID ${shape(id, 32)}; Secret Access Key ${shape(sec, 64)}`);
    sources.push(['bucket keys', { ...env }]);
  }
  if (env.CF_API_TOKEN && tokenId) sources.push(['the API token\'s derived keys', { ...env, ASSIM_R2_RW_ACCESS_KEY_ID: '', ASSIM_R2_RW_SECRET_ACCESS_KEY: '' }]);
  let step = '';
  for (const [name, e2] of sources) {
    try {
      step = 'credentials';
      const creds = await resolveCreds(e2, { verifyToken: async () => tokenId });
      const store = rcloneStore({ env: rcloneEnv(creds), ...(exec ? { exec } : {}) });
      step = 'list';
      const n = store.list().length;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2probe-')), f = path.join(dir, 'probe.txt'), body = crypto.randomBytes(24).toString('hex');
      fs.writeFileSync(f, body);
      step = 'write'; store.put(f, 'data/latest/probe.txt');
      step = 'read back'; const back = String(store.cat('data/latest/probe.txt'));
      step = 'delete'; store.del('data/latest/probe.txt');
      out.s3[name] = back === body;
      say(`offsite probe: S3 with ${name}: lists the bucket: yes (${n} objects); writes, reads back and deletes an object: ${back === body ? 'yes' : 'no'}`);
    } catch (e) { out.s3[name] = false; say(`offsite probe: S3 with ${name}: no at ${step} (${e.category || 'error'}${e.detail ? `: ${e.detail}` : ''})`); }
  }
  if (!sources.length) say('offsite probe: S3: no credential source to try');
  if (repo && work) {
    try {
      const b = makeBundle({ repo, work, gitEnv: gitAuthEnv(env.OFFSITE_GIT_TOKEN) });
      say(`offsite probe: bundle of the whole repository: ${mb(b.size)} MB; refs ${b.refs} (branches ${b.branches}, tags ${b.tags}); git bundle verify: pass; HANDOVER.md: ${b.handover ? 'yes' : 'missing'}`);
      say(`offsite probe: expected bucket at most: ${gb(b.size * (1 + KEEP_WEEKLY) + 30e6)} GB (latest + ${KEEP_WEEKLY} weekly bundles + about 30 MB of data and archive)`);
    } catch (e) { say(`offsite probe: bundle: ${e.category || 'error'}`); }
  }
  return out;
}

// ---- R2's free tier and limits, from Cloudflare's public docs (Actions only) ---------------------------------------------------
export const DOC_RE = /free|object size|maximum (upload|object|part)|upload size|multipart|part size|5 GiB|5 TiB|4\.995|buckets per account|class [ab] operations|storage/i;
export function docLines(text, re = DOC_RE) {
  let t = String(text).replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  t = t.replace(/<\/(p|li|tr|h[1-6]|div|dt|dd|pre|table)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<t[dh][^>]*>/gi, ' | ').replace(/<[^>]+>/g, ' ');
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"');
  const lines = t.split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s.length > 3 && s.length < 600);
  return [...new Set(lines.filter((l) => re.test(l)).map((l) => l.slice(0, 260)))].slice(0, 45);
}
export async function docs({ say = console.log, fetchImpl = globalThis.fetch } = {}) {
  for (const page of ['r2/pricing', 'r2/platform/limits']) {
    let text = null, how = null;
    for (const [u, kind] of [[`https://developers.cloudflare.com/${page}/index.md`, 'markdown'], [`https://developers.cloudflare.com/${page}/`, 'html']]) {
      try { const r = await fetchImpl(u, { signal: AbortSignal.timeout(20_000) }); if (r.ok) { text = await r.text(); how = kind; break; } } catch { /* next */ }
    }
    if (!text) { say(`docs ${page}: unread`); continue; }
    say(`docs ${page} (${how}):`);
    for (const l of docLines(text)) say(`  ${l}`);
  }
}

// ---- command line ---------------------------------------------------------------------------------------------------------------
const SETUP = ['auth', 'nobucket', 'token', 'nocreds', 'noaccount'];
function ghOut(env, pairs) {
  if (!env.GITHUB_OUTPUT) return;
  fs.appendFileSync(env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${String(v).replace(/[\r\n]/g, ' ')}\n`).join(''));
}
export async function main(argv, { env = process.env, print = (s) => console.log(s), exec = undefined, verifyToken = undefined, clock = Date.now } = {}) {
  const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt; };
  const flag = (name) => argv.includes(name);
  let say = (s) => print(redactor([env.CF_ACCOUNT_ID, env.CF_API_TOKEN, env.ASSIM_R2_RW_ACCESS_KEY_ID, env.ASSIM_R2_RW_SECRET_ACCESS_KEY, env.ASSIM_R2_ACCESS_KEY_ID,
    env.ASSIM_R2_SECRET_ACCESS_KEY, env.ASSIM_R2_ENDPOINT, env.LOCK_PASSPHRASE, env.OFFSITE_GIT_TOKEN])(s));
  const cmd = argv[0];
  try {
    if (cmd === 'docs') { await docs({ say }); return 0; }
    if (cmd === 'probe') {
      const work = arg('--repo') ? fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-probe-')) : null;
      const r = await probe({ env, say, repo: arg('--repo'), work });
      return Object.values(r.s3).some(Boolean) ? 0 : 1;
    }
    let creds;
    try { creds = await resolveCreds(env, verifyToken ? { verifyToken } : {}); } catch (e) {
      if (cmd !== 'due' || !(e instanceof R2Error) || !SETUP.includes(e.category)) throw e;
      say(`offsite due: no (R2 credentials: ${e.category}; the owner's step is in docs/RESTORE.md "Off-site copy (R2)")`);
      ghOut(env, { due: 'no' });
      return env.GITHUB_EVENT_NAME === 'workflow_run' ? 0 : 1;
    }
    const authValue = gitAuthEnv(env.OFFSITE_GIT_TOKEN).GIT_CONFIG_VALUE_0;
    const hide = redactor([...creds.secrets, env.OFFSITE_GIT_TOKEN, ...(authValue ? [authValue, authValue.split(' ').at(-1)] : [])]);
    const auth = gitAuthEnv(env.OFFSITE_GIT_TOKEN).GIT_CONFIG_VALUE_0;
    if (auth) { masker(env)(auth); masker(env)(auth.split(' ').at(-1)); }
    say = (s) => print(hide(s));
    const store = rcloneStore({ env: rcloneEnv(creds, env), ...(exec ? { exec } : {}) });
    if (cmd === 'due') {
      let listing;
      try { listing = store.list(); } catch (e) {
        if (!(e instanceof R2Error) || !SETUP.includes(e.category)) throw e;
        // not set up yet (docs/RESTORE.md "Off-site copy (R2)": the owner's step): the scheduled and dispatched runs end red
        // and say so; the runs after each backup (every 2 hours) skip without a red mark, so the signal is a few a day, not 12
        say(`offsite due: no (R2 not reachable with the credentials here: ${e.category}; the owner's step is in docs/RESTORE.md "Off-site copy (R2)"); credentials: ${creds.source}`);
        ghOut(env, { due: 'no' });
        return env.GITHUB_EVENT_NAME === 'workflow_run' ? 0 : 1;
      }
      const prev = listing.some((o) => o.key === MANIFEST) ? parseManifest(store.cat(MANIFEST)) : null;
      // --newest: the newest backup's stamp (the workflow lists the artifacts first), so a refresh downloads nothing when not newer
      const newest = arg('--newest');
      const d = decide(prev, clock(), { force: flag('--force'), newest: newest && STAMP_RE.test(newest) ? newest : null });
      say(`${d.line}; credentials: ${creds.source}`);
      ghOut(env, { due: d.mode === 'none' ? 'no' : 'yes', mode: d.mode });
      return 0;
    }
    if (cmd === 'run') {
      const work = arg('--work') || fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
      const lockDir = arg('--lock', 'lock');
      const gitEnv = gitAuthEnv(env.OFFSITE_GIT_TOKEN);
      say(`offsite: credentials: ${creds.source}`);
      const r = await runOffsite({ store, work, force: flag('--force'), dataDir: arg('--data'), dataStamp: arg('--data-stamp'),
        bundle: () => makeBundle({ repo: arg('--repo'), work, gitEnv }),
        archive: ({ dataDir, dir }) => exportArchive({ dataDir, lockDir, dir, env, say }), say });
      return r.code;
    }
    if (cmd === 'restore') {
      const r = await restoreOffsite({ store, to: arg('--to', 'r2'), say });
      ghOut(env, { ok: r.ok ? 'yes' : 'no', data_stamp: r.manifest?.data?.stamp ?? '', archive_stamp: r.manifest?.archive?.stamp ?? '', clone: r.clone ?? '' });
      return r.ok ? 0 : 1;
    }
    say('offsite: the command is due, run, restore, probe or docs');
    return 1;
  } catch (e) {
    const cat = e instanceof R2Error ? e.category : e?.code === 'ENOENT' ? 'missing-file' : 'internal';
    say(`offsite ${cmd}: error ${cat}${SETUP.includes(cat) ? ' (R2 not reachable with the credentials here; the owner\'s step is in docs/RESTORE.md "Off-site copy (R2)")' : ''}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
