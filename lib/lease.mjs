// The GitHub loop's part in the primary lease, and the live mirror push (docs/DATA.md "Primary lease and live data mirror").
// The server is the primary; the GitHub loop is the standby that must keep working when Cloudflare is down:
//   - before the first pass of a run (before the restore, the keys step and the token sync) and before each pass: take, then
//     renew, as 'github' for 40 minutes; while it holds, a renew every 10 minutes in the background covers a long pass;
//   - the server holds it → stop green: "server is primary: yes", no pass, nothing published, no successor;
//   - the server is ready (ready_server_ms within 15 minutes) and this run has done a pass → release, stop green: "handed back";
//   - a background renew finds the server holding it → that pass is not published, and the run stops as above;
//   - anything unread (no LIVE_API, no key, the Worker down or odd) → the loop runs exactly as before (fail open).
// After each publish, the new data commit's blobs are PUT to /live/<name> (only those whose blob changed; best-effort).
// Public lines only: yes/no, counts and fixed words; never a key, a body or the Worker's text.
import { spawnSync } from 'node:child_process';
import { LIVE_NAMES } from './livesig.mjs';

export const GITHUB_TTL_MIN = 40;
export const HEARTBEAT_MS = 10 * 60e3;
export const READY_MS = 15 * 60e3;
export const STANDBY = 'out/loop/standby';

// What the GitHub loop does with a lease answer (lib/livesig.mjs liveClient().lease): 'run', 'server' (stop: the server holds
// it), 'handback' (release and stop: the server is ready and this run has done a pass) or 'unread' (run as before).
export function leaseDecision(L, { passesDone = 0 } = {}) {
  if (!L || typeof L !== 'object' || typeof L.ok !== 'boolean' || typeof L.holder !== 'string' || !Number.isFinite(L.now)) return 'unread';
  if (L.ok && L.holder === 'github') {
    const ready = Number.isFinite(L.ready_server_ms) && L.ready_server_ms > 0 && L.now - L.ready_server_ms <= READY_MS;
    return ready && passesDone >= 1 ? 'handback' : 'run';
  }
  if (!L.ok && L.holder === 'server' && L.live === true) return 'server';
  return 'unread';
}
// The GitHub watchdog's reading of a peek: is a live lease the server's?
export const serverPrimary = (L) => !!L && typeof L === 'object' && L.holder === 'server' && L.live === true;

