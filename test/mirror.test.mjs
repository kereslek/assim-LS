// The Cloudflare Pages mirror (scripts/mirror.mjs, .github/workflows/mirror.yml): the guard (only assim-ls*, never another
// project's kt-* resources), the project made only when missing, the folder identical to what pages.yml publishes plus
// _headers, the lock file's fields, the deployed-copy check, and a workflow that prints nothing private. Made-up values only.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CfError, cfClient } from '../lib/apiauth.mjs';
import { BRANCH, HEADERS, HOST, PROJECT, build, check, ensureProject, guardPagesPath, guardProject, lockOk, pagesCall, pagesSite } from '../scripts/mirror.mjs';

const ROOT = new URL('../', import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, ROOT), 'utf8');
const ACCT = 'a'.repeat(32), TOKEN = 'made-up-token';

test('the guard: assim-ls projects only; any kt-* name throws', () => {
  for (const n of ['assim-ls', 'assim-ls-mirror']) assert.equal(guardProject(n), n);
  for (const n of ['kt-relay', 'kt-pulse', 'kt-backups', 'kt-anything', 'assim-lsx', 'assim', 'ASSIM-LS', '', null, 'assim-ls/../kt-relay']) assert.throws(() => guardProject(n), CfError, String(n));
});

// a made-up Cloudflare API: records every request; projects: the names that exist
function fakeApi(projects = []) {
  const calls = [];
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url), p = u.pathname.replace(`/client/v4/accounts/${ACCT}`, ''), body = o.body ? JSON.parse(o.body) : null;
    calls.push({ method: o.method, path: p, body });
    const json = (status, result) => new Response(JSON.stringify(status < 300 ? { success: true, result } : { success: false, errors: [{ code: 8000007, message: 'made-up' }] }), { status });
    const m = /^\/pages\/projects\/([^/]+)$/.exec(p);
    if (o.method === 'GET' && m) return projects.includes(m[1]) ? json(200, { name: m[1], subdomain: `${m[1]}.pages.dev`, production_branch: BRANCH }) : json(404);
    if (o.method === 'POST' && p === '/pages/projects') { projects.push(body.name); return json(200, { name: body.name, subdomain: `${body.name}.pages.dev`, production_branch: body.production_branch }); }
    return json(400);
  };
  return { calls, c: cfClient({ accountId: ACCT, token: TOKEN, fetchImpl, sleep: async () => {} }) };
}

test('the project: made when missing (production branch main), left alone when there; a kt-* name never reaches the API', async () => {
  let f = fakeApi();
  let r = await ensureProject(f.c);
  assert.deepEqual(r, { made: true, host: HOST, branch: BRANCH });
  assert.deepEqual(f.calls.map((x) => `${x.method} ${x.path}`), ['GET /pages/projects/assim-ls', 'POST /pages/projects']);
  assert.deepEqual(f.calls[1].body, { name: PROJECT, production_branch: BRANCH });
  f = fakeApi(['assim-ls']);
  r = await ensureProject(f.c);
  assert.equal(r.made, false);
  assert.deepEqual(f.calls.map((x) => x.method), ['GET']);
  for (const n of ['kt-pulse', 'kt-relay']) {
    f = fakeApi([n]);
    await assert.rejects(ensureProject(f.c, n), CfError);
    assert.equal(f.calls.length, 0, 'no request names another project');
    await assert.rejects(async () => pagesCall(f.c)('GET', `/pages/projects/${n}`), CfError); // every request's path guard too
    assert.equal(f.calls.length, 0);
  }
});

test('the path guard: the projects list and our project only; never a Worker, a bucket, KV or another project', () => {
  for (const p of ['/pages/projects', '/pages/projects/assim-ls', '/pages/projects/assim-ls/deployments', '/pages/projects?page=1']) assert.equal(guardPagesPath(p), p);
  for (const p of ['/pages/projects/kt-pulse', '/pages/projects/kt-relay/deployments', '/pages/projects/kt%2Drelay', '/workers/scripts/kt-relay', '/r2/buckets/kt-backups',
    '/storage/kv/namespaces', '/pages/projects/assim-lsx', '/pages/projects/%E0%A4%A', '/accounts', '']) assert.throws(() => guardPagesPath(p), CfError, p);
});

test('the project: an auth failure is a category and a status, never a message', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'made-up words' }] }), { status: 403 });
  const c = cfClient({ accountId: ACCT, token: TOKEN, fetchImpl, sleep: async () => {} });
  await assert.rejects(ensureProject(c), (e) => e instanceof CfError && e.category === 'auth' && e.status === 403 && !/made-up words/.test(e.message));
});

