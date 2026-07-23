import type { Env } from "./env";
import { isDryRun } from "./env";
import { handleMentions } from "./replies";
import { publishOriginal } from "./originalPost";
import { buildCorpus, embedPending } from "./lyrics/corpus";
import { countLyricLines } from "./state";

// Cron schedules (must match wrangler.jsonc "triggers.crons").
const CRON_POLL = "*/10 * * * *";
const CRON_POST = "0 15 * * *";
const CRON_REFRESH = "0 4 * * 1";

// D1/Vectorize are the source of truth for `now`; Date.now() is fine in Workers.
const nowSeconds = () => Math.floor(Date.now() / 1000);

export default {
  // ---- Scheduled (cron) entry ------------------------------------------------
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(route(event.cron, env));
  },

  // ---- HTTP entry: health + guarded manual triggers --------------------------
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      const lines = await countLyricLines(env).catch(() => -1);
      return json({ ok: true, dryRun: isDryRun(env), corpusLines: lines });
    }

    // Manual triggers are guarded by a shared secret to avoid abuse.
    if (url.pathname.startsWith("/run/")) {
      if (url.searchParams.get("key") !== env.MANUAL_TRIGGER_KEY) {
        return json({ error: "unauthorized" }, 401);
      }
      const action = url.pathname.slice("/run/".length);
      try {
        const result = await runAction(action, env, url);
        return json({ ok: true, action, dryRun: isDryRun(env), result });
      } catch (err) {
        return json({ ok: false, action, error: String(err) }, 500);
      }
    }

    return json({ error: "not found" }, 404);
  },
};

async function route(cron: string, env: Env): Promise<void> {
  switch (cron) {
    case CRON_POLL:
      console.log("cron: poll", await handleMentions(env));
      return;
    case CRON_POST:
      console.log("cron: post", { lineId: await publishOriginal(env) });
      return;
    case CRON_REFRESH: {
      const stats = await buildCorpus(env, nowSeconds());
      const embedded = await embedPending(env);
      console.log("cron: refresh", { ...stats, embedded });
      return;
    }
    default:
      console.log("cron: unknown schedule", cron);
  }
}

// Manual actions mirror the cron flows for local testing / one-off seeding.
async function runAction(action: string, env: Env, url: URL): Promise<unknown> {
  switch (action) {
    case "poll":
      return handleMentions(env);
    case "post":
      return { lineId: await publishOriginal(env) };
    case "build-corpus": {
      const maxBands = intParam(url, "maxBands");
      const tracksPerBand = intParam(url, "tracksPerBand");
      return buildCorpus(env, nowSeconds(), { maxBands, tracksPerBand });
    }
    case "embed":
      return { embedded: await embedPending(env) };
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

function intParam(url: URL, name: string): number | undefined {
  const v = url.searchParams.get(name);
  if (v == null) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });
}
