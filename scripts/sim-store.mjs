// Puts the simulator's data store up (.github/workflows/sim-store.yml; worker/sim-store.mjs; tools/simstore/README.md):
//   node scripts/sim-store.mjs deploy   the R2 bucket assim-ls-sim (made if missing, closed to the public), the Worker
//                                       assim-ls-sim-store with that bucket and the public key of worker/sim-store.pub, its
//                                       workers.dev address on; then unsigned and wrongly signed requests must be refused
//   node scripts/sim-store.mjs off      its address off, when nothing is to be sent or fetched; the bucket and the parts stay
// Needs CF_ACCOUNT_ID and CF_API_TOKEN. Only resources named assim-ls* are read or changed (lib/apiauth.mjs guards every path).
// Prints yes/no, counts, status codes and the Worker's host (public anyway): never the account, a token or Cloudflare's text.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CfError, assertOwn, cfClient } from '../lib/apiauth.mjs';
import { signed } from '../tools/simstore/client.mjs';

export const WORKER = 'assim-ls-sim-store', BUCKET = 'assim-ls-sim', COMPAT_DATE = '2025-09-01';
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const why = (e) => `${e instanceof CfError ? e.category : 'internal'}${e?.codes?.length ? `, codes ${e.codes.join(' ')}` : ''}`;

export async function run(mode, { env = process.env, say = (s) => console.log(`sim-store ${mode}: ${s}`), fetchImpl = globalThis.fetch, wait = pause, pub = read('worker/sim-store.pub') } = {}) {
  const c = cfClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, fetchImpl, tries: 3, timeoutMs: 30_000, sleep: wait }), script = `/workers/scripts/${assertOwn(WORKER)}`;
  const route = (enabled) => c.call('POST', `${script}/subdomain`, { json: { enabled, previews_enabled: false } });
  if (mode === 'off') { await route(false); say('workers.dev address: off; the bucket and its parts stay'); return 0; }
  if (mode !== 'deploy') { say('mode is deploy or off: no'); return 1; }
  const key = pub.trim(); if (!/^[\w-]{43}$/.test(key) || Buffer.from(key, 'base64url').length !== 32) { say('public key in worker/sim-store.pub: no'); return 1; }
  say('public key in worker/sim-store.pub: yes');
  let how = 'already there';
  try { if (!(await c.r2Has(BUCKET))) { await c.r2Create(BUCKET); how = 'created'; } } catch (e) { say(`R2 bucket ${BUCKET}: no (${why(e)}; the token needs Workers R2 Storage: Edit)`); return 1; }
  say(`R2 bucket ${BUCKET}: ${how}`);
  let open = null; try { open = (await c.call('GET', `/r2/buckets/${BUCKET}/domains/managed`))?.enabled; } catch { open = null; } // its public r2.dev address: off unless somebody turned it on
  say(`the bucket's own public address: ${open === false ? 'off' : open === true ? 'ON' : 'unread'}`); if (open === true) return 1;
  const build = /^[0-9a-f]{40}$/.test(String(env.BUILD)) ? env.BUILD.slice(0, 12) : 'local', form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ main_module: 'index.mjs', compatibility_date: COMPAT_DATE, bindings: [{ type: 'r2_bucket', name: 'SIM', bucket_name: BUCKET }, { type: 'plain_text', name: 'PUBLIC_KEY', text: key }, { type: 'plain_text', name: 'BUILD', text: build }] })], { type: 'application/json' }));
  for (const [n, f] of [['index.mjs', 'worker/sim-store-index.mjs'], ['sim-store.mjs', 'worker/sim-store.mjs']]) form.append(n, new Blob([read(f)], { type: 'application/javascript+module' }), n);
  await c.call('PUT', script, { form }); say(`Worker ${WORKER}: uploaded (build ${build}; bindings: the bucket, the public key, the build; no secret)`);
  await route(true); const sub = await c.accountSubdomain(); if (!sub) { say('workers.dev subdomain of the account: none'); return 1; }
  const host = `${WORKER}.${sub}.workers.dev`; say(`Worker host: ${host}`);
  const ask = async (headers = {}) => { try { const r = await fetchImpl(`https://${host}/parts`, { headers, signal: AbortSignal.timeout(20_000) }); return `${r.status} ${(await r.text()).slice(0, 20)}`; } catch { return '0 '; } };
  let a = ''; for (let i = 0; i < 12; i++) { a = await ask(); if (a === '401 auth') break; await wait(10_000); } // a new address takes a moment
  const b = await ask(signed(crypto.generateKeyPairSync('ed25519').privateKey, { method: 'GET' })), ok = a === '401 auth' && b === '401 auth';
  say(`unsigned refused: ${a === '401 auth' ? 'yes' : 'NO'}; signed with another key refused: ${b === '401 auth' ? 'yes' : 'NO'}`); say(ok ? 'PASS' : 'FAIL');
  return ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) run(process.argv[2]).then((x) => process.exit(x), (e) => { console.log(`sim-store ${process.argv[2]}: error ${why(e)}`); process.exit(1); });
