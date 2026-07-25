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
- Only **short, attributed snippets** are ever posted (`SNIPPET_MAX_CHARS`, default 260; hard-capped again at
  Bluesky's 300-grapheme limit), always credited with an em-dash, band, and song.
- A post may quote a **contiguous passage** of up to `PASSAGE_MAX_LINES` (default 8) lines, not just one.
  This was a deliberate widening, requested for reply quality — a single line often lands without context.
  It is bounded by three limits at once: line count, `SNIPPET_MAX_CHARS`, and the platform's 300 graphemes.
  **Don't raise those bounds without being asked.** Setting `PASSAGE_MAX_LINES` to 1 restores the old
  one-line behaviour from the dashboard, with no redeploy.
- Because passages need adjacency, D1 now stores **more of each song** than the matchable lines alone
  (context-only rows, `candidate = 0`). That's a real change in what's held at rest — it is still internal,
  still never re-posted wholesale, and Vectorize still only indexes candidates.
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
reply:   @mention -> embed post -> Vectorize topK -> rerank to topN -> LLM picks
                  -> expand to passage -> reply w/ attribution
post:    cron -> random corpus line (recent-use dedupe) -> expand to passage -> original post
corpus:  cron -> MusicBrainz track titles -> lyrics API -> positioned lines -> embed -> Vectorize + D1
```

Retrieval is two-stage on purpose: wide vector recall (`MATCH_TOP_K`), then a cross-encoder
(`AI_RERANK_MODEL`) narrows to `RERANK_TOP_N` before the LLM makes the final call. The reranker is ~20x
cheaper than an LLM call and better at relevance, so widen recall rather than trusting vector search alone.

Both `rerank()` and `pickBestLyric()` **degrade instead of throwing** — reranker failure falls back to vector
order, and an unparseable LLM response falls back to the top candidate. Preserve that: a bad model response
should cost reply quality, never drop the reply.

### Gemma 4 + structured output: read before touching `pickBestLyric`

The pick is requested with **Workers AI structured output** (`response_format: json_schema`), but the schema
deliberately constrains **only the integer `choice`, via an enum of the actual candidate indices**. This is not
an oversight — Gemma 4 (26B-A4B included) has a model-level repetition bias that grammar-constrained decoding
amplifies into runaway loops, and the reported trigger is a **free-text string field in the schema**. Adding
`reason` (or any free string) back into the schema re-introduces that hazard. `reason` is explanatory only; it
is still requested in the prompt and picked up by `parseChoice` on the prose path.

Known Gemma 4 behaviours the code already absorbs — don't "fix" these by removing the fallbacks:
- **Schema silently ignored** when thinking is off → prose fallback (`parseChoice`).
- **JSON wrapped in markdown fences** → `parseChoice` extracts it (tested).
- **Thinking traces** → `parseChoice` strips `<think>` blocks and takes the *last* committed JSON object;
  `readChoice` handles the object / string / top-level response shapes.
- **`response_format` rejected outright** → one retry without it, so the model id stays swappable.

**Thinking mode cannot be disabled through the Workers AI binding.** It's driven by a `<|think|>` chat-template
token, and there is no API parameter; Cloudflare applies the template. Google's documented mitigation is to ask
for a shorter trace, which is why the system prompt ends with "Decide immediately." `repetition_penalty` and a
bounded `max_tokens` are the other guards.

If `wrangler tail` shows slow or looping picks in production, the escape hatch is config-only: set
`AI_TEXT_MODEL` to `@cf/meta/llama-3.1-8b-instruct-fp8-fast` (non-reasoning, no documented structured-output
pathology, slightly cheaper).

## Module map

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Cron router + guarded HTTP routes |
| `src/env.ts` | `Env` interface + `isDryRun`/`snippetMaxChars`/`matchTopK` helpers |
| `src/bluesky.ts` | Auth (session cached in KV, auto-refresh on 401), `post`/`reply` w/ richtext facets, `listMentions` |
| `src/ai.ts` | `embed`/`embedMany`, `rerank`, `pickBestLyric` (+ `parseChoice`) |
| `src/match.ts` | `matchLyric` (embed -> query -> rerank -> pick), `buildPassage`, `formatSnippet` |
| `src/analytics.ts` | `recordPost`/`startRun`/`finishRun`, `setVote`, dashboard queries, `bskyUrl` |
| `src/dashboard.ts` | `renderDashboard` — server-rendered HTML, inline CSS/JS |
| `src/settings.ts` | `loadSettings`/`saveSettings` — KV overrides over env defaults |
| `src/replies.ts` | `handleMentions`, `replyToPost` (shared by poller + manual route), safety filter |
| `src/originalPost.ts` | `publishOriginal` w/ recent-use dedupe |
| `src/lyrics/fetch.ts` | LRCLIB + lyrics.ovh clients, `extractLines`, D1-cached |
| `src/lyrics/corpus.ts` | `buildCorpus`, `embedPending`, `lineId` |
| `migrations/*.sql` | One `ADD COLUMN` per file; `schema.sql` can't alter a deployed table |
| `src/state.ts` | KV session/cursor/dedupe + corpus-table D1 helpers |
| `data/bands.json` | Curated 2000s pop-punk/emo band list (names only) |
| `scripts/cf.sh` | Account-pinned wrangler wrapper (provision / schema / secrets / deploy / seed) |

## Commands

```bash
npm install
npm test          # vitest run (one-shot; do NOT rely on the vitest UI server)
npm run typecheck # tsc --noEmit — must stay clean
npm run dev       # wrangler dev (local D1/Vectorize/KV)
npm run deploy    # ./scripts/cf.sh deploy
```

**Never invoke `wrangler` directly for anything that touches a remote account.** The
user has multiple Cloudflare accounts, so a bare `wrangler deploy` can hit the wrong
one via a cached OAuth session. Go through `./scripts/cf.sh`, which requires an
explicit API token + account id and confirms the target first. Real tokens live in
`.dev.vars` (git-ignored, one file per account as `.dev.vars.<profile>`) — never
read, echo, or commit them.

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
- **A gap in `pos` means "not adjacent", and must never be bridged.** `extractLines` advances `pos` for
  every sung line but drops some of them (repeats, over-long ones), so stored positions have holes.
  `buildPassage` stops at the first missing position. Bridging a hole would stitch two distant lines into a
  quote that was never sung — the one bug in this feature that puts words in a band's mouth, so the gap
  check is load-bearing, not defensive. `extractLines` must keep advancing `pos` before its filters.
- **De-duplication in `extractLines` is a correctness constraint, not a nicety.** `lineId` hashes
  (band, song, line), so keeping a repeated chorus line twice would collide on the primary key.
- **Passages grow backwards.** The quote should land on the line the matcher chose; filling the budget
  forwards would bury it mid-quote. Forward growth is a fallback for a match with no lead-in.
- **Schema changes need a `migrations/*.sql` file as well as a `schema.sql` edit.** `schema.sql` is all
  `CREATE TABLE IF NOT EXISTS`, so it cannot alter a deployed table. One `ADD COLUMN` per file — `cf.sh`
  reads `duplicate column name` / `no such table` as "nothing to do", and that is only sound with one
  statement per file. Migrations run *before* `schema.sql`, since `schema.sql` indexes what they add.
- **`formatSnippet` and `fetchLines` take `maxChars` as a required argument.** No default — a default would
  silently disable the copyright cap for any caller that forgot it.
- **Analytics must never break the work.** `startRun`/`finishRun`/`getDownvotedLineIds` all swallow errors by
  design. A dashboard or D1 problem should cost visibility, never a reply.
- **One reply path.** `replyToPost()` is the single compose-and-record chain; the notification poller and the
  manual `/api/reply-to` route both go through it, and `resolvePostTarget()` turns a pasted URL into the same
  `MentionNotification` shape the poller produces. Don't fork a second path for manual replies — the safety
  filter, snippet cap, DRY_RUN gate and analytics recording all live on this one.
- **A 👎 is functional, not decorative.** Line eligibility is enforced at the source: `getRandomLyricLines`
  and `getPassageContext` exclude downvoted lines **in SQL**, so any future line consumer inherits the
  filter. `matchLyric` also filters its Vectorize results — that one is unavoidable, since Vectorize can't
  express the predicate. A downvoted line is excluded as *context* too, not just as the headline: "a 👎
  retires the line" is a simpler promise to keep than one with an exception in it.
- **Run bookkeeping goes through `withRun(env, kind, trigger, fn)`.** Cron and the manual `/run/*` path both
  use it, so run accounting can't drift between them. `JOBS` in `index.ts` is the one definition of what each
  job does and which cron fires it.
- **Escape everything rendered.** Post text and handles are attacker-controlled (anyone can @mention the bot).
  All dashboard interpolation goes through `esc()`.
- **`lineId` is a persisted-data contract.** Its output keys the Vectorize index, `posts.line_id` (which is what
  makes a thumbs-down retire a line), and the `recent:<id>` KV flags. Changing the hash orphans all of them, so
  it is pinned by a **golden test** in `src/lyrics/corpus.test.ts` — fix the code, never the expectation. The
  separator must stay a unicode **escape**, never a literal control byte: a raw NUL makes the file binary to
  grep and diff (this already happened once).
- **One agent per invocation.** `getAgent` memoizes on a `WeakMap<Env, ...>` because `resumeSession` is a network
  call that also writes KV; without it a 25-mention poll paid 26 round trips. Don't call the SDK's session
  methods outside `bluesky.ts`.
- **`bluesky.ts` owns the platform.** `POST_MAX_GRAPHEMES` and the DRY_RUN send gate live there. `publish()` is
  the single send choke point — `post`/`reply` are one-line aliases, so anything added to the send path (rate
  limiting, retries, metrics) is added once.
- **D1 writes in loops go through `env.DB.batch()`.** A corpus build inserts thousands of lines; one statement
  per round trip does not fit a cron invocation. D1 caps bound parameters at 100 per statement, so prefer
  `batch()` over multi-row `VALUES`, and `json_each(?)` over an `IN (?,?,...)` list.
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
