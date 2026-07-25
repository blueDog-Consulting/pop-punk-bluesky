import type { Env } from "./env";
import { isDryRun } from "./env";
import { handleMentions } from "./replies";
import { publishOriginal } from "./originalPost";
import { buildCorpus, embedPending } from "./lyrics/corpus";
import { countLyricLines } from "./state";
import {
  bandLeaderboard,
  countPosts,
  finishRun,
  getSummary,
  listPosts,
  listRuns,
  setVote,
  startRun,
  type PostKind,
} from "./analytics";
import { loadSettings, saveSettings, overriddenKeys } from "./settings";
import { renderDashboard } from "./dashboard";

// Cron schedules (must match wrangler.jsonc "triggers.crons").
const CRON_POLL = "*/10 * * * *";
const CRON_POST = "0 15 * * *";
const CRON_REFRESH = "0 4 * * 1";

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Session cookie for the dashboard, established by ?key=<MANUAL_TRIGGER_KEY>.
const COOKIE = "ppb_auth";

export default {
  // ---- Scheduled (cron) entry ------------------------------------------------
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(route(event.cron, env));
  },

  // ---- HTTP entry: dashboard, API, health, guarded manual triggers -----------
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const lines = await countLyricLines(env).catch(() => -1);
      return json({ ok: true, dryRun: isDryRun(env), corpusLines: lines });
    }

    const authed = isAuthorized(request, url, env);

    // Root redirects into the dashboard, preserving a ?key= handoff.
    if (url.pathname === "/") {
      const key = url.searchParams.get("key");
      return redirect(key ? `/dashboard?key=${encodeURIComponent(key)}` : "/dashboard");
    }

    if (url.pathname === "/dashboard") {
      if (!authed) return unauthorizedPage();
      return withSession(await dashboard(request, env, url), request, url, env);
    }

    if (url.pathname.startsWith("/api/")) {
      if (!authed) return json({ error: "unauthorized" }, 401);
      return api(url.pathname.slice("/api/".length), request, env);
    }

    if (url.pathname.startsWith("/run/")) {
      if (!authed) return json({ error: "unauthorized" }, 401);
      const action = url.pathname.slice("/run/".length);
      const started = nowSeconds();
      const runId = await startRun(env, action, "manual", started);
      try {
        const result = await runAction(action, env, url);
        await finishRun(env, runId, nowSeconds(), true, result);
        return json({ ok: true, action, dryRun: isDryRun(env), result });
      } catch (err) {
        await finishRun(env, runId, nowSeconds(), false, undefined, String(err));
        return json({ ok: false, action, error: String(err) }, 500);
      }
    }

    return json({ error: "not found" }, 404);
  },
};

// ---- cron routing ------------------------------------------------------------

async function route(cron: string, env: Env): Promise<void> {
  const kind = cron === CRON_POLL ? "poll" : cron === CRON_POST ? "post" : cron === CRON_REFRESH ? "refresh" : "unknown";
  if (kind === "unknown") {
    console.log("cron: unknown schedule", cron);
    return;
  }

  const started = nowSeconds();
  const runId = await startRun(env, kind, "cron", started);
  try {
    let stats: unknown;
    switch (kind) {
      case "poll":
        stats = await handleMentions(env);
        break;
      case "post":
        stats = { lineId: await publishOriginal(env) };
        break;
      case "refresh": {
        const built = await buildCorpus(env, nowSeconds());
        stats = { ...built, embedded: await embedPending(env) };
        break;
      }
    }
    console.log(`cron: ${kind}`, stats);
    await finishRun(env, runId, nowSeconds(), true, stats);
  } catch (err) {
    console.error(`cron: ${kind} failed`, err);
    await finishRun(env, runId, nowSeconds(), false, undefined, String(err));
  }
}

// ---- dashboard ---------------------------------------------------------------

