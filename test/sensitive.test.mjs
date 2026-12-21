// Owner-sensitive terms guard (lib/sensitive.mjs, scripts/sensitive-check.mjs): the list is kept only as salted hashes;
// planted terms must be found in every form a file can name them (a word, upper case, camelCase, a 0x address or pool id,
// its shortened 8-digit form, a bare or topic-padded address), near misses must not be, the sealed data is skipped, and
// the working tree itself is clean. Made-up terms here (TOKX, the 0xabcd… values), with a test salt of their own.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SALT, SENSITIVE, SKIP, candidates, countHits, hashesFor, termHash } from '../lib/sensitive.mjs';
import { scanTree } from '../scripts/sensitive-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSALT = 'test-salt-made-up';
const ADDR = '0xabcd1234ef56789012345678901234567890abcd';
const PID = '0x9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0';
const HASHES = [...hashesFor('tokx', TSALT), ...hashesFor(ADDR, TSALT), ...hashesFor(PID, TSALT)];
const hit = (s) => countHits(s, { hashes: HASHES, salt: TSALT });

test('the real list: salted hashes only, the shape the scanner looks up', () => {
  assert.ok(SENSITIVE.length >= 3, 'the owner-sensitive list is not empty');
  assert.ok(SENSITIVE.every((h) => /^[0-9a-f]{64}$/.test(h)), 'each entry a SHA-256 hex digest');
  assert.equal(new Set(SENSITIVE).size, SENSITIVE.length, 'no entry twice');
  assert.ok(/^[0-9a-f]{32}$/.test(SALT), 'a salt of its own');
  assert.equal(termHash('TOKX', TSALT), termHash('tokx', TSALT), 'terms fold to lower case');
  assert.notEqual(termHash('tokx', TSALT), termHash('tokx', SALT), 'the salt changes every hash');
  assert.equal(hashesFor(ADDR, TSALT).length, 2, 'a 0x term stores its 8-digit prefix too');
  assert.ok(!SENSITIVE.some((h) => HASHES.includes(h)), 'the test terms are not on the real list');
});

test('planted terms are found in every form a file can name them', () => {
  const forms = [
    'pool ETH/TOKX 1% v4', 'TOKX/WETH', 'the tokx-like case', 'const ethTokx = 1', 'x_TOKX_y', '"TOKX per ETH"',
    `pool ${ADDR} on chain`, `pool ${ADDR.toUpperCase().replace('0X', '0x')}`, 'the pool starting 0xabcd1234…', 'address/0xABCD1234ef',
    `topic 0x000000000000000000000000${ADDR.slice(2)}`, `bare ${ADDR.slice(2)}`,
    `id ${PID}`, `id ${PID.slice(2)}`, 'the v4 id 0x9f8e7d6c…',
  ];
  for (const f of forms) assert.ok(hit(f) >= 1, `found: ${f}`);
});

test('near misses are not hits', () => {
  for (const f of ['TOKXS', 'mytokx', 'tok x', 'TOK/X', '0xabcd123', '0xabcd1235ef', 'abcd1234ef567890', '0x9f8e7d6d', 'nothing here at all'])
    assert.equal(hit(f), 0, `not a hit: ${f}`);
  assert.ok(candidates('ethTokx').has('tokx') && candidates('ethTokx').has('ethtokx'));
});

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-sens-'));
  const g = (...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); return r.stdout; };
  g('init', '-q', '-b', 'main');
  const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); g('add', f); };
  return { dir, g, write };
}

test('the tree scan: a planted file fails, the clean tree passes, the sealed data is skipped', () => {
  const r = repo();
  r.write('README.md', 'public text only\n');
  r.write('lib/a.mjs', '// a thin 1% pool on a made-up pair\nexport const x = 1;\n');
  r.write('lock/config.sealed.json', '{"lock":1,"ct":"+tokx/"}\n'); // ciphertext: never read as words
  const scan = () => scanTree(r.dir, { hashes: HASHES, salt: TSALT });
  let s = scan();
  assert.deepEqual(s.found, [], 'the clean tree passes');
  assert.equal(s.skipped, 1, 'the sealed file is skipped');
  assert.equal(s.files, 2);
  r.write('docs/notes.md', `the pool ${PID} and the TOKX/WETH 1% pool\n`);
  r.write('test/x.test.mjs', `const p = '${ADDR.slice(0, 10)}…';\n`);
  s = scan();
  assert.deepEqual(s.found.map((x) => x.file).sort(), ['docs/notes.md', 'test/x.test.mjs'], 'each planted file is named');
  assert.equal(s.found.find((x) => x.file === 'docs/notes.md').hits, 3, 'pool id, its prefix and the ticker');
  fs.rmSync(path.join(r.dir, 'docs/notes.md'));
  s = scan(); // tracked but gone from the working tree: not read
  assert.deepEqual(s.found.map((x) => x.file), ['test/x.test.mjs']);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test('the skip list covers only the sealed data files', () => {
  for (const f of ['lock/lock.json', 'lock/inbox.json', 'out/live.json', 'x/relay-log.json', 'ab-main.json', 'lock-old.json']) assert.ok(SKIP.some((re) => re.test(f)), f);
  for (const f of ['lib/a.mjs', 'docs/DATA.md', 'site/app/index.html', 'scripts/locker.mjs', 'test/fixtures.json']) assert.ok(!SKIP.some((re) => re.test(f)), f);
});

// A real-term plant with no term written here: a file as it stood before the owner-sensitive pool names were taken out
// (commit e5ce336, the probe's defaults) must fail the real list. Needs that commit (a full clone: the leak workflow's).
const OLD = 'e5ce33662b58d840ceae2ce900716d7af8768d01:scripts/aprcheck.mjs';
const old = spawnSync('git', ['show', OLD], { cwd: ROOT, maxBuffer: 2 ** 26 });
test('the real list catches the names in a file from before the clean-up', { skip: old.status !== 0 && 'the old commit is not in this clone' }, () => {
  assert.ok(countHits(old.stdout.toString('latin1')) >= 1, 'the old probe defaults hit the real list');
  const r = repo();
  r.write('scripts/old.mjs', old.stdout);
  assert.equal(scanTree(r.dir).found.length, 1, 'planted in a tree, the file is named');
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test('this working tree names no owner-sensitive term', () => {
  const s = scanTree(ROOT);
  assert.ok(s.files > 100, `files checked: ${s.files}`);
  assert.deepEqual(s.found, [], `files with an owner-sensitive term: ${s.found.map((x) => `${x.file} (${x.hits})`).join(', ')}`);
});
