// Owner-sensitive terms guard: no tracked file may name a term that would single out what matters to the owner (a pool's
// ticker, address or id). The list itself is never in the repo in plain text: only salted SHA-256 hashes of each term,
// lower case, are kept here, and every word and hex token of every file is hashed the same way and looked up.
//   - words: runs of letters and digits, lower-cased, also split at camelCase boundaries ("ethTokx" → eth, tokx);
//   - hex: a 0x token whole and its first 8 hex digits (a shortened "0x1234abcd…" mention), a bare 40- or 64-digit hex run
//     as 0x…, and a 64-digit word with 24 leading zeros (an address padded as a topic) as its 40-digit address.
// A salt keeps the hashes from matching any other list's, but a short term (a ticker) can still be guessed by hashing
// every candidate: this hides the list from reading and grepping, not from a determined search.
// Add a term: node scripts/sensitive-check.mjs --hash <term>, and append the printed hash (for a 0x term also its
// 8-digit prefix's, which the same command prints) to SENSITIVE below. Never write the term itself anywhere in the repo.
import crypto from 'node:crypto';

export const SALT = 'd5a9e6fe6378dcbf6fe350cac7fb3064';
export const SENSITIVE = [
  '5a56ed7d8f984b6e0728f5a7d10c6251fa317a46dbca2f0f7027a902248b957d',
  'dcbc03889d3ac2df0f59b2118346dfa320737d089a75d6dc472e528e9814b6b9',
  '27d46e037f2c42bfb59860222031e1c6328b379fed363cde39482a5702c8532e',
  'ec02a4e9f6dce201b0348aab71fe2794ac02203be315a38c5e05b937504d7edd',
  'f0d455a73133929b9d3efb37eb262894fff396f6a78a4db60b50d781a5077b1e',
];

export const termHash = (term, salt = SALT) => crypto.createHash('sha256').update(`${salt}:${String(term).toLowerCase()}`).digest('hex');
// the hashes to store for a term: the term's own, and for a 0x term its 8-digit prefix's too
export const hashesFor = (term, salt = SALT) => {
  const t = String(term).toLowerCase();
  return /^0x[0-9a-f]{9,}$/.test(t) ? [termHash(t, salt), termHash(t.slice(0, 10), salt)] : [termHash(t, salt)];
};

// The candidate forms of one text's tokens (a Set, so each is hashed once).
export function candidates(text, into = new Set()) {
  const s = String(text);
  for (const m of s.matchAll(/[A-Za-z0-9]+/g)) {
    const w = m[0], lw = w.toLowerCase();
    into.add(lw);
    if (/[a-z][A-Z]/.test(w)) for (const p of w.split(/(?<=[a-z0-9])(?=[A-Z])/)) into.add(p.toLowerCase());
    let hex = null;
    if (/^0x[0-9a-f]+$/.test(lw)) hex = lw.slice(2);
    else if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(lw)) hex = lw;
    if (hex == null) continue;
    into.add('0x' + hex);
    if (hex.length >= 8) into.add('0x' + hex.slice(0, 8));
    if (hex.length === 64 && hex.startsWith('0'.repeat(24))) { into.add('0x' + hex.slice(24)); into.add('0x' + hex.slice(24, 32)); }
  }
  return into;
}

// How many of a text's candidate tokens hash to a listed term (0: clean).
export function countHits(text, { hashes = SENSITIVE, salt = SALT } = {}) {
  const want = new Set(hashes);
  let n = 0;
  for (const c of candidates(text)) if (want.has(termHash(c, salt))) n++;
  return n;
}

// Files never scanned: the sealed (encrypted) data, whose ciphertext is no one's words and must not be opened as data.
export const SKIP = [/^lock\//, /(^|\/)(config|inbox|guests|owner|history|live|snapshots|relay-log)\.json$/, /(^|\/)lock[^/]*\.json$/, /-main\.json$/];
