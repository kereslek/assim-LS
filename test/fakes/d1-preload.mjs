// Preloaded into a scan run (NODE_OPTIONS=--import): api.cloudflare.com answered by the made-up D1 of test/fakes/d1.mjs over the
// database file FAKE_D1_FILE, every other request handed to whatever fetch the world installs after this (test/fakes/fake-chains.mjs
// assigns globalThis.fetch: the assignment is wrapped, not replaced). D1 requests are counted on stderr at exit. Made-up ids only.
import * as sqlite from 'node:sqlite';
import { fakeD1 } from './d1.mjs';

const f = fakeD1(sqlite, { file: process.env.FAKE_D1_FILE, other: (url, opts) => inner(url, opts) });
let inner = globalThis.fetch, d1 = 0;
const wrapped = (url, opts) => { if (new URL(String(url)).host === 'api.cloudflare.com') d1++; return f.fetchImpl(String(url), opts); };
Object.defineProperty(globalThis, 'fetch', { configurable: true, get: () => wrapped, set: (fn) => { inner = fn; } });
process.on('exit', () => process.stderr.write(`[fake-d1] requests: ${d1}\n`));
