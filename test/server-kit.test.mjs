// The server kit (tools/server/): the shell scripts pass shellcheck (or bash -n), the systemd units verify, run-loop.sh
// runs the loop exactly as loop.yml does plus the server's flags, and refuses (waits) on a bad PIN, failed unit tests,
// pinned code without the server lease, missing settings, a pause; its dry run checks and starts nothing; status.sh and
// dispatch-backup.sh read only their notes. Everything runs against a made-up repository (a local bare "origin"), a
// made-up loop.mjs and a fake GitHub API on 127.0.0.1: no network, no real secret (the scripts get made-up values and a
// clean environment). Each check also runs against a planted fault.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KIT = path.join(ROOT, 'tools', 'server');
const BRANCH = 'made-up-branch';
const TOKEN = 'made-up-token-not-a-secret';
const PASS = 'made-up passphrase, not a secret';
const has = (cmd) => spawnSync('bash', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, ...GIT_ENV } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const scripts = ['install.sh', 'run-loop.sh', 'status.sh', 'dispatch-backup.sh', 'preflight.sh', 'uninstall.sh'];

// ---- static checks ------------------------------------------------------------------------------------------------
test('the shell scripts pass shellcheck (or bash -n where shellcheck is missing); a syntax error is caught', () => {
  // warnings and errors (info-level notes differ between shellcheck versions: 0.9 here, newer on the runners)
  const lint = (file) => (has('shellcheck') ? spawnSync('shellcheck', ['--severity=warning', file], { encoding: 'utf8' }) : spawnSync('bash', ['-n', file], { encoding: 'utf8' }));
  for (const f of scripts) {
    const r = lint(path.join(KIT, f));
    assert.equal(r.status, 0, `${f}: ${r.stdout}${r.stderr}`);
    assert.match(fs.readFileSync(path.join(KIT, f), 'utf8'), /^#!\/usr\/bin\/env bash\n[\s\S]*?\nset -euo pipefail\n/, `${f}: bash with set -euo pipefail`);
  }
  // planted fault: an unclosed if
  const bad = path.join(tmp('lps-kit-lint-'), 'bad.sh');
  fs.writeFileSync(bad, '#!/usr/bin/env bash\nset -euo pipefail\nif true; then\n  echo x\n');
  assert.notEqual(lint(bad).status, 0);
  assert.notEqual(spawnSync('bash', ['-n', bad]).status, 0);
});

test('the systemd units: the loop as user assim, restarted always after 60 s, the env files, caps; systemd-analyze finds nothing', (t) => {
  const unit = fs.readFileSync(path.join(KIT, 'assim-loop.service'), 'utf8');
  for (const want of ['User=assim', 'Restart=always', 'RestartSec=60', 'EnvironmentFile=/etc/assim-ls/secrets.env', 'EnvironmentFile=/etc/assim-ls/server.env',
    'ExecStart=/opt/assim-ls/bin/run-loop.sh', 'KillMode=mixed', 'Nice=10', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'StandardOutput=journal']) {
    assert.ok(unit.split('\n').includes(want), want);
  }
  assert.match(unit, /^MemoryMax=\d+%$/m);
  assert.doesNotMatch(unit, /^User=root$/m);
  const timer = fs.readFileSync(path.join(KIT, 'assim-backup.timer'), 'utf8');
  assert.match(timer, /^OnUnitActiveSec=15min$/m);
  if (!has('systemd-analyze')) return;
  const dir = tmp('lps-kit-units-');
  const copy = (name, text) => { fs.writeFileSync(path.join(dir, name), text.replace(/^ExecStart=.*$/m, 'ExecStart=/bin/true')); return path.join(dir, name); };
  const files = ['assim-loop.service', 'assim-backup.service', 'assim-backup.timer', 'assim.slice'].map((n) => copy(n, fs.readFileSync(path.join(KIT, n), 'utf8')));
  // the shared machine's drop-in next to the unit: systemd-analyze reads it with the unit
  fs.mkdirSync(path.join(dir, 'assim-loop.service.d'));
  fs.copyFileSync(path.join(KIT, 'assim-loop-shared.conf'), path.join(dir, 'assim-loop.service.d', 'shared.conf'));
  const verify = (...f) => spawnSync('systemd-analyze', ['verify', '--man=no', ...f], { encoding: 'utf8' });
  const v = verify(...files);
  if (/Failed to (initialize|connect)|Access denied|not been booted/i.test(v.stderr)) return; // no systemd to ask here
  // only lines about these units count (a runner's own units, pulled in by multi-user.target, may warn about themselves)
  const ours = (r) => (r.stdout + r.stderr).split('\n').filter((l) => l.includes(dir) || /assim-/.test(l));
  assert.deepEqual(ours(v), [], 'systemd-analyze verify: no warning about these units');
  // planted fault: a misspelt key is reported (where this systemd-analyze reports unknown keys at all: the GitHub runners'
  // copy, on a booted system, said nothing here; the key checks above cover the unit there)
  const bad = copy('bad.service', unit.replace('\nRestart=always\n', '\nRestrat=always\n'));
  const vb = verify(bad);
  if (!/Restrat/.test(vb.stdout + vb.stderr)) { t.diagnostic(`systemd-analyze reported no unknown key here (exit ${vb.status})`); return; }
  const said = (vb.stdout + vb.stderr).split('\n').filter((l) => /Restrat/.test(l));
  assert.ok(said.some((l) => /unknown|ignor/i.test(l)), `systemd-analyze on the misspelt key: ${said.join(' | ')}`);
});

test('run-loop.sh runs the live pass and flags of loop.yml; a changed flag in either is caught', () => {
  const sh = fs.readFileSync(path.join(KIT, 'run-loop.sh'), 'utf8');
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'loop.yml'), 'utf8');
  const passSh = /^LIVE_PASS='(.*)'$/m.exec(sh)?.[1];
  const passYml = /^ {6}LIVE_PASS: '(.*)'$/m.exec(yml)?.[1];
  assert.ok(passSh && passYml);
  assert.equal(passSh, passYml, 'the same live pass');
  const flags = /^LOOP_FLAGS=\((.*)\)$/m.exec(sh)[1].split(/\s+/);
  const live = /node scripts\/loop\.mjs --mode live [^\n]*\n[^\n]*/.exec(yml)[0].replace(/\\\n\s*/g, ' ');
  const same = (fl, cmd) => { for (let i = 0; i < fl.length; i += 2) if (!new RegExp(`${fl[i]} ${fl[i + 1].replace(/[./]/g, '\\$&')}(\\s|$)`).test(cmd)) return false; return true; };
  assert.ok(flags.length >= 10 && same(flags, live), `loop.yml: ${live}`);
  // planted faults: a changed spacing on either side
  assert.equal(same(flags, live.replace('--spacing 360', '--spacing 300')), false);
  assert.equal(same(flags.map((x) => (x === '50' ? '45' : x)), live), false);
});

