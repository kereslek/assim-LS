// The dashboard's Cloudflare Pages mirror (.github/workflows/mirror.yml; HANDOVER.md "Cloudflare Pages mirror"): the same
// site the pages workflow builds, deployed by direct upload to the Pages project assim-ls, so the dashboard stays reachable
// while GitHub is down (its data then comes from the Worker's /live/ copy: the page reads GitHub and Cloudflare at once).
//   node scripts/mirror.mjs build <dir> [--lock <file>]  the site folder: pages.yml's blank root page and robots.txt, the page
//                                                       in its unguessable folder (pages.yml's SLUG), the lock file when given
//                                                       (salt, rounds, sealed check string only), and _headers (noindex, no referrer)
//   node scripts/mirror.mjs project [--host-file <f>]    the Pages project assim-ls, made if missing (production branch main);
//                                                       its pages.dev host goes to the file (never printed); exit 3 when the
//                                                       token is refused (no "Cloudflare Pages: Edit" yet)
//   node scripts/mirror.mjs check <dir> [--host-file <f>]  the deployed copy: every file's bytes and the headers, yes/no
//   node scripts/mirror.mjs guard <name>                exits 1 unless <name> is an assim-ls* project
// Only the Pages project assim-ls is ever made, read or deployed: the account holds another project's resources (a Worker,
// a bucket, KV namespaces named kt-*), which no request here may name: every request goes through pagesCall's guard.
// Needs CF_ACCOUNT_ID and CF_API_TOKEN (with "Cloudflare Pages: Edit") for project. Prints yes/no, counts and sizes only:
// never the account, an id, a deployment's host or an API message (Cloudflare's numeric codes at most).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CfError, cfClient } from '../lib/apiauth.mjs';

export const PROJECT = 'assim-ls', BRANCH = 'main', HOST = `${PROJECT}.pages.dev`;
export const HEADERS = '/*\n  X-Robots-Tag: noindex, nofollow\n  Referrer-Policy: no-referrer\n';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_META = '<meta name="lps-data" content="https://raw.githubusercontent.com/kereslek/assim-LS/data/">';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// the guard: a Pages project of this project's (assim-ls, assim-ls-…), never another's (kt-…)
export const OWN_NAME_RE = /^assim-ls(?:-[a-z0-9]+)*$/;
export function guardProject(name) {
  if (typeof name !== 'string' || !OWN_NAME_RE.test(name)) throw new CfError('name');
  return name;
}
// Every request this script makes: only the Pages projects list (to make ours) or a path under one of our projects
export function guardPagesPath(p) {
  const m = /^\/pages\/projects(?:\/([^/?]+))?(?:[/?]|$)/.exec(String(p));
  if (!m) throw new CfError('name');
  if (m[1] !== undefined) { let n; try { n = decodeURIComponent(m[1]); } catch { throw new CfError('name'); } guardProject(n); }
  return p;
}
export const pagesCall = (c) => (method, p, o) => c.call(method, guardPagesPath(p), o);

// What pages.yml publishes, read from pages.yml itself so the two never drift: { slug, root (the blank page), robots }
export function pagesSite(yml) {
  const slug = (/^\s*SLUG:\s*([0-9a-f]{20})\b/m.exec(yml) || [])[1];
  if (!slug) throw new Error('pages.yml: no SLUG');
  const m = /\n([ \t]*)cat > _site\/index\.html <<'EOF'\n([\s\S]*?)\n[ \t]*EOF\n/.exec(yml);
  if (!m) throw new Error('pages.yml: no root page');
  const pad = m[1];
  const root = m[2].split('\n').map((l) => (l.startsWith(pad) ? l.slice(pad.length) : l)).join('\n') + '\n';
  if (!/printf 'User-agent: \*\\nDisallow: \/\\n' > _site\/robots\.txt/.test(yml)) throw new Error('pages.yml: robots.txt changed');
  return { slug, root, robots: 'User-agent: *\nDisallow: /\n' };
}

// the lock file ships only with exactly its four public fields (as pages.yml checks)
export function lockOk(text) {
  try { const l = JSON.parse(text); return Object.keys(l).sort().join(',') === 'check,iter,lock,salt' && !!l.check && l.check.lock === 1; } catch { return false; }
}

// Build the mirror's folder: { files (count, _headers included), bytes, lock (shipped yes/no), list (relative paths) }
export function build(dir, { lock = null, root = ROOT } = {}) {
  const site = pagesSite(fs.readFileSync(path.join(root, '.github/workflows/pages.yml'), 'utf8'));
  const page = fs.readFileSync(path.join(root, 'site/app/index.html'));
  if (!page.toString('utf8').includes(DATA_META)) throw new Error('the page does not read the data branch');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, site.slug), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), site.root);
  fs.writeFileSync(path.join(dir, 'robots.txt'), site.robots);
  fs.writeFileSync(path.join(dir, site.slug, 'index.html'), page);
  fs.writeFileSync(path.join(dir, '_headers'), HEADERS);
  let shipped = false;
  if (lock && fs.existsSync(lock)) {
    const text = fs.readFileSync(lock, 'utf8');
    if (!lockOk(text)) throw new Error('lock.json has unexpected fields');
    fs.writeFileSync(path.join(dir, site.slug, 'lock.json'), text);
    shipped = true;
  }
  // guard: nothing but these files, and no fixture or data file
  const want = new Set(['index.html', 'robots.txt', '_headers', `${site.slug}/index.html`, ...(shipped ? [`${site.slug}/lock.json`] : [])]);
  const list = walk(dir).sort();
  if (list.length !== want.size || list.some((f) => !want.has(f))) throw new Error('unexpected file in the mirror');
  if (list.some((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('"fixture":true'))) throw new Error('fixture data in the mirror');
  return { files: list.length, bytes: list.reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0), lock: shipped, list, slug: site.slug };
}
function walk(dir, pre = '') {
  return fs.readdirSync(path.join(dir, pre), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, pre + e.name + '/') : [pre + e.name]));
}

