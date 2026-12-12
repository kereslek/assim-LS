// Cloudflare R2: the off-site copy's storage (docs/RESTORE.md "Off-site copy (R2)", scripts/offsite.mjs). One bucket only,
// assim-ls-backups (private: no r2.dev URL, no custom domain). The same Cloudflare account holds another project: every R2
// call made here is hard-guarded to BUCKET (assertBucket at construction and on every remote path, tested with other names),
// and nothing ever prints another bucket's name (the bucket listing is reduced to a count and yes/no in here).
// - Objects go through rclone (Ubuntu apt `rclone`, provider Cloudflare) as an on-the-fly `:s3:` remote configured only by
//   RCLONE_S3_* environment variables: no secret on a command line, no rclone config file.
// - S3 credentials: the bucket-scoped secrets ASSIM_R2_RW_ACCESS_KEY_ID / ASSIM_R2_RW_SECRET_ACCESS_KEY when present (preferred),
//   else the vault's read-only ASSIM_R2_ACCESS_KEY_ID / ASSIM_R2_SECRET_ACCESS_KEY (restores), else derived from the Cloudflare API token as Cloudflare documents (Access Key ID = the token's id from its verify call,
//   Secret Access Key = SHA-256 hex of the token's value). The endpoint is https://<CF_ACCOUNT_ID>.r2.cloudflarestorage.com, or
//   ASSIM_R2_ENDPOINT. Inside GitHub Actions every derived value is masked (::add-mask::) before anything else is printed.
// - Errors carry a category word only (rclone's own messages hold the endpoint, so they are never passed on).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const BUCKET = 'assim-ls-backups';
export const API = 'https://api.cloudflare.com/client/v4';
export const SIZE_CAP = 5e9;            // the bucket-size guard: 5 GB (half of R2's free 10 GB-month)
export const MANIFEST = 'MANIFEST.json';
export const WEEKLY_RE = /^code\/weekly-(\d{4}-\d{2}-\d{2})\.bundle$/;
export const KEEP_WEEKLY = 4;

export class R2Error extends Error {
  constructor(category, detail = null) { super(`r2 ${category}`); this.category = category; this.detail = detail; }
}

// ---- the guards ------------------------------------------------------------------------------------------------------
// The only bucket any call here may touch. The refusal never repeats the name it was given.
export function assertBucket(name) {
  if (name !== BUCKET) throw new R2Error('bucket');
  return name;
}
// A key safe as a local path too (the restore writes each object under its key): plain segments, no '.', '..' or empty one.
const SEG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}$/;
export function safeKey(key) {
  if (typeof key !== 'string' || key.length > 400 || !key.split('/').every((s) => SEG.test(s))) throw new R2Error('key');
  return key;
}
// The keys this project writes or deletes (the layout of docs/RESTORE.md): anything else is refused before rclone runs.
const WRITE_RE = /^(?:code\/(?:latest|weekly-\d{4}-\d{2}-\d{2})\.bundle|data\/latest\/.+|archive\/latest\/.+|HANDOVER\.md|MANIFEST\.json)$/;
export function writableKey(key) {
  safeKey(key);
  if (!WRITE_RE.test(key)) throw new R2Error('key');
  return key;
}

// ---- secrets out of every printed line -------------------------------------------------------------------------------
// A printer that replaces each secret's value (and the endpoint) with *** in anything it prints, whatever the source.
export function redactor(secrets) {
  const list = [...new Set((secrets || []).filter((s) => typeof s === 'string' && s.length >= 6))].sort((a, b) => b.length - a.length);
  return (text) => { let t = String(text); for (const s of list) t = t.split(s).join('***'); return t; };
}
// Inside GitHub Actions: mask the values in the job's log (the runner swallows the command line itself).
export function masker(env = process.env, write = (s) => process.stdout.write(s)) {
  return (value) => { if (env.GITHUB_ACTIONS === 'true' && typeof value === 'string' && value.length >= 6) write(`::add-mask::${value}\n`); };
}

