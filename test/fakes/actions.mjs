// A small GitHub Actions emulator for one job's workflow file (test/pace.test.mjs): enough of the syntax loop.yml uses (steps with
// name/id/if/uses/with/env/run/working-directory/continue-on-error, ${{ }} expressions, GITHUB_OUTPUT, GITHUB_ENV, the actions
// cache), run steps in real bash, `uses:` steps handled here. Made-up data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const strip = (s) => { const t = s.trim(), q = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(t); if (q) return q[1].replace(/''/g, "'"); const c = t.search(/\s#/); return c >= 0 && !t.includes('${{') ? t.slice(0, c).trim() : t.includes('${{') ? t.replace(/(\}\})\s+#.*$/, '$1') : t; };
// key: value lines at one indentation (block scalars with |); → { key: value | { … } }
function block(lines, indent) {
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const m = new RegExp(`^ {${indent}}([\\w-]+):(.*)$`).exec(lines[i]);
    if (!m) continue;
    const rest = m[2].trim(), sub = [];
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || /^ */.exec(lines[j])[0].length > indent)) sub.push(lines[j++]);
    if (rest === '|') { const pad = /^ */.exec(sub.find((l) => l.trim()) || '')[0].length; out[m[1]] = sub.map((l) => l.slice(pad)).join('\n').replace(/\n+$/, '\n'); }
    else if (rest === '' || rest.startsWith('#')) out[m[1]] = block(sub, indent + 2);
    else out[m[1]] = strip(rest);
    i = j - 1;
  }
  return out;
}
export function parseJob(yml) {
  const lines = yml.split('\n'), at = lines.findIndex((l) => /^ {4}steps:$/.test(l)), head = lines.slice(lines.findIndex((l) => /^jobs:$/.test(l)) + 2, at);
  const steps = [];
  let cur = null;
  for (const l of lines.slice(at + 1)) {
    if (/^ {6}- /.test(l)) { cur = ['        ' + l.slice(8)]; steps.push(cur); } else if (cur) cur.push(l);
  }
  return { env: block(head, 4).env || {}, steps: steps.map((s) => block(s.filter((l) => !/^ {6,8}#/.test(l)), 8)) };
}
const copyTree = (a, b) => fs.cpSync(a, b, { recursive: true });

// Runs the job. checkout(with, dir) fills a checked-out folder; cache: Map(key → folder) shared between runs; ctx: { inputs, github,
// secrets }; env: added to every step. → { failed, steps: [{ name, ran, ok }], log, env }
export async function runJob(yml, { ctx = {}, checkout, cache, env = {} }) {
  const job = parseJob(yml), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-act-')), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-act-tmp-'));
  const outputs = {}, jobEnv = {}, log = [], done = [];
  let failed = false;
  const hashFiles = (g) => { const d = path.join(ws, g.replace(/\/\*\*$/, '')); return fs.existsSync(d) && fs.readdirSync(d).length ? 'h' : ''; };
  const value = (expr) => {
    const c = { env: { ...jobEnv }, steps: new Proxy({}, { get: (_, id) => ({ outputs: new Proxy(outputs[id] || {}, { get: (o, k) => o[k] ?? '' }) }) }), runner: { temp: tmp },
      inputs: {}, github: {}, secrets: {}, ...ctx, always: () => true, success: () => !failed, hashFiles };
    c.secrets = new Proxy(c.secrets, { get: (o, k) => o[k] ?? '' });
    return Function(...Object.keys(c), `return (${expr.replace(/([^=!])==([^=])/g, '$1===$2').replace(/!=([^=])/g, '!==$1')});`)(...Object.values(c));
  };
  const fill = (s) => String(s).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => String(value(e.trim()) ?? ''));
  for (const [k, v] of Object.entries(job.env)) jobEnv[k] = fill(v);
  const kv = (f) => Object.fromEntries((fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  for (const [i, st] of job.steps.entries()) {
    const name = st.name || st.uses, cond = st.if ? st.if.replace(/^\$\{\{|\}\}$/g, '') : 'success()';
    if (!value(/always\(\)|success\(\)/.test(cond) ? cond : `success() && (${cond})`)) { done.push({ name, ran: false }); continue; }
    let ok = true;
    const w = Object.fromEntries(Object.entries(st.with || {}).map(([k, v]) => [k, fill(v)]));
    if (st.uses) {
      if (st.uses.startsWith('actions/checkout')) { const d = path.join(ws, w.path || '.'); fs.mkdirSync(d, { recursive: true }); checkout(w, d); }
      else if (st.uses.startsWith('actions/cache/restore')) {
        const pre = (w['restore-keys'] || '').trim(), key = cache.has(w.key) ? w.key : pre ? [...cache.keys()].filter((k) => k.startsWith(pre)).at(-1) : null;
        if (key) copyTree(cache.get(key), path.join(ws, w.path));
      } else if (st.uses.startsWith('actions/cache/save')) {
        if (!cache.has(w.key) && fs.existsSync(path.join(ws, w.path))) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-act-cache-')); copyTree(path.join(ws, w.path), d); cache.set(w.key, d); }
      } else if (!st.uses.startsWith('actions/setup-node')) throw new Error(`the emulator does not know ${st.uses}`);
    } else {
      const f = path.join(tmp, `step${i}.sh`), out = path.join(tmp, `out${i}`), envf = path.join(tmp, `env${i}`);
      fs.writeFileSync(f, st.run + '\n');
      const e = { PATH: process.env.PATH, HOME: tmp, ...jobEnv, ...Object.fromEntries(Object.entries(st.env || {}).map(([k, v]) => [k, fill(v)])), GITHUB_OUTPUT: out, GITHUB_ENV: envf, RUNNER_TEMP: tmp, GITHUB_WORKSPACE: ws, ...env };
      const cwd = path.join(ws, st['working-directory'] || '.');
      const r = !fs.existsSync(cwd) ? { code: 1, t: 'no such working directory' } : await new Promise((res) => {
        const c = spawn('bash', ['-e', f], { cwd, env: e });
        let t = '';
        for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { t += d; });
        c.on('close', (code) => res({ code, t }));
      });
      log.push(...r.t.split('\n').filter(Boolean));
      ok = r.code === 0;
      if (st.id) outputs[st.id] = kv(out);
      Object.assign(jobEnv, kv(envf));
    }
    if (!ok && st['continue-on-error'] !== 'true') failed = true;
    done.push({ name, ran: true, ok });
  }
  return { failed, steps: done, log, env: jobEnv, ws };
}
