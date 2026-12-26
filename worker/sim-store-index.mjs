// The deployed entry of the Worker assim-ls-sim-store (scripts/sim-store.mjs uploads it with worker/sim-store.mjs, where the
// logic and what its tests import live; a Worker's entry may export handlers only).
import { makeHandler } from './sim-store.mjs';

const handler = makeHandler();
export default { fetch: (request, env) => handler.fetch(request, env) };
