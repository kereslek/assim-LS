// Test git never reads the machine's git config (test/gitenv.mjs). The intermittent failure of 20 Dec 2026: the cloud
// session's global config signs every commit through a remote signing program, and a 503 from its signing server failed
// a throwaway repository's commit (1 local run in 4: test/offsite.test.mjs). Planted here: a global config whose signing
// always fails, as that server's 503 did. Made-up repositories only.
import { GIT_ISOLATE } from './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HELPER = path.join(ROOT, 'test', 'gitenv.mjs');

// a HOME whose global git config signs every commit with a program that always fails (the signing server's 503)
function hostileHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-hostile-git-'));
  const sign = path.join(home, 'sign.sh');
  fs.writeFileSync(sign, '#!/bin/sh\necho "signing server returned status 503" >&2\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, '.gitconfig'), `[user]\n\tname = Made Up\n\tsigningkey = ${path.join(home, 'key.pub')}\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tprogram = ${sign}\n[commit]\n\tgpgsign = true\n`);
  return home;
}
// the machine's environment as a test file inherits it, without this helper's isolation (and outside node --test's own
// child protocol): what every test file saw before
function bareEnv(home) {
  const env = { ...process.env, HOME: home };
  for (const k of [...Object.keys(GIT_ISOLATE), 'NODE_TEST_CONTEXT']) delete env[k];
  return env;
}
// a child that commits in a throwaway repository, with or without the helper imported first
const COMMIT = (withHelper) => `${withHelper ? `await import(${JSON.stringify(HELPER)});` : ''}
const { spawnSync } = await import('node:child_process'), fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-gitenv-repo-'));
const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8' });
g('init', '-q'); fs.writeFileSync(path.join(dir, 'a.txt'), 'made up\\n'); g('add', '.');
const r = g('commit', '-q', '-m', 'made up');
process.stdout.write(String(r.status) + ' ' + r.stderr.split('\\n')[0]);`;

test('the helper: a commit under a global config whose signing fails goes through; without it the same commit fails (the planted config bites)', () => {
  const home = hostileHome();
  const run = (withHelper) => spawnSync(process.execPath, ['--input-type=module', '-e', COMMIT(withHelper)], { encoding: 'utf8', env: bareEnv(home) });
  const bare = run(false);
  assert.ok(/^[1-9]\d* /.test(bare.stdout) && /failed|sign/i.test(bare.stdout), `without the helper the commit must fail here: ${bare.stdout}${bare.stderr}`);
  const ok = run(true);
  assert.equal(ok.stdout.split(' ')[0], '0', `with the helper the commit goes through: ${ok.stdout}${ok.stderr}`);
  assert.deepEqual(GIT_ISOLATE, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  assert.equal(process.env.GIT_CONFIG_GLOBAL, '/dev/null', 'importing it isolates this process and the children that inherit its env');
});

// the modules that run git themselves (scripts/ and lib/), and the loop that runs them as children
const GIT_RE = /['"`]git['"`]/;
const gitModules = () => [...['scripts', 'lib'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.mjs')).map((f) => `${d}/${f}`)).filter((f) => GIT_RE.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))), 'scripts/loop.mjs'];
const testFiles = () => fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.test.mjs'));

test('every test file that runs git, or a module that does, imports test/gitenv.mjs first; a child given the machine\'s HOME takes GIT_ISOLATE (planted fault: a file without it)', () => {
  const mods = gitModules();
  assert.ok(mods.includes('scripts/publish-data.mjs') && mods.includes('lib/guests.mjs') && mods.length >= 6, mods.join(' '));
  const names = mods.map((m) => path.basename(m, '.mjs'));
  const touches = (src) => GIT_RE.test(src) || names.some((n) => src.includes(`${n}.mjs`));
  const check = (file, src) => {
    const bad = [];
    const first = /^import [^\n]*$/m.exec(src)?.[0] ?? '';
    if (!/from '\.\/gitenv\.mjs'|^import '\.\/gitenv\.mjs'/.test(first)) bad.push(`${file}: first import is not ./gitenv.mjs`);
    src.split('\n').forEach((l, i) => { if (/HOME: process\.env\.HOME/.test(l) && !/GIT_ISOLATE/.test(l)) bad.push(`${file}:${i + 1}: a child with the machine's HOME and no GIT_ISOLATE`); });
    return bad;
  };
  const files = testFiles().filter((f) => touches(fs.readFileSync(path.join(ROOT, 'test', f), 'utf8')));
  assert.ok(files.length >= 15 && files.includes('offsite.test.mjs') && files.includes('guest-publish.test.mjs') && files.includes('gitenv.test.mjs'), files.join(' '));
  const bad = files.flatMap((f) => check(f, fs.readFileSync(path.join(ROOT, 'test', f), 'utf8')));
  assert.deepEqual(bad, []);
  // planted: the offsite tests as they were (no helper), and a child given the machine's HOME bare
  const off = fs.readFileSync(path.join(ROOT, 'test', 'offsite.test.mjs'), 'utf8').replace(/^import [^\n]*gitenv\.mjs[^\n]*\n/m, '');
  assert.equal(check('offsite (planted)', off).length, 1);
  const machineHome = ['HOME: process', 'env', 'HOME'].join('.'); // not written out: this file's own lines are checked too
  assert.equal(check('x (planted)', `import './gitenv.mjs';\nspawnSync('git', [], { env: { PATH: process.env.PATH, ${machineHome} } });\n`).length, 1);
});

test('end to end: the test file that failed (test/offsite.test.mjs, 15 commits in throwaway repositories) passes under a global config whose signing always fails', { timeout: 180e3 }, () => {
  const r = spawnSync(process.execPath, ['--test', path.join(ROOT, 'test', 'offsite.test.mjs')], { cwd: ROOT, encoding: 'utf8', env: bareEnv(hostileHome()), timeout: 170e3 });
  const fails = Number(/^# fail (\d+)/m.exec(r.stdout)?.[1]), passes = Number(/^# pass (\d+)/m.exec(r.stdout)?.[1]);
  assert.ok(passes >= 20, `ran: ${passes}\n${r.stdout.slice(-2000)}${r.stderr.slice(-1000)}`);
  assert.equal(fails, 0, (r.stdout.match(/^not ok .*$/gm) || []).join('\n'));
});
