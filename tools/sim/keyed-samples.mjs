// The Base swap samples the free node was too slow for, read once through the project's Infura key in a hand-started job
// (.github/workflows/sim-samples.yml); beside it, one request at a time, the same free node as the container uses.
//   node tools/sim/keyed-samples.mjs read                 in the job: reads, makes a part, puts it into the simulator's store
//   node tools/sim/keyed-samples.mjs take --parts DIR --data SIM_DATA    here: first compares what both have, then keeps the rest
// A sample is what discover.mjs makes of the same 100 blocks: the same fold, nothing else kept. An answer that may be cut off
// (10,000 logs, the provider's most) is read again in halves; an empty one is not read, never "no swaps".
// Limits: 1,000,000 credits in all (the plan has 3,000,000 a day, the scanner may use 1,200,000), so MAX_CREDITS a run; at most five
// at a time and under the plan's 500 credits a second; a refusal makes everybody wait. The key is joined to the address in the
// request alone; no error of a request is printed or passed on, only its status. The log has counts only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { CHAINS, blockAtTime } from '../../lib/chains.mjs';
import { PROVIDERS } from '../../lib/keyrpc.mjs';
import { SWAP_TOPICS } from '../../lib/swaps.mjs';
import { resolveCreds } from '../../lib/r2.mjs';
import { NAME_RE, STORE } from '../../worker/sim-store.mjs';
import { SAMPLE, foldSample, readGz, writeGz } from './discover.mjs';
import { FIRST, HOUR, PILOT, assertOpen } from './period.mjs';

export const COST = 255, MAX_CREDITS = 900_000, BUCKET = 'assim-ls-sim', MOST = 10_000, STEP = SAMPLE.everyH.base * HOUR;
const pause = (ms) => new Promise((r) => setTimeout(r, ms)), hx = (n) => '0x' + n.toString(16), TOPICS = [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3, SWAP_TOPICS.v4]];

// The sample times: `count` from `first` on, and `check` more spread over the months the container has read itself.
export function times({ first = FIRST, until = Infinity, count = 0, check = 0 }) {
  const out = []; for (let t = FIRST; t < Math.min(until, PILOT.to) && out.length < count; t += STEP) if (t >= first) out.push(assertOpen(t));
  const a = Date.UTC(2026, 6, 1) / 1000, n = Math.floor((PILOT.to - a) / STEP), twice = []; for (let i = 0; i < check; i++) twice.push(a + Math.floor(((i + 0.5) * n) / check) * STEP);
  return { out, twice };
}
// One sample through `ask(from, to)` → { logs } | { big } | { no: status }. parts: how many pieces to begin with.
export async function sample(t, ask, { parts = 1 } = {}) {
  const b = blockAtTime(CHAINS.base, assertOpen(t)), a = b - SAMPLE.blocks + 1, all = [];
  async function read(x, y) {
    const r = await ask(x, y);
    if (r.big || (r.logs && r.logs.length >= MOST)) { if (y - x < 2) return false; const m = (x + y) >> 1; return (await read(x, m)) && read(m + 1, y); }
    if (!r.logs) return false;
    if (r.logs.some((l) => { const n = parseInt(l.blockNumber, 16); return !(n >= x && n <= y); })) return false; // not the blocks asked for
    all.push(...r.logs); return true;
  }
  const step = Math.ceil(SAMPLE.blocks / parts); for (let x = a; x <= b; x += step) if (!(await read(x, Math.min(b, x + step - 1)))) return null;
  return all.length ? { t, block: b, logs: all.length, pools: foldSample(all) } : null;
}
// One node: `most` requests at a time, `gap` ms apart, everybody waiting after a refusal; stops at its credit limit or the deadline.
export function node(url, { most, gap, rest = 2000, cost = 0, max = Infinity, deadline = Infinity, fetchFn = fetch, wait = pause, now = Date.now, tries = 8 }) {
  const s = { requests: 0, credits: 0, busy: 0, failed: 0, big: 0, off: null }; let next = 0, flying = 0, slow = gap;
  async function ask(from, to) {
    for (let i = 0; i < tries && !s.off; i++) {
      while (flying >= most || now() < next) await wait(Math.max(5, Math.min(250, next - now())));
      if (now() > deadline) { s.off = 'time'; break; } if (s.credits + cost > max) { s.off = 'credits'; break; }
      flying++; next = now() + slow; s.requests++; s.credits += cost; let status = 0, j = null;
      try { const r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ topics: TOPICS, fromBlock: hx(from), toBlock: hx(to) }] }), signal: AbortSignal.timeout(40_000) }); status = r.status; j = await r.json(); } catch { j = null; } finally { flying--; } // the request's own error may hold the address: dropped here
      if (Array.isArray(j?.result)) { slow = Math.max(gap, slow * 0.97); return { logs: j.result }; }
      const code = j?.error?.code, text = String(j?.error?.message || '');
      if (code === -32005 && /10,?000|more than|limit exceeded.*range|response size/i.test(text) && status !== 429) { s.big++; return { big: true }; }
      if (status === 401 || status === 403 || status === 402) { s.off = 'refused ' + status; break; }
      if (status === 429 || code === -32005 || code === 15) { s.busy++; slow = Math.min(5000, slow * 1.3); next = Math.max(next, now() + rest); i -= 0.5; } else { s.failed++; await wait(500 * 2 ** Math.min(4, i)); }
    }
    return { no: true };
  }
  return { ask, s };
}
export async function readAll({ list, keyed, free, log = () => {} }) {
  const got = new Map(); let i = 0, k = list.length - 1, heavy = 1;
  const lane = async (n, take) => { for (;;) { const t = take(); if (t == null || n.s.off) return; const x = await sample(t, n.ask, { parts: n === keyed ? heavy : 1 }); if (x) { got.set(t, x); if (n === keyed) heavy = Math.max(1, Math.ceil(x.logs / 7000)); if (got.size % 200 === 0) log(`${got.size} of ${list.length} samples read`); } } };
  const up = () => (i <= k ? list[i++] : null), down = () => (k >= i ? list[k--] : null); // the key from one end, the free node from the other: never the same sample
  await Promise.all([...Array.from({ length: 5 }, () => lane(keyed, up)), ...(free ? [lane(free, down)] : [])]);
  return got;
}

