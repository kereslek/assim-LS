// The server kit on a machine that already does other work: install.sh --shared, preflight.sh, uninstall.sh
// (tools/server/README.md "On a shared home machine (Kali)"). Nothing real is touched: every script runs on a throwaway
// folder that stands in for / (ASSIM_TEST_ROOT) and with a PATH that holds only harmless tools and recording stand-ins for
// everything that would change a machine (apt-get, systemctl, ufw, useradd, swapon, curl, ...): a command that is on neither
// list is "not found" and fails the run. Each group of checks is a function that lists problems: none for the real script,
// at least one for each planted fault.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KIT = path.join(ROOT, 'tools', 'server');
const made = [];
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); if (mode) fs.chmodSync(file, mode); };

// ---- the stand-in machine -------------------------------------------------------------------------------------------
const TOOLS = ['bash', 'env', 'cat', 'grep', 'sed', 'awk', 'head', 'cut', 'tr', 'wc', 'paste', 'mktemp', 'sha256sum', 'tar', 'xz', 'mv', 'rm', 'rmdir', 'ln', 'cp', 'cmp', 'dirname', 'chmod', 'mkdir', 'touch'];
// Each stand-in notes its name and arguments (the throwaway folder written as "") and then does as little as it can.
const STUBS = {
  id: 'if [ "${1:-}" = -u ]; then echo "${STUB_UID:-0}"; else [ -e "$S/user" ] || exit 1; fi',
  getent: 'if [ "$1" = passwd ] && [ -e "$S/user" ]; then echo "assim:x:990:990::$(cat "$S/user"):/usr/sbin/nologin"; elif [ "$1" = group ] && [ -e "$S/group" ]; then echo "assim:x:990:"; else exit 2; fi',
  useradd: 'while [ $# -gt 0 ]; do if [ "$1" = --home-dir ]; then echo "$2" > "$S/user"; fi; shift; done; touch "$S/group"',
  userdel: 'rm -f "$S/user" "$S/group"',
  groupdel: ':',
  uname: 'echo "${STUB_ARCH:-x86_64}"',
  'dpkg-query': 'case " ${STUB_MISSING:-} " in *" ${@: -1} "*) echo not-installed ;; *) echo installed ;; esac',
  'apt-get': 'if [ "$1" = -s ]; then cat "$S/apt-plan"; exit "${STUB_APT_RC:-0}"; fi',
  systemctl: 'case "$1" in is-active) shift; [ "$1" = --quiet ] && { shift; q=1; }; st=inactive; case " ${STUB_ACTIVE:-} " in *" $1 "*) [ -e "$S/stopped" ] || st=active ;; esac; [ -n "${q:-}" ] || echo $st; [ $st = active ] || exit 3 ;; is-enabled) echo "${STUB_SLEEP:-masked}"; exit 1 ;; show) cat "$S/unit-show" ;; disable) case "$*" in *assim-loop.service*) [ -z "${STUB_STOP_FAILS:-}" ] || exit 1; touch "$S/stopped" ;; esac ;; esac',
  timedatectl: 'echo "${STUB_SYNC:-yes}"',
  df: 'printf "Filesystem 1024-blocks Used Available Capacity Mounted\\nx 9 9 %s 9%% /\\n" "${STUB_DISK_KB:-90000000}"',
  swapon: 'case "$*" in *--show*) [ -z "${STUB_SWAP:-}" ] || echo "/dev/x partition 1000000000 0 -2" ;; esac',
  fallocate: ': > "${@: -1}"',
  mkswap: ':', chown: ':', ufw: ':', sleep: ':', journalctl: ':', docker: ':', dd: ':',
  runuser: 'shift 3; exec "$@"',
  git: 'if [ "$1" = clone ]; then mkdir -p "${@: -1}/.git"; else echo https://example.invalid/made-up.git; fi',
  // install without the owner and group (a test may not run as root)
  install: 'a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec "$REAL_INSTALL" "${a[@]}"',
  // a download (-o FILE URL): the file of that name from the made-up nodejs.org; a preflight request: numbered, fails as told
  curl: 'url="${@: -1}"; out=""; while [ $# -gt 1 ]; do if [ "$1" = -o ]; then out=$2; fi; shift; done; if [ "$out" != /dev/null ]; then cat "$S/dist/${url##*/}" > "$out"; exit; fi; n=$(( $(cat "$S/n" 2>/dev/null || echo 0) + 1 )); echo $n > "$S/n"; case " ${STUB_FAIL:-} " in *" $n:"*) r=" ${STUB_FAIL} "; r=${r#*" $n:"}; exit "${r%% *}" ;; *" all:"*) exit 6 ;; esac',
};
// where a tool lives, every copy on the PATH in order (a wrapper that calls the next copy, as a guarded rm does, still finds it)
const copies = (cmd) => spawnSync('bash', ['-c', `type -aP ${cmd}`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
const REAL = Object.fromEntries([...TOOLS, 'install'].map((t) => [t, copies(t)[0]]));

const NODE = 'node-v22.99.0-linux-x64';
const DIST = (() => { // a made-up nodejs.org: one tarball whose bin/node says v22.99.0, and its checksums
  const dir = tmp('lps-shared-dist-');
  for (const b of ['node', 'npm', 'npx']) put(path.join(dir, NODE, 'bin', b), '#!/usr/bin/env bash\necho v22.99.0\n', 0o755);
  const r = spawnSync('tar', ['-cJf', `${NODE}.tar.xz`, NODE], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  put(path.join(dir, 'SHASUMS256.txt'), `${'0'.repeat(64)}  node-v22.99.0-linux-arm64.tar.xz\n${sha(fs.readFileSync(path.join(dir, `${NODE}.tar.xz`)))}  ${NODE}.tar.xz\n`);
  return dir;
})();

// kali: the home machine (its own Node 20, a firewall-free desktop, a backup folder); else a fresh Ubuntu server
function machine({ kali = true } = {}) {
  const dir = tmp('lps-shared-'), root = path.join(dir, 'root'), s = path.join(dir, 'stub'), bin = path.join(dir, 'bin');
  const w = (p, text, mode) => put(path.join(root, p), text, mode);
  w('.assim-test-root', '');
  w('etc/os-release', kali ? 'PRETTY_NAME="Kali GNU/Linux Rolling"\nID=kali\n' : 'PRETTY_NAME="Ubuntu 24.04 LTS"\nID=ubuntu\n');
  w('etc/fstab', '# made up\n');
  w('etc/apt/apt.conf.d/70debconf', '# made up\n');
  w('etc/systemd/system/vault-backup.service', '# made up\n');
  w('proc/self/mountinfo', '22 1 8:1 / / rw - ext4 /dev/x rw\n40 22 8:9 / /vault rw - ext4 /dev/y rw\n');
  w('proc/meminfo', 'MemTotal: 15800000 kB\nMemAvailable: 11000000 kB\n');
  w('proc/uptime', '1036800.55 99.1\n');
  w('proc/net/route', 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\nenx00aabbccddee\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\n');
  const nic = (name, files) => { for (const [f, t] of Object.entries(files)) w(`sys/class/net/${name}/${f}`, t); };
  nic('enx00aabbccddee', { type: '1\n', carrier: '1\n', 'device/x': '' });
  nic('wlx00aabbccddff', { type: '1\n', carrier: '1\n', 'device/x': '', 'wireless/x': '' });
  nic('docker0', { type: '1\n', carrier: '1\n' });
  fs.mkdirSync(path.join(root, 'opt'), { recursive: true });
  fs.mkdirSync(path.join(root, 'usr/local/bin'), { recursive: true });
  if (kali) { w('usr/local/bin/node', '#!/usr/bin/env bash\necho v20.1.0\n', 0o755); w('vault/keep', 'made up\n'); }
  fs.mkdirSync(s);
  fs.symlinkSync(DIST, path.join(s, 'dist'));
  put(path.join(s, 'apt-plan'), 'Reading package lists...\nInst xz-utils (5.8 Debian:testing [amd64])\nConf xz-utils (5.8 Debian:testing [amd64])\n');
  put(path.join(s, 'unit-show'), 'LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainExitTimestampMonotonic=1000800000000\n');
  fs.mkdirSync(bin);
  fs.mkdirSync(`${bin}-next`);
  for (const t of TOOLS) { fs.symlinkSync(REAL[t], path.join(bin, t)); fs.symlinkSync(copies(t).at(-1), path.join(`${bin}-next`, t)); }
  for (const [name, body] of Object.entries(STUBS)) put(path.join(bin, name), `#!${REAL.bash}\nS=${JSON.stringify(s)}\nl="${name} $*"; echo "\${l//${root.replace(/[/]/g, '\\/')}/}" >> "$S/calls"\n${body}\n`, 0o755);
  // the script (of `kit`, the repository's or a copy with a planted fault) on this machine
  const run = (script, args = [], { env = {}, kit = KIT, cwd = dir } = {}) => {
    fs.rmSync(path.join(s, 'calls'), { force: true }); fs.rmSync(path.join(s, 'n'), { force: true });
    const r = spawnSync(REAL.bash, [path.join(kit, script), ...args], { cwd, encoding: 'utf8', env: { PATH: `${bin}:${bin}-next`, HOME: dir, LANG: 'C.UTF-8', TMPDIR: dir, REAL_INSTALL: REAL.install, ASSIM_TEST_ROOT: root, ...env } });
    const calls = fs.existsSync(path.join(s, 'calls')) ? fs.readFileSync(path.join(s, 'calls'), 'utf8').trim().split('\n') : [];
    return { status: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, calls };
  };
  return { dir, root, s, w, run, read: (p) => fs.readFileSync(path.join(root, p), 'utf8'), has: (p) => fs.existsSync(path.join(root, p)) };
}
// every path of the stand-in /, with its kind, mode and content: what a run made, changed or removed
function snap(root) {
  const out = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name), rel = p.slice(root.length), m = (fs.lstatSync(p).mode & 0o7777).toString(8);
      if (e.isSymbolicLink()) out.set(rel, `link ${fs.readlinkSync(p).replace(root, '')}`);
      else if (e.isDirectory()) { out.set(rel, `dir ${m}`); walk(p); } else out.set(rel, `file ${m} ${sha(fs.readFileSync(p))}`);
    }
  };
  walk(root);
  return out;
}
const changed = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();
// a copy of the kit with a planted fault: the text must be there, exactly once
function faulty(script, from, to) {
  const dir = path.join(tmp('lps-shared-fault-'), 'server');
  fs.cpSync(KIT, dir, { recursive: true });
  const f = path.join(dir, script), text = fs.readFileSync(f, 'utf8');
  assert.equal(text.split(from).length, 2, `the fault's place in ${script}: ${from}`);
  fs.writeFileSync(f, text.replace(from, () => to));
  return dir;
}

// ---- install.sh --shared ----------------------------------------------------------------------------------------------
const OURS = /^\/(opt\/assim-ls|etc\/assim-ls)(\/|$)|^\/etc\/systemd\/system\/(assim-loop\.service|assim-backup\.service|assim-backup\.timer|assim\.slice|assim-loop\.service\.d|assim-loop\.service\.d\/shared\.conf)$/;
const FORBIDDEN = /^(ufw|swapon|mkswap|fallocate|dd|docker)\b|unattended|upgrade(?!s?=)(?<!--no-upgrade)|journald|enable .*--now|--now .*enable/;
// what is wrong after a shared install (made: a first install; the calls of a run; the paths it changed)
function sharedProblems(m, r, before, { packages = [] } = {}) {
  const bad = [];
  if (r.status !== 0) bad.push(`exit ${r.status}: ${r.all.slice(-300)}`);
  for (const p of changed(before, snap(m.root))) if (!OURS.test(p)) bad.push(`touched ${p}`);
  for (const c of r.calls) if (FORBIDDEN.test(c)) bad.push(`called: ${c}`);
  const apt = r.calls.filter((c) => c.startsWith('apt-get ') && !c.startsWith('apt-get -s '));
  const want = packages.length ? ['apt-get update -q', `apt-get install -y -q --no-upgrade --no-install-recommends --no-remove ${packages.join(' ')}`] : [];
  if (JSON.stringify(apt) !== JSON.stringify(want)) bad.push(`apt: ${apt.join(' | ')}`);
  if (r.calls.some((c) => /^systemctl (start|restart|enable .*--now)/.test(c))) bad.push('started something');
  if (!r.calls.includes('systemctl enable assim-loop.service assim-backup.timer')) bad.push('not enabled for the next boot');
  if (!m.has('opt/assim-ls/node/bin/node')) bad.push('no Node of its own');
  const drop = m.has('etc/systemd/system/assim-loop.service.d/shared.conf') ? m.read('etc/systemd/system/assim-loop.service.d/shared.conf') : '';
  if (!/^MemoryHigh=3G$/m.test(drop) || !/^MemoryMax=4G$/m.test(drop) || !/^CPUWeight=\d\d?$/m.test(drop) || /^Nice=/m.test(drop)) bad.push('the drop-in is missing or without its limits');
  if (!m.has('etc/systemd/system/assim.slice')) bad.push('no slice');
  if (!m.has('etc/assim-ls/mode') || m.read('etc/assim-ls/mode') !== 'shared\n') bad.push('the mode is not noted');
  return bad;
}

test('install.sh --shared: only its own files and units; no upgrade, firewall, swap, journal or other Node touched; nothing started', () => {
  const m = machine(), before = snap(m.root);
  const r = m.run('install.sh', ['--shared']);
  assert.deepEqual(sharedProblems(m, r, before), []);
  assert.equal(spawnSync(path.join(m.root, 'opt/assim-ls/node/bin/node'), { encoding: 'utf8' }).stdout, 'v22.99.0\n');
  assert.match(m.read('usr/local/bin/node'), /v20\.1\.0/, "the machine's own Node is as it was");
  assert.ok(!r.calls.some((c) => c.startsWith('apt-get')), 'every package there: apt is not called at all');
  assert.match(r.out, /mode: shared/);
  assert.match(r.out, /10\. firewall: left as it is/);
  assert.match(r.out, /automatic updates: left as they are/);
  assert.match(r.out, /swap: left as it is/);
  assert.match(r.out, /assim-loop: not started/);
  assert.equal((fs.statSync(path.join(m.root, 'etc/assim-ls/secrets.env')).mode & 0o777).toString(8), '640');
  assert.equal(m.read('etc/assim-ls/secrets.env'), fs.readFileSync(path.join(KIT, 'secrets.env.example'), 'utf8'), 'names only');
  // the tarball's files belong to user 1000 (a person's account on a home machine): unpacked as root's (static: tests may not be root)
  assert.match(fs.readFileSync(path.join(KIT, 'install.sh'), 'utf8'), /tar -xJf "\$tmp\/\$file" -C "\$BASE\/\.node\.new" --strip-components=1 --no-same-owner\n/);
});

test('install.sh --shared: a missing package is added alone; if apt would upgrade or remove anything else, it stops with nothing changed', () => {
  const m = machine(), before = snap(m.root);
  const r = m.run('install.sh', ['--shared'], { env: { STUB_MISSING: 'xz-utils' } });
  assert.deepEqual(sharedProblems(m, r, before, { packages: ['xz-utils'] }), []);
  assert.ok(r.calls.includes('apt-get -s install --no-upgrade --no-install-recommends xz-utils'), "apt's dry run came first");
  const stops = (plan, env = {}, kit = KIT) => {
    const k = machine(), was = snap(k.root);
    put(path.join(k.s, 'apt-plan'), plan);
    const x = k.run('install.sh', ['--shared'], { env: { STUB_MISSING: 'xz-utils curl', ...env }, kit });
    return { x, ok: x.status === 1 && /nothing was changed/.test(x.err) && changed(was, snap(k.root)).length === 0 && !x.calls.some((c) => /^apt-get install/.test(c)) };
  };
  const up = 'Inst libmade [1.0] (2.0 Debian:testing [amd64])\nInst xz-utils (5.8 Debian:testing [amd64]) []\nInst curl (8.9 Debian:testing [amd64])\n';
  const a = stops(up);
  assert.ok(a.ok, a.x.all);
  assert.match(a.x.err, /would also upgrade or remove 1 other packages \(libmade…\)/);
  assert.ok(stops('Remv oldmade [1.0]\nInst xz-utils (5.8 Debian:testing [amd64])\n').ok, 'a removal');
  assert.ok(stops('E: Unable to locate package\n', { STUB_APT_RC: '100' }).ok, 'a dry run that fails');
  assert.ok(stops('something else\n').ok, 'a dry run that names nothing');
  // planted fault: the dry run not looked at
  assert.equal(stops(up, {}, faulty('install.sh', 'if [ -n "$others" ]; then', 'if false; then')).ok, false);
});

test('install.sh on a shared machine, again: without the flag it stays shared; the secrets are not read, changed or shown; a new unit restarts a running loop only', () => {
  const m = machine();
  m.run('install.sh', ['--shared']);
  const secret = 'made-up-value-not-a-secret';
  put(path.join(m.root, 'etc/assim-ls/secrets.env'), `LOCK_PASSPHRASE=${secret}\nCOINGECKO_KEY=\n`, 0o640);
  put(path.join(m.root, 'etc/assim-ls/server.env'), m.read('etc/assim-ls/server.env') + '# mine\n');
  const before = snap(m.root);
  const again = m.run('install.sh', []);
  assert.deepEqual(sharedProblems(m, again, before), []);
  assert.deepEqual(changed(before, snap(m.root)), [], 'nothing left to change');
  assert.ok(!again.calls.some((c) => c.startsWith('curl')), 'Node 22 is there: no download');
  assert.ok(!again.all.includes(secret));
  assert.match(again.out, /secrets\.env: 1 names still empty/);
  // a running loop: restarted only when a unit changed
  assert.ok(!m.run('install.sh', [], { env: { STUB_ACTIVE: 'assim-loop.service' } }).calls.includes('systemctl restart assim-loop.service'));
  put(path.join(m.root, 'etc/systemd/system/assim-loop.service.d/shared.conf'), '[Service]\nMemoryMax=1G\n');
  const upd = m.run('install.sh', [], { env: { STUB_ACTIVE: 'assim-loop.service' } });
  assert.ok(upd.calls.includes('systemctl restart assim-loop.service'), 'an old drop-in is replaced and taken into use');
  assert.match(m.read('etc/systemd/system/assim-loop.service.d/shared.conf'), /^MemoryMax=4G$/m);
  // the other mode, two modes, an unknown option, a mode file with something else in it: refused
  for (const args of [['--dedicated'], ['--shared', '--dedicated'], ['--sharde']]) {
    const x = m.run('install.sh', args);
    assert.deepEqual([x.status, x.calls.filter((c) => !/^(id|uname|getent)/.test(c))], [1, []], args.join(' '));
  }
  put(path.join(m.root, 'etc/assim-ls/mode'), 'odd\n');
  assert.equal(m.run('install.sh', []).status, 1);
});

test('install.sh without a flag refuses a machine in use (Kali, Docker, a desktop); a wrong account, a wrong checksum and a run without root stop it', () => {
  const same = (m, args, opt) => { const b = snap(m.root), r = m.run('install.sh', args, opt); return { r, ok: r.status === 1 && changed(b, snap(m.root)).length === 0 && !r.calls.some((c) => /^(apt-get|ufw|useradd)/.test(c)) }; };
  const k = same(machine(), []);
  assert.ok(k.ok, k.r.all);
  assert.match(k.r.err, /in use \(Kali\): run it with --shared/);
  assert.match(same(machine({ kali: false }), [], { env: { STUB_ACTIVE: 'docker.service' } }).r.err, /in use \(docker running\)/);
  assert.ok(same(machine({ kali: false }), [], { env: { STUB_ACTIVE: 'display-manager.service' } }).ok);
  assert.ok(same(machine(), ['--shared'], { env: { STUB_UID: '1000' } }).ok, 'not root');
  const other = machine();
  put(path.join(other.s, 'user'), '/home/somebody\n');
  assert.ok(same(other, ['--shared']).ok, "somebody else's account named assim");
  // a stand-in / without its marker file is refused (the variable can't redirect a real run)
  const odd = machine();
  fs.rmSync(path.join(odd.root, '.assim-test-root'));
  assert.ok(same(odd, ['--shared']).ok);
  // a tarball that does not match its checksum is never unpacked
  const m = machine();
  fs.rmSync(path.join(m.s, 'dist'));
  fs.cpSync(DIST, path.join(m.s, 'dist'), { recursive: true });
  fs.appendFileSync(path.join(m.s, 'dist', `${NODE}.tar.xz`), 'x');
  const bad = m.run('install.sh', ['--shared']);
  assert.equal(bad.status, 1);
  assert.match(bad.err, /does not match its SHA-256/);
  assert.ok(!m.has('opt/assim-ls/node') && !m.has('etc/systemd/system/assim-loop.service'));
  // ... and the run after it, even without the flag, is still a shared one
  fs.rmSync(path.join(m.s, 'dist'), { recursive: true });
  fs.symlinkSync(DIST, path.join(m.s, 'dist'));
  const b = snap(m.root);
  assert.deepEqual(sharedProblems(m, m.run('install.sh', []), b), []);
});

test('install.sh --shared: planted faults are caught (the firewall, swap, the journal, updates, the Node links, the secrets, the mode, the drop-in, a start)', () => {
  const caught = (from, to, opt = {}) => {
    const m = machine(), before = snap(m.root);
    const r = m.run('install.sh', ['--shared'], { kit: faulty('install.sh', from, to), ...opt });
    const bad = sharedProblems(m, r, before);
    assert.notDeepEqual(bad, [], `caught: ${from} → ${to}`);
    return bad.join('\n');
  };
  assert.match(caught('if [ "$MODE" = shared ]; then\n  step "10.', 'if false; then\n  step "10.'), /called: ufw/);
  assert.match(caught('if [ "$MODE" = shared ]; then\n  echo "swap:', 'if false; then\n  echo "swap:'), /touched \/swapfile|called: mkswap/);
  assert.match(caught('step "9. journal: its settings left as they are"\nelse\n', 'step "9."\nfi\nif true; then\n'), /journald/);
  assert.match(caught('echo "automatic updates: left as they are"', 'echo x > "$ROOT/etc/apt/apt.conf.d/20auto-upgrades"'), /touched \/etc\/apt/);
  assert.match(caught('  if [ "$MODE" = shared ]; then\n    # unpacked', '  if false; then\n    # unpacked'), /touched \/usr\/local\/bin\/node/);
  assert.match(caught('  put assim-loop-shared.conf assim-loop.service.d/shared.conf\n', ''), /drop-in/);
  assert.match(caught('systemctl enable assim-loop.service assim-backup.timer', 'systemctl enable --now assim-loop.service assim-backup.timer'), /started something|called/);
  // the mode not noted: the next run without the flag is no longer shared
  const m = machine({ kali: false }), kit = faulty('install.sh', 'note_mode() { ', 'note_mode() { return 0; ');
  assert.match(sharedProblems(m, m.run('install.sh', ['--shared'], { kit }), snap(m.root)).join(), /the mode is not noted/);
  // the secrets file made anew at each run
  const n = machine();
  n.run('install.sh', ['--shared']);
  put(path.join(n.root, 'etc/assim-ls/secrets.env'), 'LOCK_PASSPHRASE=made-up\n', 0o640);
  const was = snap(n.root);
  n.run('install.sh', [], { kit: faulty('install.sh', 'if [ -f "$ETC/secrets.env" ]; then', 'if false; then') });
  assert.deepEqual(changed(was, snap(n.root)), ['/etc/assim-ls/secrets.env']);
});

test('install.sh on a fresh server does what it did before the shared mode: the same commands in the same order, the same files', () => {
  const m = machine({ kali: false }), before = snap(m.root);
  const r = m.run('install.sh', []);
  assert.equal(r.status, 0, r.all);
  // recorded from the installer as it was before the shared mode (commit e24dd3d) on this same stand-in machine
  const did = r.calls.filter((c) => !/^(id|uname|getent|systemctl is-active)\b/.test(c) && !/assim-ls\/mode/.test(c));
  assert.deepEqual(did.map((c) => c.replace(/\/\S*assim-node\.\w+/g, 'TMP').replaceAll(KIT, 'KIT')), BEFORE_CALLS);
  assert.deepEqual(changed(before, snap(m.root)).filter((p) => !p.startsWith(`/opt/${NODE}/`)), [...BEFORE_PATHS, '/etc/assim-ls/mode'].sort());
  assert.equal(m.read('etc/assim-ls/mode'), 'dedicated\n');
  assert.match(m.read('etc/apt/apt.conf.d/20auto-upgrades'), /Unattended-Upgrade "1"/);
  assert.match(m.read('etc/fstab'), /^\/swapfile none swap sw 0 0$/m);
  // again: nothing more to do, and it stays a dedicated one
  const now = snap(m.root), again = m.run('install.sh', [], { env: { STUB_SWAP: '1' } });
  assert.deepEqual([again.status, changed(now, snap(m.root))], [0, []]);
  assert.equal(m.run('install.sh', ['--shared']).status, 1, 'a dedicated server is not turned into a shared one');
  // an install from before the mode was noted counts as dedicated
  fs.rmSync(path.join(m.root, 'etc/assim-ls/mode'));
  assert.equal(m.run('install.sh', ['--shared']).status, 1);
  assert.equal(m.run('install.sh', [], { env: { STUB_SWAP: '1' } }).status, 0);
  assert.equal(m.read('etc/assim-ls/mode'), 'dedicated\n');
});
const BEFORE_CALLS = [
  'apt-get update -q',
  'apt-get install -y -q git curl ca-certificates xz-utils unattended-upgrades',
  'systemctl enable --now unattended-upgrades',
  'curl -fsSL --retry 3 -o TMP/SHASUMS256.txt https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt',
  'curl -fsSL --retry 3 -o TMP/node-v22.99.0-linux-x64.tar.xz https://nodejs.org/dist/latest-v22.x/node-v22.99.0-linux-x64.tar.xz',
  'swapon --show --noheadings',
  'fallocate -l 2G /swapfile',
  'mkswap -q /swapfile',
  'swapon /swapfile',
  'useradd --system --user-group --home-dir /opt/assim-ls/home --no-create-home --shell /usr/sbin/nologin assim',
  'install -d -m 0755 -o root -g root /opt/assim-ls /opt/assim-ls/bin',
  'install -d -m 0750 -o assim -g assim /opt/assim-ls/home /opt/assim-ls/state /opt/assim-ls/pinned',
  'install -d -m 0755 -o assim -g assim /opt/assim-ls/repo',
  'runuser -u assim -- git clone --quiet --depth 1 --single-branch --branch claude/ecstatic-dirac-wkrqja https://github.com/kereslek/assim-LS.git /opt/assim-ls/repo',
  'git clone --quiet --depth 1 --single-branch --branch claude/ecstatic-dirac-wkrqja https://github.com/kereslek/assim-LS.git /opt/assim-ls/repo',
  'install -m 0755 -o root -g root KIT/run-loop.sh /opt/assim-ls/bin/.run-loop.sh.new',
  'install -m 0755 -o root -g root KIT/status.sh /opt/assim-ls/bin/.status.sh.new',
  'install -m 0755 -o root -g root KIT/dispatch-backup.sh /opt/assim-ls/bin/.dispatch-backup.sh.new',
  'install -d -m 0750 -o root -g assim /etc/assim-ls',
  'install -m 0644 -o root -g root KIT/server.env.example /etc/assim-ls/server.env',
  'install -m 0640 -o root -g assim KIT/secrets.env.example /etc/assim-ls/secrets.env',
  'install -m 0644 -o root -g root KIT/assim-loop.service /etc/systemd/system/assim-loop.service',
  'install -m 0644 -o root -g root KIT/assim-backup.service /etc/systemd/system/assim-backup.service',
  'install -m 0644 -o root -g root KIT/assim-backup.timer /etc/systemd/system/assim-backup.timer',
  'systemctl daemon-reload',
  'systemctl enable assim-loop.service assim-backup.timer',
  'install -d -m 0755 /etc/systemd/journald.conf.d',
  'install -m 0644 KIT/journald-assim-ls.conf /etc/systemd/journald.conf.d/assim-ls.conf',
  'systemctl restart systemd-journald',
  'apt-get install -y -q ufw',
  'ufw default deny incoming',
  'ufw default allow outgoing',
  'ufw allow 22/tcp',
  'ufw --force enable',
];
const BEFORE_PATHS = [
  '/etc/apt/apt.conf.d/20auto-upgrades',
  '/etc/apt/apt.conf.d/52assim-ls-no-reboot',
  '/etc/assim-ls',
  '/etc/assim-ls/secrets.env',
  '/etc/assim-ls/server.env',
  '/etc/fstab',
  '/etc/systemd/journald.conf.d',
  '/etc/systemd/journald.conf.d/assim-ls.conf',
  '/etc/systemd/system/assim-backup.service',
  '/etc/systemd/system/assim-backup.timer',
  '/etc/systemd/system/assim-loop.service',
  '/opt/assim-ls',
  '/opt/assim-ls/bin',
  '/opt/assim-ls/bin/dispatch-backup.sh',
  '/opt/assim-ls/bin/run-loop.sh',
  '/opt/assim-ls/bin/status.sh',
  '/opt/assim-ls/home',
  '/opt/assim-ls/pinned',
  '/opt/assim-ls/repo',
  '/opt/assim-ls/repo/.git',
  '/opt/assim-ls/state',
  '/opt/node-v22.99.0-linux-x64',
  '/swapfile',
  '/usr/local/bin/node',
  '/usr/local/bin/npm',
  '/usr/local/bin/npx',
];

// ---- preflight.sh -----------------------------------------------------------------------------------------------------
const PRE = ['--backup-unit', 'vault-backup.service'];
const lineOf = (r, name) => r.out.split('\n').find((l) => new RegExp(`^(OK|WARN|STOP) +${name} `).test(l)) || '';
const word = (r, name) => lineOf(r, name).split(' ')[0];
const verdict = (r) => (r.out.trim().split('\n').at(-1).match(/^verdict: (GO|NOT YET)/) || [])[1];
// what must hold for the made-up machine and network: [the environment, the check, its word, the verdict]
const NETS = [
  ['a good line', {}, 'OK', 'GO', 0],
  ['one lost request', { STUB_FAIL: '7:28' }, 'WARN', 'GO', 0],
  ['two lost requests', { STUB_FAIL: '7:28 13:6' }, 'STOP', 'NOT YET', 1],
  ['no internet', { STUB_FAIL: 'all:6' }, 'STOP', 'NOT YET', 1],
];
function preflightProblems(kit = KIT) {
  const bad = [];
  for (const [name, env, want, say, status] of NETS) {
    const m = machine(), before = snap(m.root), r = m.run('preflight.sh', PRE, { env, kit });
    if (word(r, 'connection') !== want || verdict(r) !== say || r.status !== status) bad.push(`${name}: ${lineOf(r, 'connection')} → ${verdict(r)} (${r.status})`);
    if (changed(before, snap(m.root)).length) bad.push(`${name}: changed ${changed(before, snap(m.root)).join(' ')}`);
    const odd = r.calls.filter((c) => !/^(uname -m|df -Pk |curl -q -s -o \/dev\/null |sleep |timedatectl show |systemctl (is-enabled|show) |dpkg-query -W )/.test(c));
    if (odd.length) bad.push(`${name}: called ${odd.join(' | ')}`);
    if (/vault|enx|wlx|aabbcc|eth\d|0100000A/i.test(r.all)) bad.push(`${name}: names something private`);
    if (name === 'a good line') {
      const asked = r.calls.filter((c) => c.startsWith('curl ')).map((c) => c.split(' ').at(-1));
      if (asked.length !== 20 || new Set(asked).size !== 5) bad.push(`${asked.length} requests to ${new Set(asked).size} services`);
      const waited = r.calls.filter((c) => c.startsWith('sleep ')).reduce((n, c) => n + Number(c.split(' ')[1]), 0);
      if (waited < 30) bad.push(`over ${waited} s only`);
    }
  }
  for (const [active, result, status] of [['failed', 'exit-code', 1], ['inactive', 'timeout', 0], ['inactive', 'success', 1]]) {
    const failed = machine();
    put(path.join(failed.s, 'unit-show'), `LoadState=loaded\nActiveState=${active}\nResult=${result}\nExecMainStatus=${status}\nExecMainExitTimestampMonotonic=1000800000000\n`);
    const f = failed.run('preflight.sh', PRE, { kit });
    if (word(f, 'backup') !== 'STOP' || verdict(f) !== 'NOT YET') bad.push(`a failed backup (${active}, ${result}, ${status}): ${lineOf(f, 'backup')}`);
  }
  return bad;
}

test('preflight.sh: changes nothing and says GO or NOT YET for a good, a flaky and a dead line and for a failed backup; planted faults are caught', () => {
  assert.deepEqual(preflightProblems(), []);
  const caught = (from, to) => assert.notDeepEqual(preflightProblems(faulty('preflight.sh', from, to)), [], `caught: ${from} → ${to}`);
  caught('if [ $failed -eq 1 ]; then row WARN', 'if [ $failed -le 2 ]; then row WARN');
  caught('failed=$(( failed + 1 ));', 'failed=0;');
  caught('[ "$result" != success ]', 'false');
  caught('then sleep 2; fi', 'then sleep 1; fi');
  caught('set -euo pipefail\n', 'set -euo pipefail\ntouch "$ASSIM_TEST_ROOT/opt/note"\n');
  caught('row OK link "network cable"', 'row OK link "network cable $route"');
  caught('if [ $stops -gt 0 ]; then', 'if [ $stops -gt 1 ]; then');
});

test('preflight.sh: each line for a good machine and for each thing that is off', () => {
  const good = machine().run('preflight.sh', PRE);
  assert.deepEqual(good.out.split('\n').filter((l) => /^(OK|WARN|STOP) /.test(l)), [
    'OK    system      x86_64, Kali GNU/Linux Rolling',
    'OK    disk        85.8 GB free (10 needed)',
    'OK    memory      10.5 GB available (3 needed)',
    'OK    link        network cable',
    'OK    connection  all 20 requests answered',
    'OK    clock       set from the internet',
    'OK    uptime      12 days since the last restart',
    'OK    sleep       switched off',
    'OK    packages    all there',
    'OK    scanner     not installed yet',
    'OK    backup      the last run went well (10 hours ago)',
  ]);
  assert.ok(good.out.endsWith('\nverdict: GO\n'), good.out);
  assert.equal(lineOf(machine().run('preflight.sh'), 'backup'), '', 'the backup line only when it is asked for');
  const check = (name, want, say, change = () => {}, env = {}, args = []) => {
    const m = machine();
    change(m);
    const r = m.run('preflight.sh', args, { env });
    assert.deepEqual([word(r, name), verdict(r)], [want, say], `${name}: ${r.out}`);
    return lineOf(r, name);
  };
  check('system', 'STOP', 'NOT YET', undefined, { STUB_ARCH: 'i686' });
  check('disk', 'STOP', 'NOT YET', undefined, { STUB_DISK_KB: '9000000' });
  check('memory', 'STOP', 'NOT YET', (m) => m.w('proc/meminfo', 'MemAvailable: 2000000 kB\n'));
  const route = (dev) => `Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n${dev}\t00000000\t0100000A\t0003\t0\t0\t600\t00000000\n`;
  assert.match(check('link', 'WARN', 'GO', (m) => m.w('proc/net/route', route('wlx00aabbccddff'))), /plugged in, but the internet goes through Wi-Fi/);
  assert.match(check('link', 'WARN', 'GO', (m) => { m.w('proc/net/route', route('wlx00aabbccddff')); m.w('sys/class/net/enx00aabbccddee/carrier', '0\n'); }), /Wi-Fi only/);
  assert.match(check('link', 'WARN', 'GO', (m) => m.w('proc/net/route', route('tun0'))), /VPN/);
  // both links up: the one with the lower number carries the traffic
  check('link', 'OK', 'GO', (m) => m.w('proc/net/route', route('wlx00aabbccddff') + 'enx00aabbccddee\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\n'));
  check('clock', 'STOP', 'NOT YET', undefined, { STUB_SYNC: 'no' });
  check('uptime', 'WARN', 'GO', (m) => m.w('proc/uptime', '7200.10 9.9\n'));
  check('sleep', 'WARN', 'GO', undefined, { STUB_SLEEP: 'static' });
  assert.match(check('packages', 'WARN', 'GO', undefined, { STUB_MISSING: 'xz-utils git' }), /missing: git xz-utils /);
  check('scanner', 'WARN', 'GO', (m) => m.w('opt/assim-ls/x', ''));
  assert.match(check('scanner', 'OK', 'GO', (m) => m.w('opt/assim-ls/bin/run-loop.sh', '')), /installed already/);
  const backup = (text) => (m) => put(path.join(m.s, 'unit-show'), text);
  check('backup', 'STOP', 'NOT YET', backup('LoadState=not-found\nActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainExitTimestampMonotonic=0\n'), {}, PRE);
  check('backup', 'WARN', 'GO', backup('LoadState=loaded\nActiveState=activating\nResult=success\nExecMainStatus=0\nExecMainExitTimestampMonotonic=0\n'), {}, PRE);
  assert.match(check('backup', 'WARN', 'GO', backup('LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainExitTimestampMonotonic=0\n'), {}, PRE), /no run on record since the last restart/);
  assert.match(check('backup', 'WARN', 'GO', backup('LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainExitTimestampMonotonic=600800000000\n'), {}, PRE), /5 days ago/);
  assert.match(check('backup', 'OK', 'GO', backup('LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainExitTimestampMonotonic=1036700000000\n'), {}, PRE), /less than one hour ago/);
  // a wrong option or an odd service name: refused, nothing asked
  for (const args of [['--backup-unit'], ['--backup-unit', 'x;y.service'], ['--fix']]) assert.deepEqual([machine().run('preflight.sh', args)].map((r) => [r.status, r.calls.length])[0], [2, 0]);
});

// ---- uninstall.sh -----------------------------------------------------------------------------------------------------
const installed = () => { const m = machine(), fresh = snap(m.root); m.run('install.sh', ['--shared']); m.w('opt/assim-ls/state/loop/lease', 't=1\nholder=free\nlive=no\nours=no\nleft_min=\n'); return { m, fresh }; };
function uninstallProblems(kit = KIT) {
  const bad = [];
  const { m, fresh } = installed(), before = snap(m.root), env = { STUB_ACTIVE: 'assim-loop.service' };
  const list = m.run('uninstall.sh', [], { kit, env });
  if (list.status !== 0 || changed(before, snap(m.root)).length || list.calls.some((c) => !/^(id|getent)/.test(c))) bad.push(`without --yes: ${changed(before, snap(m.root))} ${list.calls}`);
  if (!/secrets\.env is deleted too/.test(list.out) || !/nothing was removed/.test(list.out)) bad.push('no warning about the secrets file');
  const r = m.run('uninstall.sh', ['--yes'], { kit, env });
  if (r.status !== 0) bad.push(`exit ${r.status}: ${r.all}`);
  const left = changed(fresh, snap(m.root));
  if (left.length) bad.push(`not as before the install: ${left.join(' ')}`);
  if (fs.existsSync(path.join(m.s, 'user'))) bad.push('the user is still there');
  const at = (re) => r.calls.findIndex((c) => re.test(c));
  if (!(at(/^systemctl disable --now assim-loop\.service$/) >= 0 && at(/^systemctl disable --now assim-loop\.service$/) < at(/^systemctl daemon-reload$/))) bad.push('not stopped first');
  if (r.calls.some((c) => /^(apt-get|ufw|docker|swap)/.test(c))) bad.push('called something else');
  return bad;
}

test('uninstall.sh: only lists without --yes; with it, stops the service first and leaves the machine as it was before the install; planted faults are caught', () => {
  assert.deepEqual(uninstallProblems(), []);
  const caught = (from, to) => assert.notDeepEqual(uninstallProblems(faulty('uninstall.sh', from, to)), [], `caught: ${from} → ${to}`);
  caught('YES=0\n', 'YES=1\n');
  caught(' assim.slice; do', '; do');
  caught('  systemctl disable --now assim-loop.service >/dev/null 2>&1 ||', '  true ||');
  caught('      rm -f -- "$1" ;;', '      rm -f -- "$1" "$ROOT/usr/local/bin/node" ;;');
  caught('  userdel assim ||', '  true ||');
  caught('is deleted too, with', 'goes, with');
});

test('uninstall.sh: a service that does not stop, a link, a mounted disk or a folder of someone else stops it with nothing removed; it can be run again', () => {
  const env = { STUB_ACTIVE: 'assim-loop.service' };
  const refused = (change, opt = {}, args = ['--yes']) => { const { m } = installed(); change(m); const b = snap(m.root), r = m.run('uninstall.sh', args, { env, ...opt }); assert.deepEqual([r.status, changed(b, snap(m.root))], [1, []], r.all); return r; };
  assert.match(refused(() => {}, { env: { ...env, STUB_STOP_FAILS: '1' } }).err, /did not stop; nothing was removed/);
  assert.match(refused((m) => m.w('proc/self/mountinfo', `40 22 8:9 / ${m.root}/opt/assim-ls/state rw - ext4 /dev/y rw\n`)).err, /mounted at or under/);
  refused((m) => { fs.renameSync(path.join(m.root, 'opt/assim-ls'), path.join(m.root, 'elsewhere')); fs.symlinkSync(path.join(m.root, 'elsewhere'), path.join(m.root, 'opt/assim-ls')); });
  refused(() => {}, { env: { STUB_UID: '1000' } });
  refused(() => {}, {}, ['--yes', '--all']);
  refused((m) => m.w('etc/assim-ls/mode', 'odd\n'));
  // /opt/assim-ls without a scanner in it, and nothing of ours in /etc
  const o = machine();
  o.w('opt/assim-ls/keep', 'made up\n');
  assert.equal(o.run('uninstall.sh', ['--yes']).status, 1);
  assert.ok(o.has('opt/assim-ls/keep'));
  // remove() refuses every path but its own, even when the list is wrong (a planted fault)
  const { m } = installed();
  const r = m.run('uninstall.sh', ['--yes'], { env, kit: faulty('uninstall.sh', 'folders=()\n', 'folders=("$ROOT/vault")\n') });
  assert.equal(r.status, 1);
  assert.match(r.err, /refusing to remove \/.*\/vault: not made by the installer/);
  assert.ok(m.has('vault/keep'));
  // the owner's own settings next to the drop-in stay; a lease still noted as ours is said; run again after a break: the rest goes
  const { m: k } = installed();
  k.w('etc/systemd/system/assim-loop.service.d/override.conf', '# mine\n');
  k.w('opt/assim-ls/state/loop/lease', 't=1\nholder=server\nlive=yes\nours=yes\nleft_min=9\n');
  const a = k.run('uninstall.sh', ['--yes'], { env });
  assert.match(a.out, /not confirmed as given back: it runs out by itself within 15 minutes/);
  assert.match(a.out, /kept: .*assim-loop\.service\.d/);
  assert.ok(k.has('etc/systemd/system/assim-loop.service.d/override.conf'));
  put(path.join(k.s, 'user'), `${k.root}/opt/assim-ls/home\n`);
  assert.match(k.run('uninstall.sh', ['--yes']).out, /removed: the user assim/);
  assert.match(k.run('uninstall.sh', ['--yes']).out, /not installed here: nothing to remove/);
  // an account named assim that is not the scanner's stays
  put(path.join(k.s, 'user'), '/home/somebody\n');
  assert.ok(!k.run('uninstall.sh', ['--yes']).calls.some((c) => c.startsWith('userdel')));
  // a dedicated server: the same paths, and what it leaves is said
  const d = machine({ kali: false });
  d.run('install.sh', []);
  const dr = d.run('uninstall.sh', ['--yes']);
  assert.equal(dr.status, 0, dr.all);
  assert.ok(!d.has('opt/assim-ls') && !d.has('etc/assim-ls') && !d.has('etc/systemd/system/assim-loop.service'));
  assert.ok(d.has('usr/local/bin/node') && d.has('swapfile') && d.has('etc/apt/apt.conf.d/20auto-upgrades'));
  assert.match(dr.out, /left as they are: Node in \/usr\/local\/bin, the swap file, automatic updates/);
});

// ---- the README's section -----------------------------------------------------------------------------------------------
test('README "On a shared home machine (Kali)": every command works in bash and in PowerShell; names only, no private detail', () => {
  const md = fs.readFileSync(path.join(KIT, 'README.md'), 'utf8');
  const sec = md.split(/^## /m).find((x) => x.startsWith('On a shared home machine (Kali)'));
  assert.ok(sec, 'the section');
  const cmds = [...sec.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => m[1].split('\n')).map((l) => l.trim()).filter(Boolean);
  const inline = [...sec.matchAll(/`((?:sudo|bash|git|cd|less|journalctl|systemctl|sudoedit) [^`]+)`/g)].map((m) => m[1]);
  assert.ok(cmds.length >= 12, `${cmds.length} commands`);
  // one plain command a line; anything with shell syntax only inside bash -c '...' without inner single quotes
  const plain = (c) => /^bash -c '[^']+'$/.test(c.replace(/^sudo /, '')) || !/[;&|<>$`"'(){}#*?!@,\\]|\s--\s|^\w+=/.test(c);
  for (const c of [...cmds, ...inline]) assert.ok(plain(c), c);
  for (const need of ['bash tools/server/preflight.sh --backup-unit vault-backup.service', 'sudo bash tools/server/install.sh --shared', 'sudoedit /etc/assim-ls/secrets.env', 'sudo -u assim -H /opt/assim-ls/bin/run-loop.sh --dry-run',
    'sudo systemctl restart assim-loop.service assim-backup.timer', 'sudo /opt/assim-ls/bin/status.sh', 'sudo bash tools/server/uninstall.sh', 'sudo bash tools/server/uninstall.sh --yes']) assert.ok(cmds.includes(need), need);
  const names = fs.readFileSync(path.join(KIT, 'secrets.env.example'), 'utf8').split('\n').filter((l) => /^[A-Z]/.test(l)).map((l) => l.split('=')[0]);
  for (const n of names) assert.ok(sec.includes(`\`${n}\``), n);
  assert.ok(!/attic|basement|living room|bedroom/i.test(sec));
  assert.ok(!/=[^\s`]*[A-Za-z0-9]{16,}/.test(sec), 'no value');
  // planted faults: shell syntax in a command is seen
  for (const c of ['sudo a && sudo b', 'sudo tee x > y', "bash -c 'echo '1''", 'echo $HOME', 'A=1 bash x']) assert.equal(plain(c), false, c);
});