test('the folder: what pages.yml publishes, the same bytes, plus _headers; the lock only with its four fields', () => {
  const yml = read('.github/workflows/pages.yml'), site = pagesSite(yml);
  assert.match(site.slug, /^[0-9a-f]{20}$/);
  assert.match(site.root, /^<!doctype html>/);
  assert.match(site.root, /<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">/);
  assert.match(site.root, /nothing to see here<\/p><\/body><\/html>\n$/);
  assert.ok(!/^\s/m.test(site.root), 'the heredoc indentation is gone');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-')), dir = path.join(tmp, 'site');
  try {
    let b = build(dir);
    assert.deepEqual(b.list, ['_headers', 'index.html', 'robots.txt', `${site.slug}/index.html`].sort());
    assert.equal(b.lock, false);
    assert.equal(fs.readFileSync(path.join(dir, site.slug, 'index.html'), 'utf8'), read('site/app/index.html'));
    assert.equal(fs.readFileSync(path.join(dir, 'robots.txt'), 'utf8'), 'User-agent: *\nDisallow: /\n');
    assert.equal(fs.readFileSync(path.join(dir, '_headers'), 'utf8'), HEADERS);
    assert.match(HEADERS, /^\/\*\n {2}X-Robots-Tag: noindex, nofollow\n {2}Referrer-Policy: no-referrer\n$/);
    const lock = path.join(tmp, 'lock.json');
    fs.writeFileSync(lock, JSON.stringify({ lock: 1, salt: 'bWFkZS11cA==', iter: 600000, check: { lock: 1, t: 0, iv: 'x', ct: 'y' } }));
    b = build(dir, { lock });
    assert.equal(b.lock, true);
    assert.equal(b.files, 5);
    fs.writeFileSync(lock, JSON.stringify({ lock: 1, salt: 's', iter: 1, check: { lock: 1 }, extra: 'made-up' }));
    assert.throws(() => build(dir, { lock }), /unexpected fields/);
    assert.equal(lockOk('not json'), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the deployed-copy check: every file\'s bytes and both headers, retried, yes/no only', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-')), dir = path.join(tmp, 'site');
  try {
    const b = build(dir);
    const served = (bad) => async (url) => {
      const u = new URL(url);
      assert.equal(u.host, HOST);
      const f = u.pathname === '/' ? 'index.html' : u.pathname.endsWith('/') ? u.pathname.slice(1) + 'index.html' : u.pathname.slice(1);
      if (!fs.existsSync(path.join(dir, f))) return new Response('nope', { status: 404 });
      const h = bad === 'headers' ? {} : { 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' };
      return new Response(bad === 'bytes' && f.endsWith('index.html') ? 'old page' : fs.readFileSync(path.join(dir, f)), { status: 200, headers: h });
    };
    const wait = async () => {};
    assert.deepEqual(await check(dir, { fetchImpl: served(null), wait }), { files: b.files - 1, same: b.files - 1, headers: true, tries: 1 });
    const x = await check(dir, { fetchImpl: served('bytes'), wait, tries: 2 });
    assert.ok(x.same < x.files && x.tries === 2);
    assert.equal((await check(dir, { fetchImpl: served('headers'), wait, tries: 1 })).headers, false);
    await assert.rejects(check(dir, { host: 'kt-pulse.example.com', fetchImpl: served(null), wait }), /pages\.dev/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the workflow: after pages and on dispatch, the guard first, a pinned wrangler whose output is never printed, no other project named', () => {
  const y = read('.github/workflows/mirror.yml');
  assert.match(y, /workflow_run:\n\s+workflows: \[pages\]/);
  assert.match(y, /workflow_dispatch:/);
  assert.match(y, /PROJECT: assim-ls\n/);
  assert.match(y, /node scripts\/mirror\.mjs guard "\$PROJECT"/);
  const wr = y.match(/npx --yes wrangler@(\S+) pages deploy[^\n]*/);
  assert.ok(wr, 'wrangler pages deploy');
  assert.match(wr[1], /^\d+\.\d+\.\d+$/, 'an exact wrangler version');
  assert.match(wr[0], /--project-name "\$PROJECT"/);
  assert.match(wr[0], /> "\$RUNNER_TEMP\/wrangler\.log" 2>&1/, 'wrangler\'s output (account, deployment ids) goes to a file');
  assert.ok(!/cat [^\n]*wrangler\.log|upload-artifact/.test(y), 'the file is never printed or uploaded');
  assert.ok(!/\bkt-[a-z]/.test(y.replace(/^#.*$/gm, '')), 'no kt-* resource outside the comments');
  assert.ok(!/echo [^\n]*\$\{?(CF_ACCOUNT_ID|CF_API_TOKEN)/.test(y), 'no secret echoed');
  // a refused token (exit 3) skips a run after a pages deploy quietly, fails a dispatch; deploy and check follow the skip
  assert.match(y, /if \[ "\$rc" = 3 \] && \[ "\$EVENT" = workflow_run \]; then [^\n]*skip=yes[^\n]*exit 0; fi\n\s+exit "\$rc"/);
  assert.equal((y.match(/if: steps\.project\.outputs\.skip != 'yes'/g) || []).length, 2);
});

test('live-audit can audit the mirror: host=cloudflare points at the same folder on the pages.dev host', () => {
  const y = read('.github/workflows/live-audit.yml'), { slug } = pagesSite(read('.github/workflows/pages.yml'));
  assert.match(y, /host:\n\s+description: [^\n]+\n\s+type: choice\n\s+options: \[github, cloudflare\]\n\s+default: github/);
  assert.ok(y.includes(`'https://${HOST}/${slug}/'`), 'the mirror\'s page address');
  assert.ok(y.includes(`'https://kereslek.github.io/assim-LS/${slug}/'`), 'the GitHub Pages address');
  assert.equal((y.match(/node tools\/live-audit\.mjs [^\n]*--url "\$PAGE_URL"/g) || []).length, 2, 'both audit steps take the chosen host');
});