test('secrets.env.example: every secret the loop step passes, plus ASSIM_GH_TOKEN, names only; server.env.example has no secret', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'loop.yml'), 'utf8');
  const step = yml.slice(yml.indexOf('      - name: Loop\n'), yml.indexOf('      - name: ', yml.indexOf('      - name: Loop\n') + 10));
  const want = [...step.matchAll(/\$\{\{ secrets\.([A-Z0-9_]+) \}\}/g)].map((m) => m[1]);
  assert.ok(want.includes('LOCK_PASSPHRASE') && want.length >= 5, want.join(' '));
  const ex = fs.readFileSync(path.join(KIT, 'secrets.env.example'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  const names = ex.map((l) => l.split('=')[0]);
  for (const n of [...want, 'ASSIM_GH_TOKEN']) assert.ok(names.includes(n), n);
  assert.ok(ex.every((l) => /^[A-Z][A-Z0-9_]*=$/.test(l)), 'every value empty');
  const srv = fs.readFileSync(path.join(KIT, 'server.env.example'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(srv.map((l) => l.split('=')[0]).sort(), ['ASSIM_BRANCH', 'ASSIM_GH_REPO', 'ASSIM_REPO_URL', 'LIVE_API']);
  assert.ok(srv.every((l) => !/TOKEN|PASS|KEY|SECRET/.test(l.split('=')[0])));
  // install.sh ships every file it names, and never overwrites the secrets file
  const inst = fs.readFileSync(path.join(KIT, 'install.sh'), 'utf8');
  const listed = /for f in ([^;]+); do\n {2}\[ -f "\$HERE\/\$f" \]/.exec(inst)[1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
  for (const f of listed) assert.ok(fs.existsSync(path.join(KIT, f)), f);
  assert.match(inst, /if \[ -f "\$ETC\/secrets\.env" \]; then\n {2}chown root:assim "\$ETC\/secrets\.env"; chmod 0640/);
  // planted fault: a value left in the example is caught
  assert.equal(['LOCK_PASSPHRASE=x'].every((l) => /^[A-Z][A-Z0-9_]*=$/.test(l)), false);
});

// ---- run-loop.sh against a made-up repository ------------------------------------------------------------------------
// The made-up loop.mjs: `server-check` prints one line; otherwise it records its arguments, its folder and BRANCH, and
// whether the passphrase reached it (yes/no, never the value) to FAKE_RECORD, then exits FAKE_EXIT; FAKE_ALARM writes the
// mismatch flag; FAKE_WAIT waits for SIGTERM (records it, exits 143).
const FAKE_LOOP = (lease = true) => `// made-up loop for test/server-kit.test.mjs
import fs from 'node:fs';
export const SERVER_MODE = 1;
${lease ? 'export const SERVER_LEASE = 1;\n' : ''}const argv = process.argv.slice(2);
if (argv[0] === 'server-check') { console.log('server check: made up'); process.exit(0); }
const rec = (x) => fs.appendFileSync(process.env.FAKE_RECORD, JSON.stringify(x) + '\\n');
rec({ argv, cwd: process.cwd(), branch: process.env.BRANCH, pass: process.env.LOCK_PASSPHRASE ? 'yes' : 'no', path0: process.env.PATH.split(':')[0] });
fs.mkdirSync('out/data', { recursive: true }); fs.writeFileSync('out/data/log.json', '{"lock":1,"t":1,"iv":"AAAA","ct":"AAAA"}');
if (process.env.FAKE_ALARM) { fs.mkdirSync('out/loop', { recursive: true }); fs.writeFileSync('out/loop/alarm', 'mismatch\\n'); }
if (process.env.FAKE_WAIT) { process.on('SIGTERM', () => { rec({ term: true }); process.exit(143); }); fs.writeFileSync(process.env.FAKE_WAIT, 'up'); setInterval(() => {}, 1000); }
else process.exit(Number(process.env.FAKE_EXIT || 0));
`;
function kit() {
  const dir = tmp('lps-kit-');
  const work = path.join(dir, 'work'), origin = path.join(dir, 'origin.git'), base = path.join(dir, 'opt');
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', '-b', BRANCH, work);
  const commit = (files, msg) => {
    for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); if (text == null) fs.rmSync(path.join(work, f), { force: true }); else fs.writeFileSync(path.join(work, f), text); }
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', msg);
    return git(work, 'rev-parse', 'HEAD');
  };
  const good = commit({ 'scripts/loop.mjs': FAKE_LOOP(), 'test/ok.test.mjs': "import test from 'node:test';\ntest('made up', () => {});\n" }, 'code');
  const failing = commit({ 'test/bad.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert';\ntest('made-up failure', () => assert.equal(1, 2));\n" }, 'bad test');
  const nolease = commit({ 'test/bad.test.mjs': null, 'scripts/loop.mjs': FAKE_LOOP(false) }, 'no lease');
  const pin = (text) => { commit({ 'loop/PIN': text + '\n' }, 'pin'); git(work, 'push', '-q', '-f', origin, `${BRANCH}:refs/heads/${BRANCH}`); };
  pin(good);
  fs.mkdirSync(path.join(base, 'pinned'), { recursive: true });
  fs.mkdirSync(path.join(base, 'state'), { recursive: true });
  git(dir, 'clone', '-q', '--depth', '1', '--single-branch', '--branch', BRANCH, `file://${origin}`, path.join(base, 'repo'));
  const record = path.join(dir, 'record.jsonl');
  const env = (o = {}) => ({
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, HOME: dir, LANG: 'C.UTF-8', ...GIT_ENV,
    ASSIM_BASE: base, ASSIM_BRANCH: BRANCH, ASSIM_GH_REPO: 'made-up/repo', ASSIM_GH_API: 'http://127.0.0.1:9', ASSIM_NO_SLEEP: '1',
    ASSIM_SERVER_ENV: path.join(dir, 'none'), ASSIM_SECRETS_ENV: path.join(dir, 'none'),
    LOCK_PASSPHRASE: PASS, COINGECKO_KEY: 'made-up', ETHERSCAN_KEY: 'made-up', ASSIM_GH_TOKEN: TOKEN, LIVE_API: 'http://127.0.0.1:9', FAKE_RECORD: record, ...o,
  });
  const records = () => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, base, origin, good, failing, nolease, pin, env, records, record };
}
// run a script without blocking this process (the fake GitHub API answers from it meanwhile)
function run(script, args, env, { onStart } = {}) {
  return new Promise((resolve) => {
    const c = spawn('bash', [path.join(KIT, script), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    if (onStart) onStart(c);
    c.on('close', (status) => resolve({ status, out, err, lines: out.split('\n').filter(Boolean) }));
  });
}
// a fake GitHub API: records each request (method, path, the Authorization header, the body) and answers `code`
async function fakeGitHub(code = 200) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body }); res.statusCode = typeof code === 'function' ? code(req) : code; res.end(res.statusCode === 200 ? '{}' : ''); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) };
}
const LIVE_PASS = /^LIVE_PASS='(.*)'$/m.exec(fs.readFileSync(path.join(KIT, 'run-loop.sh'), 'utf8'))[1];
const noSecret = (r) => !r.out.includes(TOKEN) && !r.out.includes(PASS) && !r.err.includes(TOKEN) && !r.err.includes(PASS);

