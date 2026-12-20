// Helius probe (diag.yml part "helius"; public chain data only, no lock): does the HELIUS_KEY secret (Helius free plan, Solana;
// for the planned Solana expansion, no scanner code uses it) answer? getHealth, getSlot, getVersion, and one historical read
// (getBlockTime of a slot about 30 days back; a skipped slot is passed for the next). Prints only: the key present yes/no,
// each call ok/fail with its HTTP status and latency, the slot and the version (public), and an error's category word.
// Never the key or the URL: the key travels only in the request; every error is a category; the output is checked for the key.
import fs from 'node:fs';

const KEY = String(process.env.HELIUS_KEY ?? '').trim();
const HOST = 'mainnet.helius-rpc.com';
const out = [];
const scrub = (s) => { let t = String(s ?? '').replace(/(?:https?:\/\/)?((?:[a-z0-9-]+\.)*helius-rpc\.com)[^\s"'<>]*/gi, '$1'); if (KEY) t = t.split(KEY).join('[key]'); return t; };
const say = (m) => { const l = scrub(m); out.push(l); console.log(l); };
const finish = (code = 0) => {
  const leaked = KEY ? out.some((l) => l.includes(KEY) || /api-key=/i.test(l)) : false;
  console.log(`own output: the key or the URL in it: ${leaked ? 'YES (the probe fails)' : 'no'}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### helius\n\n```\n' + (leaked ? 'withheld' : out.join('\n')) + '\n```\n');
  process.exit(leaked ? 1 : code);
};
// an error's category: a timeout, a system code, or the first word of a message (letters only)
const word = (e) => (e?.name === 'AbortError' ? 'timeout' : typeof e?.cause?.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(e.cause.code) ? e.cause.code : (String(e?.message ?? e).match(/[A-Za-z]+/) || ['error'])[0].slice(0, 24));
process.on('unhandledRejection', (e) => { say(`error: ${word(e)}`); finish(1); });

say(`helius key: ${KEY ? 'present yes' : 'present no'}`);
if (!KEY) finish(0);
if (!/^[A-Za-z0-9_-]{8,128}$/.test(KEY)) { say('helius key: not in the form keys are issued in (letters, digits, - and _); not used'); finish(0); }

async function rpc(method, params = []) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 20000), t0 = Date.now();
  try {
    const r = await fetch(`https://${HOST}/?api-key=${KEY}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: c.signal });
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    const ms = Date.now() - t0;
    if (j && j.result !== undefined && !j.error) return { ok: true, status: r.status, ms, result: j.result };
    return { ok: false, status: r.status, ms, why: j?.error ? `code ${Number(j.error.code) || 0} ${(String(j.error.message ?? '').match(/[A-Za-z]+/) || ['error'])[0].slice(0, 24)}` : j == null ? 'not JSON' : 'no result' };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, why: word(e) };
  } finally { clearTimeout(t); }
}
const line = (name, r, extra = '') => say(`${name}: ${r.ok ? 'ok' : 'fail'} HTTP ${r.status} ${r.ms} ms${r.ok ? extra : ` (${r.why})`}`);

const h = await rpc('getHealth');
line('getHealth', h, h.ok ? ` (${String(h.result).replace(/[^A-Za-z]/g, '').slice(0, 12)})` : '');
const s = await rpc('getSlot', [{ commitment: 'finalized' }]);
const slot = s.ok && Number.isInteger(s.result) ? s.result : null;
line('getSlot', s, slot != null ? ` (slot ${slot})` : '');
const v = await rpc('getVersion');
const ver = v.ok && typeof v.result?.['solana-core'] === 'string' ? v.result['solana-core'].replace(/[^0-9A-Za-z.\-]/g, '').slice(0, 20) : null;
line('getVersion', v, ver ? ` (solana-core ${ver})` : '');
if (slot != null) {
  // a block's time, a skipped slot (no block) passed for the next, up to 10
  const timeAt = async (at0) => { let r = null, at = at0, tries = 0; for (; tries < 10; tries++, at++) { r = await rpc('getBlockTime', [at]); if (r.ok && Number.isInteger(r.result)) break; } return { r, at, tries }; };
  // the slot pace from a block 1,000,000 slots back (else 0.4 s a slot), then a slot about 30 days back
  const a = await timeAt(slot - 1_000_000), now = Math.floor(Date.now() / 1000);
  const pace = a.r?.ok && Number.isInteger(a.r.result) && now > a.r.result ? (now - a.r.result) / (slot - a.at) : 0.4;
  const back = Math.round((30 * 86400) / pace);
  const b = await timeAt(slot - back);
  const days = b.r?.ok && Number.isInteger(b.r.result) ? ((Date.now() / 1000 - b.r.result) / 86400).toFixed(1) : null;
  line(`getBlockTime (a slot ${back.toLocaleString('en-US')} back, at ${pace.toFixed(3)} s a slot)`, b.r ?? { ok: false, status: 0, ms: 0, why: 'not asked' }, days != null ? ` (slot ${b.at}, its block ${days} days old${b.tries ? `, ${b.tries} skipped slots passed` : ''})` : '');
} else say('getBlockTime: not asked (no slot)');
finish(0);