// ---- Cloudflare's REST API (the probe: token, buckets, public access) ------------------------------------------------
export const isAccountId = (x) => /^[0-9a-f]{32}$/i.test(String(x || ''));
export function categoryOf(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'notfound';
  if (status === 409) return 'exists';
  if (status === 429) return 'rate';
  if (status >= 500) return 'server';
  return 'request';
}
export function cfClient({ token, accountId, fetchImpl = globalThis.fetch, api = API, timeoutMs = 20_000 } = {}) {
  if (!token) throw new R2Error('notoken');
  if (!isAccountId(accountId)) throw new R2Error('account');
  const acct = `/accounts/${accountId}`;
  async function call(method, p, body) {
    let res, json = null;
    try {
      res = await fetchImpl(api + p, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
      try { json = await res.json(); } catch { json = null; }
    } catch (e) { throw new R2Error(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network'); }
    if (res.ok && json && json.success !== false) return json;
    throw new R2Error(res.ok ? 'answer' : categoryOf(res.status));
  }
  const bucketPath = (name) => `${acct}/r2/buckets/${assertBucket(name)}`;
  return {
    // { id, kind } of an active token (a user token answers /user/tokens/verify, an account token its account's), or null
    async verify() {
      for (const [kind, p] of [['user', '/user/tokens/verify'], ['account', `${acct}/tokens/verify`]]) {
        try {
          const r = (await call('GET', p)).result;
          if (r?.status === 'active' && typeof r.id === 'string' && r.id) return { id: r.id, kind };
        } catch (e) { if (!['auth', 'notfound', 'request'].includes(e.category)) throw e; }
      }
      return null;
    },
    // How many buckets the account has and whether ours is one: the names never leave this function.
    async bucketStatus() {
      let count = 0, exists = false, cursor = null;
      for (let i = 0; i < 50; i++) {
        const q = new URLSearchParams({ per_page: '1000', ...(cursor ? { cursor } : {}) });
        const j = await call('GET', `${acct}/r2/buckets?${q}`);
        const list = Array.isArray(j.result?.buckets) ? j.result.buckets : [];
        count += list.length;
        if (list.some((b) => b && b.name === BUCKET)) exists = true;
        cursor = j.result_info?.cursor || null;
        if (!cursor || !list.length) break;
      }
      return { count, exists };
    },
    async createBucket(name, locationHint = 'eeur') {
      const j = await call('POST', `${acct}/r2/buckets`, { name: assertBucket(name), locationHint });
      return j.result?.name === BUCKET;
    },
    // Public access: the r2.dev URL (on/off) and the custom domains (a count). Never anything else about the bucket.
    async publicAccess(name) {
      const m = (await call('GET', `${bucketPath(name)}/domains/managed`)).result;
      let custom = null;
      try { const c = (await call('GET', `${bucketPath(name)}/domains/custom`)).result; custom = Array.isArray(c?.domains) ? c.domains.length : 0; } catch (e) { if (e.category !== 'notfound') throw e; custom = 0; }
      return { r2dev: m?.enabled === true, custom };
    },
    async disableR2dev(name) {
      const j = await call('PUT', `${bucketPath(name)}/domains/managed`, { enabled: false });
      return j.result?.enabled === false;
    },
  };
}

// ---- credentials ----------------------------------------------------------------------------------------------------
export const sha256hex = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
export function endpointOf(env) {
  if (env.ASSIM_R2_ENDPOINT) {
    if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/?$/.test(env.ASSIM_R2_ENDPOINT)) throw new R2Error('endpoint');
    return env.ASSIM_R2_ENDPOINT.replace(/\/$/, '');
  }
  if (!isAccountId(env.CF_ACCOUNT_ID)) throw new R2Error('noaccount');
  return `https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`;
}
// { source, accessKeyId, secretAccessKey, endpoint, secrets } — secrets: every value to keep out of printed lines.
// verifyToken: async (token, accountId) => token id or null (cfClient(...).verify by default).
export async function resolveCreds(env = process.env, { verifyToken = null, mask = masker(env), fetchImpl } = {}) {
  const base = [env.CF_ACCOUNT_ID, env.CF_API_TOKEN, env.ASSIM_R2_RW_ACCESS_KEY_ID, env.ASSIM_R2_RW_SECRET_ACCESS_KEY, env.ASSIM_R2_ACCESS_KEY_ID,
    env.ASSIM_R2_SECRET_ACCESS_KEY, env.ASSIM_R2_ENDPOINT, env.LOCK_PASSPHRASE];
  const endpoint = endpointOf(env);
  let out;
  if (env.ASSIM_R2_RW_ACCESS_KEY_ID && env.ASSIM_R2_RW_SECRET_ACCESS_KEY) {
    out = { source: 'bucket keys', accessKeyId: env.ASSIM_R2_RW_ACCESS_KEY_ID, secretAccessKey: env.ASSIM_R2_RW_SECRET_ACCESS_KEY, endpoint };
  } else if (env.ASSIM_R2_ACCESS_KEY_ID && env.ASSIM_R2_SECRET_ACCESS_KEY) {
    // the vault's read-only keys (tools/vault/75-assim-ls.sh): enough for due and restore; a run's uploads are refused by R2
    out = { source: 'read-only bucket keys', accessKeyId: env.ASSIM_R2_ACCESS_KEY_ID, secretAccessKey: env.ASSIM_R2_SECRET_ACCESS_KEY, endpoint };
  } else {
    if (!env.CF_API_TOKEN) throw new R2Error('nocreds');
    const verify = verifyToken || (async (token, accountId) => (await cfClient({ token, accountId, fetchImpl }).verify())?.id ?? null);
    const id = await verify(env.CF_API_TOKEN, env.CF_ACCOUNT_ID);
    if (!id) throw new R2Error('token');
    out = { source: 'api token', accessKeyId: id, secretAccessKey: sha256hex(env.CF_API_TOKEN), endpoint };
  }
  for (const v of [out.accessKeyId, out.secretAccessKey, out.endpoint, env.CF_ACCOUNT_ID]) mask(v);
  return { ...out, secrets: [...base, out.accessKeyId, out.secretAccessKey, out.endpoint].filter(Boolean) };
}

// ---- rclone ---------------------------------------------------------------------------------------------------------
let emptyConfig = null;
const emptyConfigFile = () => {
  if (!emptyConfig || !fs.existsSync(emptyConfig)) { emptyConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-')), 'rclone.conf'); fs.writeFileSync(emptyConfig, ''); }
  return emptyConfig;
};
// The environment rclone runs with: the caller's, minus any RCLONE_* of its own, plus the on-the-fly remote's settings.
export function rcloneEnv(creds, base = process.env) {
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !/^RCLONE_/i.test(k)));
  return {
    ...env,
    RCLONE_CONFIG: emptyConfigFile(),
    RCLONE_S3_PROVIDER: 'Cloudflare',
    RCLONE_S3_ACCESS_KEY_ID: creds.accessKeyId,
    RCLONE_S3_SECRET_ACCESS_KEY: creds.secretAccessKey,
    RCLONE_S3_ENDPOINT: creds.endpoint,
    RCLONE_S3_REGION: 'auto',
    RCLONE_S3_ACL: 'private',
    RCLONE_S3_ENV_AUTH: 'false',
    RCLONE_S3_NO_CHECK_BUCKET: 'true',   // never try to create a bucket (a bucket-scoped key may not list buckets)
    RCLONE_S3_CHUNK_SIZE: '64Mi',        // a 330 MB bundle in 6 parts, not 66 (Class A operations)
    RCLONE_STATS: '0',
  };
}
export function rcloneCategory(stderr) {
  const s = String(stderr || '');
  if (/ENOENT|not found in \$PATH|executable file not found/i.test(s) && !/:s3:/.test(s)) return 'norclone';
  if (/SignatureDoesNotMatch|InvalidAccessKeyId|AccessDenied|Unauthorized|Forbidden|status code: 40[13]|\b40[13]\b/i.test(s)) return 'auth';
  if (/NoSuchBucket/i.test(s)) return 'nobucket';
  if (/NoSuchKey|object not found|directory not found|status code: 404|\b404\b/i.test(s)) return 'notfound';
  if (/dial tcp|no such host|i\/o timeout|timeout|connection reset|connection refused|TLS handshake|EOF/i.test(s)) return 'network';
  return 'error';
}
// A safe hint for a refused call: the S3 error code (one CamelCase word) and the HTTP status, nothing else of the message.
export function rcloneDetail(stderr) {
  const s = String(stderr || '');
  const code = (s.match(/\b(Invalid[A-Za-z]+|AccessDenied|SignatureDoesNotMatch|NoSuchBucket|Unauthorized|Forbidden|AuthorizationHeaderMalformed|[A-Z][a-z]+Error)\b/) || [])[1] || null;
  const st = (s.match(/status code:?\s*(\d{3})/i) || s.match(/StatusCode:?\s*(\d{3})/) || [])[1] || null;
  // R2's NotImplemented names the unsupported header or call: keep its words only (letters, spaces, quotes, hyphens)
  const ni = (s.match(/NotImplemented:?\s*([A-Za-z' -]{4,120})/) || [])[1] || null;
  const c = code || (/NotImplemented/.test(s) ? 'NotImplemented' : null);
  return c || st ? [c, ni ? `"${ni.trim()}"` : null, st ? `HTTP ${st}` : null].filter(Boolean).join(', ') : null;
}
export function execRclone(bin, args, { env } = {}) {
  const r = spawnSync(bin, args, { env, maxBuffer: 1 << 26 });
  if (r.error) return { status: 127, stdout: Buffer.alloc(0), stderr: String(r.error.code || 'ENOENT') };
  return { status: r.status ?? 1, stdout: r.stdout ?? Buffer.alloc(0), stderr: String(r.stderr ?? '') };
}
const isoSec = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

// The bucket's objects through rclone: list, put, get, cat, del. Every remote argument is checked to be this bucket's.
// exec(bin, args, { env }) → { status, stdout: Buffer, stderr } (execRclone; tests pass a fake).
// The second guard, on the command line itself: every remote argument (anything starting with ':') must be this bucket's root
// or a key under it; a connection string (':s3,opt=…:'), another bucket or a longer name is refused.
export function assertRemoteArgs(args, bucket = BUCKET) {
  const root = `:s3:${assertBucket(bucket)}`;
  for (const a of args) if (typeof a !== 'string' || (a.startsWith(':') && a !== root && !a.startsWith(`${root}/`))) throw new R2Error('bucket');
  return args;
}
export function rcloneStore({ bucket = BUCKET, env, exec = execRclone, bin = 'rclone', clock = Date.now } = {}) {
  assertBucket(bucket);
  const root = `:s3:${bucket}`;
  const remote = (key) => `${root}/${safeKey(key)}`;
  const stats = { calls: 0, put: 0, get: 0, del: 0, list: 0 };
  function run(args) {
    assertRemoteArgs(args, bucket);
    stats.calls++;
    const r = exec(bin, args, { env });
    if (r.status !== 0) throw new R2Error(rcloneCategory(r.stderr), rcloneDetail(r.stderr));
    return r.stdout;
  }
  return {
    bucket,
    stats,
    // [{ key, size, time (ms, the server's upload time) }], sorted by key
    list() {
      stats.list++;
      // one recursive ListObjects (--fast-list), not one per folder; the server's upload times without a HEAD per object
      const out = run(['lsjson', '-R', '--fast-list', '--files-only', '--no-mimetype', '--use-server-modtime', root]);
      let x;
      try { x = JSON.parse(String(out || '[]')); } catch { throw new R2Error('listing'); }
      if (!Array.isArray(x)) throw new R2Error('listing');
      return x.filter((o) => o && !o.IsDir && typeof o.Path === 'string').map((o) => {
        const t = Date.parse(o.ModTime);
        return { key: safeKey(o.Path), size: Number(o.Size), time: Number.isFinite(t) ? t : null };
      }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    put(local, key) { writableKey(key); stats.put++; run(['copyto', '--ignore-times', local, remote(key)]); return isoSec(clock()); },
    get(key, local) { stats.get++; fs.mkdirSync(path.dirname(local), { recursive: true }); run(['copyto', '--ignore-times', remote(key), local]); },
    cat(key) { stats.get++; return Buffer.from(run(['cat', remote(key)])); },
    del(key) { writableKey(key); stats.del++; run(['deletefile', remote(key)]); },
  };
}

// ---- weekly retention -------------------------------------------------------------------------------------------------
// The weekly bundle keys to delete: every code/weekly-<date>.bundle but the newest `keep` (by date). Never another key.
export function weeklyToDrop(keys, keep = KEEP_WEEKLY) {
  const weekly = [...new Set(keys.filter((k) => WEEKLY_RE.test(k)))].sort().reverse();
  return weekly.slice(keep).sort();
}