test('run-loop.sh: checks the PIN out, tests it, runs the loop as loop.yml plus the server flags; the next run reuses both', async () => {
  const k = kit();
  const r = await run('run-loop.sh', [], k.env());
  assert.equal(r.status, 0, r.out + r.err);
  const short = k.good.slice(0, 12);
  assert.ok(r.lines.includes(`pinned code: ${short} (checked out; was none)`), r.out);
  assert.ok(r.lines.some((l) => /^unit tests: passed \(tests 1 pass 1 fail 0; \d+ s\)$/.test(l)), r.out);
  assert.ok(r.lines.includes('loop: ended (exit 0); the service starts the next run in a minute'));
  const [rec] = k.records();
  const state = path.join(k.base, 'state');
  assert.deepEqual(rec.argv, ['--mode', 'live', '--by', 'server', '--pass', LIVE_PASS, '--spacing', '360', '--pass-timeout-min', '50', '--list-file', 'out/pools-ethereum.json',
    '--list-max-age-min', '360', '--list-timeout-min', '90', '--deadline-min', '1440', '--host', 'server', '--pin', k.good, '--stop-file', path.join(state, 'stop'), '--state-dir', path.join(state, 'loop')]);
  assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(path.join(k.base, 'pinned')));
  assert.deepEqual([rec.branch, rec.pass], [BRANCH, 'yes']);
  assert.equal(fs.readlinkSync(path.join(k.base, 'pinned', 'out', 'cache')), path.join(state, 'cache'), 'the caches live in state/cache');
  assert.match(fs.readFileSync(path.join(state, 'loop', 'run'), 'utf8'), new RegExp(`^t=\\d+\\nword=ended\\npin=${k.good}\\n$`));
  assert.equal(fs.readdirSync(path.join(state, 'logs')).filter((f) => /^loop-\d{8}T\d{4}Z\.sealed\.json$/.test(f)).length, 1, 'the sealed log kept');
  const helper = git(path.join(k.base, 'repo'), 'config', 'credential.helper');
  assert.ok(helper.includes('$ASSIM_GH_TOKEN') && !helper.includes(TOKEN), 'the token is read when git asks, never stored');
  assert.ok(noSecret(r), 'no secret printed');
  // the second run: same commit, the tests' pass reused, a fresh out/ (no sealed outputs from the run before)
  fs.mkdirSync(path.join(k.base, 'pinned', 'out', 'data'), { recursive: true });
  fs.writeFileSync(path.join(k.base, 'pinned', 'out', 'data', 'old.json'), '{}');
  const r2 = await run('run-loop.sh', [], k.env());
  assert.ok(r2.lines.includes(`pinned code: ${short} (already checked out)`), r2.out);
  assert.ok(r2.lines.includes(`unit tests: passed for ${short} within the last 24 h`), r2.out);
  assert.equal(fs.existsSync(path.join(k.base, 'pinned', 'out', 'data', 'old.json')), false, 'out/data starts empty, as on a new runner');
  assert.equal(k.records().length, 2);
});

