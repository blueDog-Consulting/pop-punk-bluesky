# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What this is

A Bluesky bot running on **Cloudflare Workers** that:

1. Replies to posts that **@mention it** with a contextually-fitting **2000s pop-punk / emo lyric snippet**.
2. Publishes **original posts** built from those lyrics on a schedule.

The contextual match runs entirely on the Cloudflare stack — no external LLM key. See `README.md` for setup/deploy.

## Golden rule: lyrics & copyright

This is the most important constraint in the project. **Do not weaken it without explicit user instruction.**

- Full song lyrics are copyrighted; major lyrics sites forbid scraping. This project fetches from
  **ToS-permissible APIs only** — LRCLIB (primary) and lyrics.ovh (fallback) — never HTML scraping.
- Only **short, attributed snippets** are ever posted (`SNIPPET_MAX_CHARS`, default 150; hard-capped again at
  Bluesky's 300-grapheme limit), always credited as the line followed by an em-dash, band, and song.
- Lyric lines are stored internally (D1 + Vectorize) **only to power matching** — never re-post full lyrics.
- **Never commit lyric text to the repo.** `data/bands.json` holds band *names* only; all lyric content is
  fetched at runtime into D1/Vectorize (which are not in git). Do not hardcode lyrics in source, tests, or
  fixtures — tests use synthetic invented lines.

## Architecture

Single TypeScript Worker, cron-driven. Two entry points in `src/index.ts`:

- `scheduled(event)` — routes by `event.cron` to: notification poll, original post, corpus refresh.
- `fetch(request)` — `/health` plus guarded `/run/*` manual triggers (require `?key=<MANUAL_TRIGGER_KEY>`).

Cloudflare bindings (see `wrangler.jsonc` / `src/env.ts`):

| Binding | Purpose |
| --- | --- |
| `AI` | Workers AI — embeddings + best-line selection |
| `LYRICS_INDEX` | Vectorize — semantic search over lyric lines |
| `DB` | D1 — bands, songs, lyric_lines, fetch_cache (`schema.sql`) |
| `STATE` | KV — Bluesky session, notification cursor, dedupe sets |

### Data flow

```
reply:   @mention -> embed post -> Vectorize topK -> rerank to topN -> LLM picks -> reply w/ attribution
post:    cron -> random corpus line (recent-use dedupe) -> original post
corpus:  cron -> MusicBrainz track titles -> lyrics API -> short lines -> embed -> Vectorize + D1
```

Retrieval is two-stage on purpose: wide vector recall (`MATCH_TOP_K`), then a cross-encoder
(`AI_RERANK_MODEL`) narrows to `RERANK_TOP_N` before the LLM makes the final call. The reranker is ~20x
cheaper than an LLM call and better at relevance, so widen recall rather than trusting vector search alone.

Both `rerank()` and `pickBestLyric()` **degrade instead of throwing** — reranker failure falls back to vector
order, and an unparseable LLM response falls back to the top candidate. Preserve that: a bad model response
should cost reply quality, never drop the reply.

The pick is requested with **Workers AI structured output** (`response_format: json_schema`), so the
`{choice, reason}` shape is enforced by the platform. If the model rejects that parameter the call is retried
once without it — keep that degradation path: it's what makes the model id in `wrangler.jsonc` swappable
without knowing whether a given model supports JSON mode.

The configured text model also has a **thinking mode**, so the text path remains defensive: `parseChoice()`
strips `<think>` blocks and takes the *last* committed JSON object, and `readChoice()` handles the object /
string / top-level shapes. Don't "simplify" these back to a first-match regex — they're the fallback for
models that ignore the schema.

## Module map

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Cron router + guarded HTTP routes |
| `src/env.ts` | `Env` interface + `isDryRun`/`snippetMaxChars`/`matchTopK` helpers |
| `src/bluesky.ts` | Auth (session cached in KV, auto-refresh on 401), `post`/`reply` w/ richtext facets, `listMentions` |
| `src/ai.ts` | `embed`/`embedMany`, `rerank`, `pickBestLyric` (+ `parseChoice`) |
| `src/match.ts` | `matchLyric` (embed -> query -> rerank -> pick) + `formatSnippet` |
| `src/analytics.ts` | `recordPost`/`startRun`/`finishRun`, `setVote`, dashboard queries, `bskyUrl` |
| `src/dashboard.ts` | `renderDashboard` — server-rendered HTML, inline CSS/JS |
| `src/settings.ts` | `loadSettings`/`saveSettings` — KV overrides over env defaults |
| `src/replies.ts` | `handleMentions`, safety filter (`isSafeToAnswer`), `cleanPostText` |
| `src/originalPost.ts` | `publishOriginal` w/ recent-use dedupe |
| `src/lyrics/fetch.ts` | LRCLIB + lyrics.ovh clients, `extractLines`, D1-cached |
| `src/lyrics/corpus.ts` | `buildCorpus`, `embedPending`, `lineId` |
| `src/state.ts` | KV + D1 helpers |
| `data/bands.json` | Curated 2000s pop-punk/emo band list (names only) |

## Commands

```bash
npm install
npm test          # vitest run (one-shot; do NOT rely on the vitest UI server)
npm run typecheck # tsc --noEmit — must stay clean
npm run dev       # wrangler dev (local D1/Vectorize/KV)
npm run deploy    # wrangler deploy
```

Always run `npm test` and `npm run typecheck` before committing; both must pass.

## Conventions

- **Runtime deps are precious.** The only production dependency is `@atproto/api`. Everything else is dev
  tooling (wrangler, vitest, types). Don't add runtime deps without a strong reason — Workers bundle size and
  cold-start matter, and more deps means more audit surface.
- **`DRY_RUN` defaults to `"true"`** — code composes and logs posts/replies instead of sending. Preserve this
  default; never make the bot post by default in tests or examples.
- **Idempotency is required.** Overlapping crons and retries must never double-reply or double-post. Use the
  KV dedupe helpers (`isHandled`/`markHandled`, `wasRecentlyPosted`/`markRecentlyPosted`) and the notification
  cursor. When adding flows, key new work in KV/D1 similarly.
- **Config over code.** Model ids and cron cadences live in `wrangler.jsonc` vars so they change without a code
  edit. Keep the embedding model's dimensions in sync with the Vectorize index (currently 1024).
- **Tunables live in `settings.ts`'s `SPEC` table.** `matchTopK`, `rerankTopN`, and `snippetMaxChars` are
  dashboard-editable: the env var is the default and a KV entry overrides it. `SPEC` is the single source of
  truth — the `Settings` type, clamp bounds, env parsing, and the dashboard form fields are all derived from
  it, so a new tunable is one `SPEC` entry plus a `wrangler.jsonc` var. `env.ts` deliberately does **not**
  export accessors for these; read them via `loadSettings(env)` / `resolveSettings(env)`. Resolve **once per
  run** and thread them down (see `handleMentions`), not per item.
- **`formatSnippet` and `fetchLines` take `maxChars` as a required argument.** No default — a default would
  silently disable the copyright cap for any caller that forgot it.
- **Analytics must never break the work.** `startRun`/`finishRun`/`getDownvotedLineIds` all swallow errors by
  design. A dashboard or D1 problem should cost visibility, never a reply.
- **A 👎 is functional, not decorative.** Line eligibility is enforced at the source: `getRandomLyricLines`
  excludes downvoted lines **in SQL**, so any future line consumer inherits the filter. `matchLyric` also
  filters its Vectorize results — that one is unavoidable, since Vectorize can't express the predicate.
- **Run bookkeeping goes through `withRun(env, kind, trigger, fn)`.** Cron and the manual `/run/*` path both
  use it, so run accounting can't drift between them. `JOBS` in `index.ts` is the one definition of what each
  job does and which cron fires it.
- **Escape everything rendered.** Post text and handles are attacker-controlled (anyone can @mention the bot).
  All dashboard interpolation goes through `esc()`.
- **Secrets** (`BLUESKY_HANDLE`, `BLUESKY_APP_PASSWORD`, `MANUAL_TRIGGER_KEY`) come from `wrangler secret` /
  `.dev.vars` (git-ignored). Never commit them or add them to `wrangler.jsonc`.
- **Tests** live beside source as `*.test.ts`, use `vitest`, mock all bindings, and use synthetic lyric text.

## Git / workflow

- Default working branch for agent tasks: `claude/bluesky-pop-punk-bot-w6kwr6`. `main` holds the source of
  truth.
- Do **not** open a PR unless explicitly asked.
- Changing the repo's **default branch** is a GitHub *setting* — not doable via the available tools; it needs a
  manual toggle in Settings -> Branches.

## Good first checks when starting a task

1. `npm install && npm run typecheck && npm test` — confirm a green baseline.
2. Read `README.md` (setup) and this file (constraints).
3. If touching matching/posting, re-read the **copyright** section above before writing any code.
