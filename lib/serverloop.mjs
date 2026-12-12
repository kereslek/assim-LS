// Server mode of the always-on loop (scripts/loop.mjs --host server; tools/server/README.md): the loop runs as a
// systemd service on a rented server (tools/server/run-loop.sh) instead of chained GitHub Actions jobs. Only that mode
// calls anything here; the Actions loop is unchanged without the flag.
//
// Between passes (after each pass is published) serverBetween():
//   - appends the pass to <stateDir>/passes.log ("<ms> ok|failed", the last 24 h only) for tools/server/status.sh;
//   - ends the loop when the stop file exists (--stop-file: an operator's graceful stop), or when loop/PIN on the code
//     branch names another commit than the one running (--pin): run-loop.sh then checks the new commit out, runs its unit
//     tests and starts again, as each Actions job reads the PIN when it starts. A PIN that can't be read (GitHub
//     unreachable, a bad file) never stops the loop: it goes on with the code it has.
// Nothing private is written or returned: times, ok/failed, a reason word.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const PIN_REF = 'refs/lps/pin-head';
export const PASSES_LOG = 'passes.log';
const DAY = 24 * 3600e3;
const SHA = /^[0-9a-f]{40}$/;

export const gitIn = (repo = '.') => (args) => {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 24, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 ? r.stdout : null;
};

// loop/PIN at the tip of the code branch: a full commit SHA, or null when it can't be read (no fetch, no file, not a SHA).
export function branchPin({ branch, git, remote = 'origin' }) {
  if (!branch || !/^[\w./-]+$/.test(branch)) return null;
  if (git(['fetch', '--quiet', '--no-tags', '--depth=1', remote, `+refs/heads/${branch}:${PIN_REF}`]) === null) return null;
  const text = git(['show', `${PIN_REF}:loop/PIN`]);
  const sha = text == null ? '' : String(text).trim();
  return SHA.test(sha) ? sha : null;
}

// Keep the last 24 h of passes in the log (one line each: "<ms> ok|failed"); junk lines are dropped.
export function notePass(file, { t, ok }, now = t) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { lines = []; }
  const keep = lines.filter((l) => { const m = /^(\d{12,14}) (ok|failed)$/.exec(l); return m && Number(m[1]) > now - DAY; });
  keep.push(`${Math.round(t)} ${ok ? 'ok' : 'failed'}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, keep.join('\n') + '\n');
  fs.renameSync(tmp, file);
  return keep.length;
}

// After a pass: note it, then whether to stop. Returns null (go on) or the reason: 'stop file' or 'new code pinned'.
export function serverBetween({ ok, t, now = Date.now(), pin = null, branch = null, stopFile = null, stateDir = null, git = gitIn('.'), exists = fs.existsSync }) {
  if (stateDir) { try { notePass(path.join(stateDir, PASSES_LOG), { t: t ?? now, ok }, now); } catch { /* status.sh shows what it has */ } }
  if (stopFile && exists(stopFile)) return 'stop file';
  if (pin && SHA.test(pin)) {
    const head = branchPin({ branch, git });
    if (head && head !== pin) return 'new code pinned';
  }
  return null;
}