// ---- the part: a small SQLite file, gzipped, as the store wants them --------------------------------------------------
export async function pack(samples, file) {
  const { DatabaseSync } = await import('node:sqlite'); fs.rmSync(file, { force: true }); const d = new DatabaseSync(file);
  d.exec('CREATE TABLE sample (chain TEXT, t INTEGER, body TEXT, PRIMARY KEY (chain, t)) WITHOUT ROWID; BEGIN'); const q = d.prepare("INSERT INTO sample VALUES ('base', ?, ?)");
  for (const x of samples) q.run(x.t, JSON.stringify(x)); d.exec('COMMIT'); d.close(); const b = zlib.gzipSync(fs.readFileSync(file)); fs.rmSync(file); return b;
}
export async function unpack(gz, file) { const { DatabaseSync } = await import('node:sqlite'); fs.writeFileSync(file, zlib.gunzipSync(gz)); const d = new DatabaseSync(file), r = d.prepare("SELECT t, body FROM sample WHERE chain = 'base' ORDER BY t").all().map((x) => JSON.parse(x.body)); d.close(); fs.rmSync(file); return r; }

const h = (k, s) => crypto.createHmac('sha256', k).update(s).digest(), sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
// One signed upload (AWS signature v4, region auto): a part that exists is not replaced; its hash travels with it.
export async function put(name, body, creds, { fetchFn = fetch, now = new Date() } = {}) {
  if (!NAME_RE.test(name)) throw new Error('not a part\'s name'); if (body.length > STORE.maxPart) throw new Error('larger than a part may be');
  const url = new URL(`${creds.endpoint}/${BUCKET}/parts/${name}`), date = now.toISOString().replace(/[-:]|\.\d{3}/g, ''), day = date.slice(0, 8), hash = sha(body), scope = `${day}/auto/s3/aws4_request`;
  const H = { 'content-type': 'application/gzip', host: url.host, 'if-none-match': '*', 'x-amz-content-sha256': hash, 'x-amz-date': date, 'x-amz-meta-sha256': hash }, names = Object.keys(H).sort(), signedNames = names.join(';');
  const req = ['PUT', url.pathname, '', ...names.map((k) => `${k}:${H[k]}`), '', signedNames, hash].join('\n'), text = ['AWS4-HMAC-SHA256', date, scope, sha(req)].join('\n'), key = ['auto', 's3', 'aws4_request'].reduce((k, s) => h(k, s), h('AWS4' + creds.secretAccessKey, day));
  const { host, ...send } = H; let status = 0; try { status = (await fetchFn(url, { method: 'PUT', body, headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedNames}, Signature=${crypto.createHmac('sha256', key).update(text).digest('hex')}` }, signal: AbortSignal.timeout(120_000) })).status; } catch { status = 0; }
  return status;
}

async function read(env = process.env, say = (s) => console.log(`sim-samples: ${s}`)) {
  const num = (k, d) => { const x = Number(env[k] || d); if (!Number.isInteger(x) || x < 0) throw new Error('input'); return x; }, P = PROVIDERS.infura, key = env.INFURA_KEY || '';
  if (!/^[0-9a-f]{32}$/i.test(key) || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) { say('secrets present: no'); return 1; }
  const { out, twice } = times({ first: num('FIRST_T', FIRST), until: num('UNTIL_T', PILOT.to), count: num('COUNT', 0), check: num('CHECK', 20) }), n0 = num('PART', 1), day = new Date().toISOString().slice(0, 10).replace(/-/g, ''), deadline = Date.now() + num('SECONDS', 600) * 1000;
  const creds = await resolveCreds({ CF_ACCOUNT_ID: env.CF_ACCOUNT_ID, CF_API_TOKEN: env.CF_API_TOKEN, GITHUB_ACTIONS: env.GITHUB_ACTIONS }).catch(() => null); if (!creds) { say('store credentials: no'); return 1; } // before a credit is spent
  say(`to read: ${out.length} samples and ${twice.length} again as a check; at most ${MAX_CREDITS} credits`);
  const keyed = node(`https://${P.hosts.base}${P.path}${key}`, { most: 5, gap: 540, cost: COST, max: MAX_CREDITS, deadline }), free = out.length > 100 ? node('https://base.drpc.org', { most: 1, gap: 1300, rest: 12_000, deadline }) : null;
  const got = await readAll({ list: [...twice, ...out], keyed, free, log: say }), line = (x) => `${x.requests} requests, ${x.credits} credits, busy ${x.busy}, failed ${x.failed}, halved ${x.big}${x.off ? ', stopped: ' + x.off : ''}`;
  say(`read ${got.size} of ${out.length + twice.length}; keyed node: ${line(keyed.s)}${free ? `; free node: ${line(free.s)}` : ''}`);
  const all = [...got.values()].sort((a, b) => a.t - b.t); let ok = all.length > 0;
  for (let i = 0, p = n0; i < all.length; i += 700, p++) { const name = `run-samples-${day}-${String(p).padStart(2, '0')}.sqlite.gz`, body = await pack(all.slice(i, i + 700), 'part.sqlite'), status = await put(name, body, creds); say(`${name}: ${Math.min(700, all.length - i)} samples, ${(body.length / 1e6).toFixed(1)} MB, store answered ${status}`); ok &&= status === 200; }
  return ok ? 0 : 1;
}
// Here: the parts against what the container read itself (they must be the same to the last figure), then what is still missing.
export async function take(parts, dir, { log = console.log } = {}) {
  let same = 0, other = 0, kept = 0; const fresh = [];
  for (const f of fs.readdirSync(parts).filter((x) => /^run-samples-/.test(x) && x.endsWith('.gz')).sort()) for (const x of await unpack(fs.readFileSync(path.join(parts, f)), path.join(parts, 'tmp.sqlite'))) {
    const g = path.join(dir, 'discover', 'base', `${x.t}.json.gz`); assertOpen(x.t);
    if (!fs.existsSync(g)) { fresh.push([g, x]); continue; } if (JSON.stringify(sorted(readGz(g))) === JSON.stringify(sorted(x))) same++; else other++;
  }
  log(`${same} samples the same as read here, ${other} different, ${fresh.length} new`); if (other || same < 15) { log('nothing taken'); return { same, other, kept }; }
  for (const [g, x] of fresh) if (!fs.existsSync(g)) { writeGz(g, x); kept++; } log(`${kept} taken`); return { same, other, kept };
}
const sorted = (x) => ({ t: x.t, block: x.block, logs: x.logs, pools: Object.fromEntries(Object.entries(x.pools).sort((a, b) => (a[0] < b[0] ? -1 : 1))) });
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
  if (process.argv[2] === 'read') read().then((x) => process.exit(x), () => { console.log('sim-samples: stopped by an error'); process.exit(1); });
  else if (process.argv[2] === 'take') await take(path.resolve(arg('parts')), path.resolve(arg('data')));
}