test('run-loop.sh refuses (waits, runs nothing) on failed tests, pinned code without the server lease, a bad PIN, missing settings, a pause', async () => {
  const k = kit();
  const expectNoRun = async (envo, line, word) => {
    const before = k.records().length;
    const r = await run('run-loop.sh', [], k.env(envo));
    assert.equal(r.status, 0, r.out + r.err);
    assert.ok(r.lines.some((l) => l.startsWith(line)), `${line}\n${r.out}`);
    assert.equal(k.records().length, before, `no loop: ${line}`);
    if (word) assert.match(fs.readFileSync(path.join(k.base, 'state', 'loop', 'run'), 'utf8'), new RegExp(`\\nword=${word}\\n`));
    assert.ok(noSecret(r));
    return r;
  };
  k.pin(k.failing);
  const f = await expectNoRun({}, 'unit tests: FAILED (tests 2 pass 1 fail 1; exit 1); no pass runs on this code', 'tests-failed');
  assert.ok(f.lines.includes('waiting 30 min (failed unit tests)'));
  assert.ok(!f.out.includes('made-up failure'), 'the test output stays in state/logs/tests.log');
  // a new commit gets a clean folder, but the caches (state/cache) stay
  fs.writeFileSync(path.join(k.base, 'state', 'cache', 'made-up-cache.json'), '{}');
  k.pin(k.nolease);
  await expectNoRun({}, `pinned code ${k.nolease.slice(0, 12)} has server mode with the lease: no`, 'no-server-mode');
  assert.ok(fs.existsSync(path.join(k.base, 'state', 'cache', 'made-up-cache.json')), 'the caches survive a new commit');
  assert.ok(fs.existsSync(path.join(k.base, 'pinned', 'out', 'cache', 'made-up-cache.json')), 'and are linked into the new checkout');
  assert.equal(fs.existsSync(path.join(k.base, 'pinned', 'test', 'bad.test.mjs')), false, 'the old commit\'s files are gone');
  k.pin('not-a-sha');
  await expectNoRun({}, 'loop/PIN holds a commit SHA: no', 'bad-pin');
  k.pin(k.good);
  await expectNoRun({ LIVE_API: '' }, 'settings missing: LIVE_API', 'settings-missing');
  fs.writeFileSync(path.join(k.base, 'state', 'stop'), '');
  await expectNoRun({}, 'paused: ', 'paused');
  fs.rmSync(path.join(k.base, 'state', 'stop'));
  // planted fault check: with everything right the same kit does run the loop
  const ok = await run('run-loop.sh', [], k.env());
  assert.ok(ok.lines.includes('loop: ended (exit 0); the service starts the next run in a minute'), ok.out);
  assert.equal(k.records().length, 1);
});

