// node tools/sim/cli.mjs <step> [--data DIR]   (NODE_USE_ENV_PROXY=1 behind a proxy)
import path from 'node:path';
import fs from 'node:fs';
import { PILOT, WARMUP_DAYS, DAY } from './period.mjs';
import { ethMidnights, makeClock } from './clock.mjs';
import { netStats } from './net.mjs';

const step = process.argv[2], arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const dir = path.resolve(arg('data', process.env.SIM_DATA || 'sim-data'));
fs.mkdirSync(dir, { recursive: true });
const from = PILOT.from - WARMUP_DAYS * DAY, to = PILOT.to;
const t0 = Date.now();
const mid = await ethMidnights(dir, from - DAY, to), clock = makeClock(mid);
const ctx = { dir, clock, from, to, arg };
if (step === 'discover') await (await import('./discover.mjs')).discover(ctx);
else if (step) await (await import('./collect.mjs')).run(step, ctx);
console.log(JSON.stringify({ step, sec: Math.round((Date.now() - t0) / 1000), ...netStats }));