// The Pages project: made when missing, with its production branch. { made, host (its pages.dev host or null), branch }
export async function ensureProject(c, name = PROJECT) {
  guardProject(name);
  const call = pagesCall(c);
  let r = null, made = false;
  try { r = await call('GET', `/pages/projects/${name}`); } catch (e) { if (!(e instanceof CfError) || e.category !== 'notfound') throw e; }
  if (!r) { r = await call('POST', '/pages/projects', { json: { name, production_branch: BRANCH } }); made = true; }
  if (!r || r.name !== name) throw new CfError('answer');
  const host = typeof r.subdomain === 'string' && /^[a-z0-9-]+\.pages\.dev$/.test(r.subdomain) ? r.subdomain : null;
  return { made, host, branch: r.production_branch ?? null };
}

// The deployed copy, file by file (bytes) and the two headers: { files, same, headers, root, tries }
export async function check(dir, { host = HOST, fetchImpl = globalThis.fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 8, everyMs = 15_000 } = {}) {
  if (!/^[a-z0-9-]+\.pages\.dev$/.test(host)) throw new Error('not a pages.dev host');
  const list = walk(dir).filter((f) => f !== '_headers').sort();
  const get = async (f) => {
    const p = f === 'index.html' ? '/' : '/' + f.replace(/(^|\/)index\.html$/, '$1');
    try {
      const res = await fetchImpl(`https://${host}${p}?m=${Date.now()}`, { cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(20_000) });
      return { ok: res.ok, body: Buffer.from(await res.arrayBuffer()), h: res.headers };
    } catch { return { ok: false, body: Buffer.alloc(0), h: new Headers() }; }
  };
  let out = null;
  for (let i = 1; i <= tries; i++) {
    const got = await Promise.all(list.map(get));
    const same = got.filter((g, k) => g.ok && sha(g.body) === sha(fs.readFileSync(path.join(dir, list[k])))).length;
    const pg = got[list.findIndex((f) => /^[0-9a-f]{20}\/index\.html$/.test(f))] || { h: new Headers() };
    const headers = /noindex/i.test(pg.h.get('x-robots-tag') || '') && /nofollow/i.test(pg.h.get('x-robots-tag') || '') && /^no-referrer$/i.test((pg.h.get('referrer-policy') || '').trim());
    out = { files: list.length, same, headers, tries: i };
    if (same === list.length && headers) return out;
    if (i < tries) await wait(everyMs);
  }
  return out;
}

const yn = (b) => (b ? 'yes' : 'no');
async function main(argv, env = process.env) {
  const [cmd, arg] = argv;
  const opt = (k) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : null; };
  const say = (s) => console.log(`mirror ${cmd}: ${s}`);
  if (cmd === 'guard') { try { guardProject(arg); return 0; } catch { say('refused: not an assim-ls project'); return 1; } }
  if (cmd === 'build') {
    if (!arg) throw new Error('build needs a folder');
    const b = build(arg, { lock: opt('lock') });
    say(`files: ${b.files} (${b.bytes} bytes); lock shipped: ${yn(b.lock)}`);
    return 0;
  }
  if (cmd === 'project') {
    if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) { say('secrets present: no'); return 1; }
    try {
      const c = cfClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, tries: 3, timeoutMs: 30_000 });
      const p = await ensureProject(c);
      say(`project ${PROJECT}: ${p.made ? 'created' : 'already there'}; production branch ${p.branch === BRANCH ? BRANCH : 'other'}; host is ${HOST}: ${yn(p.host === HOST)}`);
      if (opt('host-file') && p.host) fs.writeFileSync(opt('host-file'), p.host);
      return 0;
    } catch (e) {
      const auth = e instanceof CfError && e.category === 'auth';
      say(`failed: ${e instanceof CfError ? `${e.category}${e.status ? ' ' + e.status : ''}${e.codes.length ? ' codes ' + e.codes.join(',') : ''}` : 'error'}${auth ? ' (the token needs "Cloudflare Pages: Edit")' : ''}`);
      return auth ? 3 : 1; // 3: refused by the token (the workflow skips an automatic run quietly until the owner adds the permission)
    }
  }
  if (cmd === 'check') {
    if (!arg) throw new Error('check needs the built folder');
    const hf = opt('host-file'), host = hf && fs.existsSync(hf) ? fs.readFileSync(hf, 'utf8').trim() : HOST;
    const r = await check(arg, { host });
    say(`files the same as built: ${r.same} of ${r.files}; noindex and no-referrer headers: ${yn(r.headers)} (${r.tries} tries)`);
    return r.same === r.files && r.headers ? 0 : 1;
  }
  console.log('usage: node scripts/mirror.mjs build <dir> [--lock <file>] | project [--host-file <f>] | check <dir> [--host-file <f>] | guard <name>');
  return 2;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.log(`mirror: failed (${String(e && e.message).replace(/[^A-Za-z .:-]/g, '').slice(0, 60)})`); process.exit(1); });
}
