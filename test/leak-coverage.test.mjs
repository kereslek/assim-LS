// The leak check searches for every secret the workflows use: a new secret without its line in leak.yml fails here.
import './gitenv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildNeedles, hits } from '../scripts/leak-check.mjs';

const DIR = new URL('../.github/workflows/', import.meta.url);
const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(new URL(f, DIR), 'utf8')]);
const used = (texts) => new Set(texts.flatMap((t) => (t.match(/\$\{\{.*?\}\}/gs) || []).flatMap((x) => [...x.matchAll(/\bsecrets(?:\.|\[\s*['"])([A-Za-z0-9_]+)/g)]).map((m) => m[1].toUpperCase())).filter((n) => n !== 'GITHUB_TOKEN'));
const covered = (leak) => new Set([...leak.matchAll(/^\s+(?:LEAK_SECRET_)?([A-Z0-9_]+): \$\{\{ secrets\.([A-Z0-9_]+) \}\}/gm)].filter((m) => m[1] === m[2] && (m[0].includes('LEAK_SECRET_') || m[1] === 'LOCK_PASSPHRASE')).map((m) => m[1]));
const missing = (texts, leak) => [...used(texts)].filter((n) => !covered(leak).has(n)).sort();
const leakYml = files.find(([f]) => f === 'leak.yml')[1];

test('every secret a workflow uses is searched for', () => {
  const texts = files.map(([, t]) => t);
  assert.ok(used(texts).size >= 12, 'the secrets were read from the workflows');
  assert.deepEqual(missing(texts, leakYml), []);
});

test('planted faults: a removed line and a new secret are both caught', () => {
  const texts = files.map(([, t]) => t);
  for (const n of used(texts)) {
    if (n === 'LOCK_PASSPHRASE') continue;
    const cut = leakYml.split('\n').filter((l) => !l.includes(`LEAK_SECRET_${n}:`)).join('\n');
    assert.deepEqual(missing([...texts, `x: \${{ secrets.${n} }}`], cut), [n]);
  }
  assert.deepEqual(missing([...texts, "x: ${{ secrets['PLANTED_NEW'] }}"], leakYml), ['PLANTED_NEW']);
});

test('a planted value of each covered secret is found, and nothing in a clean text', () => {
  const names = [...covered(leakYml)];
  const secrets = Object.fromEntries(names.map((n, i) => [n, `Planted-${i}-value-for-test`]));
  const { needles, counts } = buildNeedles({ secrets });
  assert.equal(counts.secrets, names.length);
  for (const v of Object.values(secrets)) assert.equal(hits(Buffer.from(`before ${v} after`), needles), 1);
  assert.equal(hits(Buffer.from('nothing to see here'), needles), 0);
});