async function dashboard(_request: Request, env: Env, url: URL): Promise<Response> {
  const now = nowSeconds();
  const kindParam = url.searchParams.get("kind");
  const voteParam = url.searchParams.get("vote");
  const search = url.searchParams.get("q") || undefined;

  const kind: PostKind | undefined =
    kindParam === "reply" || kindParam === "original" ? kindParam : undefined;
  const vote =
    voteParam === "1" || voteParam === "-1" || voteParam === "0"
      ? Number.parseInt(voteParam, 10)
      : undefined;

  const filter = { kind, vote, search };
  const pageSize = 25;
  const page = Math.max(1, intParam(url, "page") ?? 1);

  const [summary, posts, total, runs, settings, overridden, bands] = await Promise.all([
    getSummary(env, now),
    listPosts(env, { ...filter, limit: pageSize, offset: (page - 1) * pageSize }),
    countPosts(env, filter),
    listRuns(env, 20),
    loadSettings(env),
    overriddenKeys(env),
    bandLeaderboard(env, 10),
  ]);

  const html = renderDashboard({
    summary,
    posts,
    runs,
    settings,
    overridden,
    bands,
    filter: { kind: kindParam ?? undefined, vote: voteParam ?? undefined, search },
    page: { current: page, size: pageSize, total },
    now,
    env,
  });

  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// ---- JSON API ----------------------------------------------------------------

async function api(action: string, request: Request, env: Env): Promise<Response> {
  if (action === "vote") {
    if (request.method !== "POST") return json({ error: "POST required" }, 405);
    const body = (await request.json().catch(() => null)) as { id?: unknown; vote?: unknown } | null;
    const id = Number(body?.id);
    const vote = Number(body?.vote);
    if (!Number.isInteger(id) || ![-1, 0, 1].includes(vote)) {
      return json({ error: "expected { id: number, vote: -1 | 0 | 1 }" }, 400);
    }
    const updated = await setVote(env, id, vote, nowSeconds());
    return updated ? json({ ok: true, id, vote }) : json({ error: "post not found" }, 404);
  }

  if (action === "settings") {
    if (request.method === "GET") {
      return json({ settings: await loadSettings(env), overridden: await overriddenKeys(env) });
    }
    if (request.method !== "POST") return json({ error: "POST required" }, 405);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ error: "invalid JSON body" }, 400);
    const settings = await saveSettings(env, body);
    return json({ ok: true, settings, overridden: await overriddenKeys(env) });
  }

  if (action === "posts") {
    const url = new URL(request.url);
    const posts = await listPosts(env, {
      search: url.searchParams.get("q") || undefined,
      limit: Number.parseInt(url.searchParams.get("limit") || "50", 10),
      offset: Number.parseInt(url.searchParams.get("offset") || "0", 10),
    });
    return json({ posts });
  }

  if (action === "summary") {
    return json(await getSummary(env, nowSeconds()));
  }

  return json({ error: `unknown api action: ${action}` }, 404);
}

// ---- manual actions ----------------------------------------------------------

async function runAction(action: string, env: Env, url: URL): Promise<unknown> {
  switch (action) {
    case "poll":
      return handleMentions(env);
    case "post":
      return { lineId: await publishOriginal(env) };
    case "build-corpus":
      return buildCorpus(env, nowSeconds(), {
        maxBands: intParam(url, "maxBands"),
        tracksPerBand: intParam(url, "tracksPerBand"),
      });
    case "embed":
      return { embedded: await embedPending(env) };
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

// ---- auth / helpers ----------------------------------------------------------

/**
 * Authorized by either ?key=<MANUAL_TRIGGER_KEY> or the session cookie it sets,
 * so dashboard links and fetches keep working after the first load.
 */
function isAuthorized(request: Request, url: URL, env: Env): boolean {
  const key = env.MANUAL_TRIGGER_KEY;
  if (!key) return false; // fail closed if the secret isn't configured
  if (url.searchParams.get("key") === key) return true;
  const cookie = request.headers.get("cookie") ?? "";
  return cookie.split(/;\s*/).some((c) => c === `${COOKIE}=${key}`);
}

/** Attach the session cookie when the caller authenticated via ?key=. */
function withSession(res: Response, _request: Request, url: URL, env: Env): Response {
  if (url.searchParams.get("key") !== env.MANUAL_TRIGGER_KEY) return res;
  const out = new Response(res.body, res);
  // SameSite=Strict also serves as CSRF protection for the POST endpoints.
  out.headers.append(
    "set-cookie",
    `${COOKIE}=${env.MANUAL_TRIGGER_KEY}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`,
  );
  return out;
}

function unauthorizedPage(): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Unauthorized</title>
     <body style="font:14px system-ui;max-width:34rem;margin:15vh auto;padding:0 1rem">
     <h1 style="font-size:18px">🔒 Unauthorized</h1>
     <p>Append <code>?key=&lt;MANUAL_TRIGGER_KEY&gt;</code> to this URL to sign in.
     A session cookie is set so you only need to do it once.</p></body>`,
    { status: 401, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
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
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