test('run-loop.sh after the loop: the lease not ours, a passphrase mismatch, GitHub unreachable; a stop is passed to the loop', { timeout: 120e3 }, async () => {
  const k = kit();
  const a = await run('run-loop.sh', [], k.env({ FAKE_EXIT: '75' }));
  assert.ok(a.lines.includes('loop: the lease is not ours (GitHub holds it, or the Worker is unreachable); trying again in a minute'), a.out);
  const b = await run('run-loop.sh', [], k.env({ FAKE_ALARM: '1', FAKE_EXIT: '1' }));
  assert.ok(b.lines.some((l) => l.startsWith('passphrase: opens no key slot')) && b.lines.includes('waiting 30 min (passphrase mismatch)'), b.out);
  // GitHub unreachable: the code already checked out runs
  fs.renameSync(k.origin, `${k.origin}.gone`);
  const c = await run('run-loop.sh', [], k.env());
  assert.ok(c.lines.includes(`code branch fetched: no (GitHub unreachable?); going on with the code checked out, ${k.good.slice(0, 12)}`), c.out);
  assert.ok(c.lines.includes('loop: ended (exit 0); the service starts the next run in a minute'));
  fs.renameSync(`${k.origin}.gone`, k.origin);
  // systemctl stop: SIGTERM to run-loop.sh only (KillMode=mixed); it passes it on and leaves
  const up = path.join(k.dir, 'up');
  const t0 = Date.now();
  const d = await run('run-loop.sh', [], k.env({ FAKE_WAIT: up }), {
    onStart: (child) => {
      // once the loop is up (or after 15 s, so a regression fails instead of hanging): the stop
      const iv = setInterval(() => { if (fs.existsSync(up) || Date.now() - t0 > 15e3) { clearInterval(iv); child.kill('SIGTERM'); } }, 50);
      child.on('close', () => clearInterval(iv));
    },
  });
  assert.equal(d.status, 0, d.out + d.err);
  assert.ok(d.lines.includes('stop asked: passed to the step running now') && d.lines.includes('loop: stopped (the lease released)'), d.out);
  assert.ok(k.records().some((x) => x.term), 'the loop got the stop');
  assert.ok(Date.now() - t0 < 30e3);
});