const realEvery = (fn, ms) => { const h = setInterval(fn, ms); h.unref?.(); return () => clearInterval(h); };
export const gitRunner = (repo = '.') => (args, { buffer = false } = {}) => {
  const r = spawnSync('git', args, { cwd: repo, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 1 << 28, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 ? r.stdout : null;
};

// Mirror a data commit (or any tree-ish: the data branch) to /live: each file of the allowlist whose blob changed since the
// last push of this process (pushed: Map name → blob), and status.json removed there when the commit has none.
// Returns { sent, same, older, failed, unread }.
export async function pushTree({ client, git, ref, pushed = new Map() }) {
  const out = { sent: 0, same: 0, older: 0, failed: 0, unread: false };
  const ls = typeof ref === 'string' && /^[\w./-]{1,200}$/.test(ref) ? git(['ls-tree', '-z', ref]) : null;
  if (ls == null) { out.unread = true; return out; }
  const entries = new Map();
  for (const ent of String(ls).split('\0').filter(Boolean)) {
    const [meta, name] = ent.split('\t');
    const [, type, blob] = meta.split(' ');
    if (type === 'blob' && LIVE_NAMES.includes(name)) entries.set(name, blob);
  }
  if (!entries.size) { out.unread = true; return out; }
  for (const [name, blob] of entries) {
    if (pushed.get(name) === blob) { out.same++; continue; }
    const body = git(['cat-file', 'blob', blob], { buffer: true });
    if (body == null) { out.failed++; continue; }
    const r = await client.put(name, body);
    if (r.ok) { if (r.json?.same) out.same++; else out.sent++; pushed.set(name, blob); }
    else if (r.status === 409) { out.older++; pushed.set(name, blob); } // the mirror holds a newer copy (the newest wins)
    else out.failed++;
  }
  if (!entries.has('status.json') && pushed.get('status.json') !== null) {
    const r = await client.del('status.json');
    if (r.ok) pushed.set('status.json', null); else out.failed++;
  }
  return out;
}
export const mirrorLine = (c) => (c.unread ? 'live mirror: the data commit was not read (nothing sent)' : `live mirror: ${c.sent} sent, ${c.same} unchanged, ${c.older} older, ${c.failed} failed`);

// The GitHub loop's keeper. client: liveClient(..) or null (no LIVE_API or no key: the lease is unread, nothing mirrored).
// standby(value): writes out/loop/standby ('yes' when the run stops for the server). every(fn, ms) → cancel: the heartbeat.
export function leaseKeeper({ client, say = () => {}, git = gitRunner('.'), standby = () => {}, every = realEvery, ttlMin = GITHUB_TTL_MIN, heartbeatMs = HEARTBEAT_MS } = {}) {
  const k = { stop: null, lost: false, state: null, pushes: 0, sentTotal: 0, failedTotal: 0, pending: Promise.resolve(), pushed: new Map() };
  let cancel = null, beating = false;
  const tell = (state, line) => { if (k.state !== state) say(line); k.state = state; };
  const quiet = () => { if (cancel) { cancel(); cancel = null; } };
  const beat = () => {
    if (cancel || !client) return;
    cancel = every(async () => {
      if (beating) return;
      beating = true;
      try { const r = await client.lease('renew', 'github', ttlMin); if (leaseDecision(r) === 'server') k.lost = true; } catch { /* the next check reads it again */ } finally { beating = false; }
    }, heartbeatMs);
  };
  const halt = (why, line) => { quiet(); k.stop = why; try { standby('yes'); } catch { /* the workflow then publishes as before */ } say(line); return 'stop'; };
  // 'run' or 'stop' (k.stop: 'server' | 'handback')
  k.before = async ({ passesDone = 0 } = {}) => {
    try { await k.pending; } catch { /* a push never stops a pass */ }
    if (!client) { tell('off', 'lease: unread (no LIVE_API or no write key); the loop runs as before'); return 'run'; }
    if (k.lost) return halt('server', 'lease: taken by the server during the last pass (not published); server is primary: yes');
    let L = null;
    try { L = await client.lease(passesDone > 0 ? 'renew' : 'take', 'github', ttlMin); } catch { L = null; }
    const d = leaseDecision(L, { passesDone });
    if (d === 'server') return halt('server', 'lease: held by the server; server is primary: yes (no pass)');
    if (d === 'handback') {
      let r = null;
      try { r = await client.lease('release', 'github'); } catch { r = null; }
      return halt('handback', `lease: the server is ready; released: ${r?.ok ? 'yes' : 'no (it ends by itself within 40 min)'}; handed back to the server`);
    }
    if (d === 'unread') { tell('unread', 'lease: unread (the Worker did not answer); the loop runs as before'); return 'run'; }
    tell('held', `lease: held by the GitHub loop (${ttlMin} min, renewed before each pass and every ${Math.round(heartbeatMs / 60e3)} min)`);
    beat();
    return 'run';
  };
  // after a publish: mirror its commit (queued; awaited before the next pass and at the end)
  k.mirror = (commit) => {
    if (!client || !commit) return;
    k.pending = k.pending.then(async () => {
      let c;
      try { c = await pushTree({ client, git, ref: commit, pushed: k.pushed }); } catch { c = { sent: 0, same: 0, older: 0, failed: 1, unread: false }; }
      k.pushes++; k.sentTotal += c.sent; k.failedTotal += c.failed;
      if (k.pushes === 1 || c.failed || c.unread) say(mirrorLine(c));
    }, () => {});
  };
  k.end = async () => {
    quiet();
    try { await k.pending; } catch { /* best-effort */ }
    if (client && k.pushes) say(`live mirror this run: ${k.pushes} pushes, ${k.sentTotal} files sent, ${k.failedTotal} failed`);
  };
  return k;
}
