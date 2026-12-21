// Owner-sensitive terms guard (lib/sensitive.mjs): every tracked file of the working tree (outside .git and the sealed
// data) is checked for a term whose salted hash is on the list. Prints the files with a hit and their counts, never the
// term or the line; fails on any hit.
//   node scripts/sensitive-check.mjs [repo]      check the tree
//   node scripts/sensitive-check.mjs --hash TERM  print the hashes to add for a new term (keep the term out of the repo)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { SENSITIVE, SALT, SKIP, countHits, hashesFor } from '../lib/sensitive.mjs';

export function trackedFiles(repo) {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: repo, maxBuffer: 2 ** 28 });
  if (r.status !== 0) throw new Error('unread: git ls-files failed');
  return r.stdout.toString('utf8').split('\0').filter(Boolean);
}

// → { files (scanned), skipped, found: [{ file, hits }] }
export function scanTree(repo = '.', { hashes = SENSITIVE, salt = SALT } = {}) {
  const found = [];
  let files = 0, skipped = 0;
  for (const f of trackedFiles(repo)) {
    if (SKIP.some((re) => re.test(f))) { skipped++; continue; }
    const p = path.join(repo, f);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; } // tracked but deleted in the working tree
    if (!st.isFile()) continue;
    files++;
    const n = countHits(fs.readFileSync(p).toString('latin1'), { hashes, salt });
    if (n) found.push({ file: f, hits: n });
  }
  return { files, skipped, found };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2);
  if (a[0] === '--hash') {
    if (!a[1]) { console.log('usage: --hash TERM'); process.exit(2); }
    for (const h of hashesFor(a[1])) console.log(`  '${h}',`);
    process.exit(0);
  }
  const r = scanTree(a[0] || '.');
  console.log(`owner-sensitive terms: ${SENSITIVE.length} hashes; ${r.files} files checked, ${r.skipped} sealed files skipped; ${r.found.length ? 'FAIL' : 'PASS'}`);
  for (const x of r.found) console.log(`  ${x.file}: ${x.hits} term(s)`);
  process.exit(r.found.length ? 1 : 0);
}