test('run-loop.sh --dry-run: the checks and the command, nothing started; the GitHub API checked with the token', async () => {
  const k = kit();
  const gh = await fakeGitHub(200);
  try {
    const r = await run('run-loop.sh', ['--dry-run'], k.env({ ASSIM_GH_API: gh.url }));
    assert.equal(r.status, 0, r.out + r.err);
    assert.ok(r.lines.includes('server check: made up'), r.out);
    assert.ok(r.lines.includes('GitHub API with the token: yes (backup.yml readable)'), r.out);
    assert.ok(r.lines.some((l) => l.startsWith('dry run: would run in ') && l.includes(`--host server --pin ${k.good} `)), r.out);
    assert.ok(r.lines.includes('dry run: nothing taken, published or started'));
    assert.deepEqual(gh.seen.map((s) => [s.method, s.url, s.auth]), [['GET', '/repos/made-up/repo/actions/workflows/backup.yml', `Bearer ${TOKEN}`]]);
    assert.equal(k.records().length, 0, 'the loop never ran');
    assert.equal(fs.existsSync(path.join(k.base, 'state', 'loop', 'run')), false, 'a dry run leaves no run note');
    assert.ok(noSecret(r));
    const u = await run('run-loop.sh', ['--dry-run'], k.env());
    assert.ok(u.lines.includes('GitHub API with the token: no (unreachable)'), u.out);
    assert.equal(u.status, 0);
  } finally { await gh.close(); }
});

test('run-loop.sh after a power cut: no network and no code yet, or empty secrets: it waits and leaves (the service tries again), then runs once they are there', async () => {
  const k = kit(), word = () => /\nword=(\S*)\n/.exec(fs.readFileSync(path.join(k.base, 'state', 'loop', 'run'), 'utf8'))[1];
  // installed, the secrets not filled in yet, and the machine restarts: nothing is fetched, checked out, run or shown
  const empty = { LOCK_PASSPHRASE: '', COINGECKO_KEY: '', ETHERSCAN_KEY: '', ASSIM_GH_TOKEN: '' };
  const e = await run('run-loop.sh', [], k.env({ ...empty, INVOCATION_ID: 'made-up' }));
  assert.equal(e.status, 0, e.out + e.err);
  assert.deepEqual(e.lines, ['settings missing: LOCK_PASSPHRASE COINGECKO_KEY ETHERSCAN_KEY ASSIM_GH_TOKEN (in /etc/assim-ls/secrets.env or server.env; tools/server/README.md)', 'waiting 15 min (nothing runs without them)']);
  assert.equal(word(), 'settings-missing');
  assert.deepEqual([fs.readdirSync(path.join(k.base, 'pinned')), k.records()], [[], []]);
  // the timer meanwhile: no lease note, so it starts nothing and ends well
  const b = await run('dispatch-backup.sh', [], k.env(empty));
  assert.deepEqual([b.status, b.lines.length], [0, 1]);
  assert.ok(b.lines[0].startsWith('sealed copies: not started here'));
  // the first start with no network (or a clock so wrong that no secure connection works): git can't fetch
  fs.renameSync(k.origin, `${k.origin}.gone`);
  const n = await run('run-loop.sh', [], k.env());
  assert.equal(n.status, 0, n.out + n.err);
  assert.deepEqual(n.lines, ['code branch fetched: no (GitHub unreachable?), and no code checked out yet', 'waiting 5 min (no code to run)']);
  assert.equal(word(), 'github-unreachable');
  // the network is there at the next try: it runs, with nothing to repair by hand
  fs.renameSync(`${k.origin}.gone`, k.origin);
  const r = await run('run-loop.sh', [], k.env());
  assert.ok(r.lines.includes('loop: ended (exit 0); the service starts the next run in a minute'), r.out);
  assert.deepEqual([word(), k.records().length], ['ended', 1]);
});

