# pop-punk-bluesky

A Bluesky bot that lives on Cloudflare and replies to posts with a **contextually-fitting lyric snippet from a
2000s pop-punk song** — and posts original pop-punk lines on a schedule.

When someone @mentions the bot, it reads their post, finds the lyric line that best fits the vibe using
**Cloudflare Workers AI + Vectorize** semantic search, and replies with a short, attributed snippet
(`— Band, "Song"`). No external AI keys required — everything runs on the Cloudflare stack.

## How it works

```
@mention ─▶ embed post ─▶ Vectorize top-25 ─▶ cross-encoder rerank to 4 ─▶ LLM picks best ─▶ reply w/ credit
   cron  ─▶ pick a corpus line ─▶ original post w/ credit
   cron  ─▶ build/refresh corpus: MusicBrainz tracks ─▶ lyrics API ─▶ short lines ─▶ Vectorize + D1
```

- **Workers AI** — `@cf/qwen/qwen3-embedding-0.6b` for embeddings,
  `@cf/baai/bge-reranker-base` to re-score candidates, and `@cf/google/gemma-4-26b-a4b-it` to choose the
  best-fitting line.

Retrieval is deliberately two-stage. Vector search alone compares embeddings computed independently, so it
returns lines that are *topically* near the post; the cross-encoder reads the post and each candidate
*together* and is much better at judging which line actually lands. Reranking costs a fraction of an LLM call,
so widening Vectorize recall to 25 and letting the reranker discard the near-misses improves quality while
keeping the LLM prompt short.
- **Vectorize** — semantic index over short candidate lyric lines.
- **D1** — band/song metadata, the lyric-line corpus, and a fetch cache.
- **KV** — Bluesky session tokens, the notification cursor, and dedupe sets.
- **Cron Triggers** — reply polling, scheduled posts, weekly corpus refresh.

### About lyrics & copyright

Full song lyrics are copyrighted, and the major lyrics sites forbid scraping in their terms. This project is
deliberately conservative:

- It fetches from **ToS-permissible lyrics APIs** — [LRCLIB](https://lrclib.net) (primary) and
  [lyrics.ovh](https://lyrics.ovh) (fallback) — rather than scraping HTML.
- It stores only **short individual lines** internally to power matching, and only ever **posts a short,
  attributed snippet** (default ≤ 150 chars, capped again at Bluesky's 300-grapheme limit).
- It never re-posts full lyrics. Review each source's terms before deploying, and keep snippets short.

## Project layout

```
src/index.ts          Worker entry: cron router + guarded manual HTTP routes
src/bluesky.ts        Auth (session cached in KV, auto-refresh), post/reply with richtext facets, notifications
src/ai.ts             Workers AI: embeddings + best-line selection
src/match.ts          embed post → Vectorize query → AI pick → attributed snippet
src/replies.ts        Notification handling, safety filter, reply composition
src/originalPost.ts   Scheduled original posts with recent-use dedupe
src/lyrics/fetch.ts   LRCLIB + lyrics.ovh clients, short-line extraction, D1-cached
src/lyrics/corpus.ts  Corpus build/refresh (MusicBrainz → lyrics → Vectorize + D1)
src/state.ts          KV + D1 helpers
data/bands.json       Curated 2000s pop-punk band list (metadata only — no lyrics)
schema.sql            D1 schema
```

## Setup

Requires Node 18+ and a Cloudflare account with Workers AI, Vectorize, D1, and KV.

```bash
npm install
npx wrangler login
```

### 1. Create the Bluesky bot account

Create a dedicated account for the bot, then generate an **App Password** (Settings → Privacy and Security →
App Passwords). Use the app password — never the account password.

### 2. Create the Cloudflare resources

```bash
# KV namespace
npx wrangler kv namespace create STATE

# D1 database, then apply the schema
npx wrangler d1 create pop_punk_bluesky
npx wrangler d1 execute pop_punk_bluesky --file=./schema.sql --remote

# Vectorize index (must match the embedding model's 1024 dims)
npx wrangler vectorize create pop-punk-lyrics --dimensions=1024 --metric=cosine
```

Copy the returned **KV id** and **D1 database_id** into `wrangler.jsonc` (replace the `REPLACE_WITH_*`
placeholders).

### 3. Set secrets

```bash
npx wrangler secret put BLUESKY_HANDLE          # e.g. your-bot.bsky.social
npx wrangler secret put BLUESKY_APP_PASSWORD    # the app password from step 1
npx wrangler secret put MANUAL_TRIGGER_KEY      # a long random string; guards the /run/* routes
```

### 4. Seed the corpus and deploy

```bash
npx wrangler deploy

# Build the lyric corpus (repeat until it stops adding lines), then embed:
curl "https://<your-worker>.workers.dev/run/build-corpus?key=$MANUAL_TRIGGER_KEY"
curl "https://<your-worker>.workers.dev/run/embed?key=$MANUAL_TRIGGER_KEY"
```

The bot starts in **`DRY_RUN` mode** (composes and logs posts without sending). Watch a full cron cycle with
`npx wrangler tail`, then flip it live by setting `DRY_RUN` to `"false"` in `wrangler.jsonc` and redeploying.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in your values (git-ignored)
npm run dev
```

Manual routes (all require `?key=<MANUAL_TRIGGER_KEY>`):

| Route | Does |
| --- | --- |
| `GET /health` | Status + corpus line count + dry-run flag |
| `GET /run/build-corpus[&maxBands=&tracksPerBand=]` | Fetch tracks + lyric lines into D1 |
| `GET /run/embed` | Embed pending lines into Vectorize |
| `GET /run/poll` | Poll notifications and reply to mentions |
| `GET /run/post` | Publish one original post |

## Scripts

```bash
npm test          # vitest unit tests
npm run typecheck # tsc --noEmit
npm run dev       # wrangler dev
npm run deploy    # wrangler deploy
```

## Configuration

Tune in `wrangler.jsonc` without code changes:

- **`triggers.crons`** — poll interval, post time, corpus-refresh schedule.
- **`DRY_RUN`** — `"true"` (default) logs instead of posting.
- **`AI_TEXT_MODEL` / `AI_EMBED_MODEL` / `AI_RERANK_MODEL`** — Workers AI model ids (keep embed dims in sync
  with the Vectorize index — currently 1024).
- **`MATCH_TOP_K`** — Vectorize recall width (candidates fed to the reranker).
- **`RERANK_TOP_N`** — how many reranked lines the LLM chooses from.
- **`SNIPPET_MAX_CHARS`** — max snippet length (kept short for copyright safety).

Add or remove bands in `data/bands.json` (metadata only) and re-run `build-corpus`.
