// The deployed entry of the Worker assim-ls-api (scripts/worker.mjs uploads it with worker/api.mjs; docs/DATA.md "Archive API"
// and "Primary lease and live data mirror"). Only the handlers are exported here: the logic, the SQL and their tests live in
// worker/api.mjs. scheduled: the watchdog, on the Worker's own Cloudflare cron (*/10 * * * *).
import { makeHandler } from './api.mjs';

const handler = makeHandler();
export default {
  fetch: (request, env) => handler.fetch(request, env),
  scheduled: (controller, env, ctx) => ctx.waitUntil(handler.scheduled(env, controller.scheduledTime)),
};