test('run-loop.sh uses the scanner\'s own Node when a shared install has one (tests, loop and passes); it starts from a folder its user can\'t read', async () => {
  const k = kit(), bin = path.join(k.base, 'node', 'bin'), used = path.join(k.dir, 'used');
  assert.notEqual(process.env.PATH.split(':')[0], bin);
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'node'), `#!/usr/bin/env bash\necho "$1" >> ${JSON.stringify(used)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  // the owner's home folder, closed to the scanner's user: here a folder with no permissions, and for a root test run the
  // right to ignore them given up (setpriv)
  const home = path.join(k.dir, 'closed');
  fs.mkdirSync(home);
  const root = process.getuid?.() === 0, drop = root && has('setpriv') ? ['setpriv', '--bounding-set=-dac_override,-dac_read_search', '--inh-caps=-dac_override,-dac_read_search'] : [];
  const from = (script) => spawnSync('bash', ['-c', 'cd "$1" && chmod 000 . && shift && exec "$@"', '_', home, ...drop, 'bash', script], { encoding: 'utf8', env: k.env() });
  const kitDir = path.join(k.dir, 'kit');
  fs.cpSync(KIT, kitDir, { recursive: true });
  const script = path.join(kitDir, 'run-loop.sh'), text = fs.readFileSync(script, 'utf8');
  if (!root || drop.length) {
    // planted fault: the script as it was, staying in that folder: the first checkout fails there
    assert.ok(/^cd \/ /m.test(text));
    fs.writeFileSync(script, text.replace(/^cd \/ .*$/m, ''));
    const f = from(script);
    assert.ok(f.status !== 0 && k.records().length === 0, f.stdout + f.stderr);
    fs.chmodSync(home, 0o700);
    fs.writeFileSync(script, text);
  }
  const r = from(script);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^loop: ended \(exit 0\)/m);
  assert.equal(k.records()[0].path0, bin, 'the loop and what it starts find that Node first');
  assert.deepEqual([...new Set(fs.readFileSync(used, 'utf8').trim().split('\n'))], ['--test', 'scripts/loop.mjs'], 'the unit tests and the loop ran on it');
  // no command of the kit names another Node by its full path
  for (const f of scripts.filter((x) => x !== 'install.sh')) assert.doesNotMatch(fs.readFileSync(path.join(KIT, f), 'utf8').replace(/^\s*#.*$/gm, ''), /\/usr\/local\/bin\/node/, f);
});

// ---- status.sh and dispatch-backup.sh -----------------------------------------------------------------------------
test('status.sh: one line from the notes; junk in a note is not shown', async () => {
  const base = tmp('lps-kit-status-'), loop = path.join(base, 'state', 'loop');
  fs.mkdirSync(loop, { recursive: true });
  const now = 1_800_000_000, sha = 'c'.repeat(40);
  fs.writeFileSync(path.join(loop, 'run'), `t=${now - 300}\nword=running\npin=${sha}\n`);
  fs.writeFileSync(path.join(loop, 'passes.log'), [`${(now - 90000) * 1000} ok`, `${(now - 900) * 1000} failed`, `${(now - 500) * 1000} ok`, `${(now - 180) * 1000} ok`, '$(touch /tmp/x) ok', '0x1f98431c8ad98523631ae4a59f267346ea31f984 ok'].join('\n') + '\n');
  fs.writeFileSync(path.join(loop, 'lease'), `t=${(now - 60) * 1000}\nholder=server\nlive=yes\nours=yes\nleft_min=12\n`);
  fs.writeFileSync(path.join(loop, 'backup'), `t=${now - 7300}\nok=yes\n`);
  const r = await run('status.sh', [], { PATH: process.env.PATH, ASSIM_BASE: base, ASSIM_NOW: String(now) });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.lines.length, 1);
  const line = r.lines[0].replace(/disk free \S+$/, 'disk free X').replace(/^assim-loop: \S+ /, 'assim-loop: S ');
  assert.equal(line, `assim-loop: S · code ${sha.slice(0, 12)} · run: running (5 min ago) · last pass 3 min ago (ok) · 24 h: 2 ok, 1 failed · lease: server, live, 12 min left, seen 1 min ago · copies: last try 2 h ago (started) · disk free X`);
  // a note with odd values: they are dropped, never echoed
  fs.writeFileSync(path.join(loop, 'run'), `t=${now}\nword=$(rm -rf /)\npin=${sha}\n`);
  const q = await run('status.sh', [], { PATH: process.env.PATH, ASSIM_BASE: base, ASSIM_NOW: String(now) });
  assert.ok(q.lines[0].includes('run: no run yet') && !q.out.includes('rm -rf'), q.out);
  // no notes at all
  const e = await run('status.sh', [], { PATH: process.env.PATH, ASSIM_BASE: tmp('lps-kit-empty-'), ASSIM_NOW: String(now) });
  assert.match(e.lines[0], /run: no run yet · last pass none · 24 h: 0 ok, 0 failed · lease: unknown · copies: none started here/);
});

test('dispatch-backup.sh: starts backup.yml (by=loop) only while this server holds the lease and a copy is due; GitHub down or a refusal is one line, exit 0', { skip: !has('curl') }, async () => {
  const base = tmp('lps-kit-backup-'), loop = path.join(base, 'state', 'loop');
  fs.mkdirSync(loop, { recursive: true });
  const note = (ours, agoS = 60) => fs.writeFileSync(path.join(loop, 'lease'), `t=${(Math.floor(Date.now() / 1000) - agoS) * 1000}\nholder=${ours ? 'server' : 'github'}\nlive=yes\nours=${ours ? 'yes' : 'no'}\nleft_min=12\n`);
  const gh = await fakeGitHub((req) => (req.method === 'POST' ? 204 : 404));
  const env = (o = {}) => ({ PATH: process.env.PATH, ASSIM_BASE: base, ASSIM_GH_API: gh.url, ASSIM_GH_REPO: 'made-up/repo', ASSIM_BRANCH: BRANCH, ASSIM_GH_TOKEN: TOKEN, ...o });
  try {
    note(true);
    const r = await run('dispatch-backup.sh', [], env());
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(r.lines, ['sealed copies: backup.yml started: yes']);
    assert.deepEqual(gh.seen.map((s) => [s.method, s.url, s.auth, JSON.parse(s.body)]), [['POST', '/repos/made-up/repo/actions/workflows/backup.yml/dispatches', `Bearer ${TOKEN}`, { ref: BRANCH, inputs: { by: 'loop' } }]]);
    assert.match(fs.readFileSync(path.join(loop, 'backup'), 'utf8'), /^t=\d+\nok=yes\n$/);
    const again = await run('dispatch-backup.sh', [], env());
    assert.deepEqual([again.status, again.lines, gh.seen.length], [0, [], 1], 'not due 15 minutes later: quiet, no request');
    fs.writeFileSync(path.join(loop, 'backup'), `t=${Math.floor(Date.now() / 1000) - 116 * 60}\nok=yes\n`);
    const due = await run('dispatch-backup.sh', [], env());
    assert.deepEqual([due.lines, gh.seen.length], [['sealed copies: backup.yml started: yes'], 2], 'due again after 115 minutes');
    fs.rmSync(path.join(loop, 'backup'));
    note(false);
    const n = await run('dispatch-backup.sh', [], env());
    assert.ok(n.lines[0].startsWith('sealed copies: not started here (this server holds the lease: no'), n.out);
    note(true, 3600);
    const s = await run('dispatch-backup.sh', [], env());
    assert.ok(s.lines[0].startsWith('sealed copies: not started here'), 'a lease note an hour old is not trusted');
    assert.equal(gh.seen.length, 2, 'no request without a fresh lease of our own');
    note(true);
    const d = await run('dispatch-backup.sh', [], env({ ASSIM_GH_API: 'http://127.0.0.1:9' }));
    assert.equal(d.status, 0);
    assert.deepEqual(d.lines, ['sealed copies: backup.yml started: no (GitHub unreachable); the next timer tries again in 15 min']);
    const gh403 = await fakeGitHub(403);
    const f = await run('dispatch-backup.sh', [], env({ ASSIM_GH_API: gh403.url }));
    await gh403.close();
    assert.ok(f.lines[0].includes('HTTP 403: check ASSIM_GH_TOKEN'), 'a failed start is tried again at the next timer');
    assert.equal(gh403.seen.length, 1);
    assert.ok([r, n, s, d, f].every((x) => !x.out.includes(TOKEN)));
    // planted fault: a lease note with an odd value is not trusted
    fs.writeFileSync(path.join(loop, 'lease'), `t=${Date.now()}\nours=yes;rm\n`);
    assert.ok((await run('dispatch-backup.sh', [], env())).lines[0].startsWith('sealed copies: not started here'));
  } finally { await gh.close(); }
});
