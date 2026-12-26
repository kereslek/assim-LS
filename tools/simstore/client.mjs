// The parts' way to the store and back (worker/sim-store.mjs; README.md). The private key is a file outside the repository,
// readable by its owner only; it is made here, never printed and never leaves the machine.
//   node tools/simstore/client.mjs keygen                          makes the key if there is none; prints the public half
//   node tools/simstore/client.mjs list
//   node tools/simstore/client.mjs push --parts DIR                every part the store does not have; stops at the first refusal
//   node tools/simstore/client.mjs pull --parts DIR [--only sim-base]   every part, each checked against its hash
// SIM_STORE_URL: the Worker's address. SIM_STORE_KEY: the key file (default ~/.assim-sim-store/upload.key).
// Behind a proxy: NODE_USE_ENV_PROXY=1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMPTY_SHA, NAME_RE, STORE, message } from '../../worker/sim-store.mjs';

export const keyFile = (env = process.env) => path.resolve(env.SIM_STORE_KEY || path.join(os.homedir(), '.assim-sim-store', 'upload.key'));
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const publicOf = (key) => crypto.createPublicKey(key).export({ format: 'jwk' }).x; // 32 bytes, base64url
export function keygen(f = keyFile()) {
  if (!path.relative(REPO, f).startsWith('..')) throw new Error('the key may not lie inside the repository');
  if (fs.existsSync(f)) return { key: readKey(f), made: false };
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('ed25519'); fs.writeFileSync(f, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  return { key: readKey(f), made: true };
}
export function readKey(f = keyFile()) {
  if (fs.statSync(f).mode & 0o077) throw new Error('the key file is readable by others: chmod 600');
  const k = crypto.createPrivateKey(fs.readFileSync(f)); if (k.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 key'); return k;
}
export function signed(key, { method, name = '', size = 0, sha256 = EMPTY_SHA, time = Date.now() }) {
  return { 'x-sim-time': String(time), 'x-sim-size': String(size), 'x-sim-sha256': sha256, 'x-sim-sig': crypto.sign(null, Buffer.from(message({ method, name, size, sha256, time })), key).toString('base64url') };
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

export function client({ url, key, fetchImpl = globalThis.fetch, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 6 } = {}) {
  const base = String(url || '').replace(/\/+$/, ''); if (!/^https:\/\/|^http:\/\/127\.0\.0\.1/.test(base)) throw new Error('SIM_STORE_URL: the store\'s https address is needed');
  let free = 0; // the store takes a request a second and 60 a minute
  // Each try is signed anew (a signature counts once). Busy, cut off or unreachable: again, a little later. → { status, word, headers, body }
  async function call(method, name = '', body = null) {
    let last = { status: 0, word: 'network' };
    for (let i = 0; i < tries; i++) {
      const pause = Math.max(free - now(), i ? (last.word === 'rate' ? 20_000 : Math.min(20_000, 1100 * 2 ** (i - 1))) : 0); if (pause > 0) await wait(pause); free = now() + 1100;
      const h = signed(key, { method, name, time: now(), ...(body ? { size: body.length, sha256: sha(body) } : {}) });
      try {
        const res = await fetchImpl(`${base}/parts${name ? '/' + name : ''}`, { method, headers: h, ...(body ? { body } : {}), signal: AbortSignal.timeout(15 * 60_000) });
        const b = Buffer.from(await res.arrayBuffer()); if (res.ok) return { status: res.status, word: 'ok', headers: res.headers, body: b };
        last = { status: res.status, word: /^[a-z]{2,16}$/.test(b.toString()) ? b.toString() : 'http' }; if ((res.status < 500 && last.word !== 'rate') || res.status === 507) return last;
      } catch (e) { last = { status: 0, word: e?.name === 'TimeoutError' ? 'timeout' : 'network' }; }
    }
    return last;
  }
  const must = async (p) => { const r = await p; if (r.word !== 'ok') throw new Error(`the store refused: ${r.word} (${r.status})`); return r; };
  return {
    call, list: async () => JSON.parse((await must(call('GET'))).body),
    async put(name, body) {
      if (!NAME_RE.test(name)) throw new Error('not a part\'s name'); if (body.length > STORE.maxPart) throw new Error('larger than a part may be');
      const r = await call('PUT', name, body);
      if (r.word === 'exists' || r.status === 0) { // perhaps an upload whose answer was lost: is it there, and is it this one?
        const h = await call('HEAD', name); if (h.word === 'ok') { if (h.headers.get('x-sim-sha256') === sha(body)) return 'there'; throw new Error(`${name}: the store holds another part of this name`); }
      }
      await must(r); return 'stored';
    },
    async get(name) { const r = await must(call('GET', name)); if (sha(r.body) !== r.headers.get('x-sim-sha256')) throw new Error(`${name}: arrived damaged`); return r.body; },
  };
}
const parts = (d) => fs.readdirSync(d).filter((n) => NAME_RE.test(n)).sort();
export async function push(c, dir, log = console.log) {
  const have = new Map((await c.list()).parts.map((p) => [p.name, p])); let n = 0;
  for (const p of parts(dir)) {
    const body = fs.readFileSync(path.join(dir, p)), h = have.get(p);
    if (h) { if (h.sha256 !== sha(body) || h.size !== body.length) throw new Error(`${p}: the store holds another part of this name`); continue; }
    log(`${p}: ${(body.length / 1e6).toFixed(1)} MB ${await c.put(p, body)}`); n++;
  }
  const l = await c.list(), ok = parts(dir).every((p) => l.parts.some((x) => x.name === p && x.sha256 === sha(fs.readFileSync(path.join(dir, p)))));
  log(`${n} parts sent; the store holds ${l.parts.length}, ${(l.used / 1e6).toFixed(0)} MB of ${(l.cap / 1e6).toFixed(0)}; every part here is there with its hash: ${ok ? 'yes' : 'NO'}`); return { sent: n, ok };
}
export async function pull(c, dir, { only = null, log = console.log } = {}) {
  fs.mkdirSync(dir, { recursive: true }); let n = 0;
  for (const p of (await c.list()).parts.filter((x) => NAME_RE.test(x.name) && (!only || x.name.startsWith(only)))) {
    const f = path.join(dir, p.name); if (fs.existsSync(f) && sha(fs.readFileSync(f)) === p.sha256) continue;
    const b = await c.get(p.name); if (sha(b) !== p.sha256) throw new Error(`${p.name}: not what the list says`); fs.writeFileSync(f + '.tmp', b); fs.renameSync(f + '.tmp', f); n++; log(`${p.name}: ${(b.length / 1e6).toFixed(1)} MB`);
  }
  log(`${n} parts fetched`); return n;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2], arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
  try {
    if (what === 'keygen') { const k = keygen(); console.log(`${k.made ? 'a new key was made' : 'the key is there already'}; its public half, for worker/sim-store.pub:\n${publicOf(k.key)}`); }
    else {
      const c = client({ url: process.env.SIM_STORE_URL, key: readKey() }), dir = arg('parts'); if (what !== 'list' && !dir) throw new Error('--parts is needed');
      if (what === 'list') { const l = await c.list(); for (const p of l.parts) console.log(`${p.name}  ${(p.size / 1e6).toFixed(1)} MB  ${p.sha256}`); console.log(`${l.parts.length} parts, ${(l.used / 1e6).toFixed(0)} MB of ${(l.cap / 1e6).toFixed(0)}`); }
      else if (what === 'push') process.exitCode = (await push(c, dir)).ok ? 0 : 1;
      else if (what === 'pull') await pull(c, dir, { only: arg('only') });
      else throw new Error('keygen, list, push or pull');
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
