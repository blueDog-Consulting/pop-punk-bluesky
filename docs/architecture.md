# Architecture

How `pop-punk-bluesky` fits together, in diagrams. [README](../README.md) covers setup and day-to-day use;
[AGENTS.md](../AGENTS.md) covers the rules for changing it and why they exist. The code is the authority: if
a diagram disagrees with it, fix the diagram in the same change.

- [The whole system](#the-whole-system)
- [What starts each job](#what-starts-each-job)
- [Replying to a mention](#replying-to-a-mention)
- [Publishing an original post](#publishing-an-original-post)
- [Building the lyric corpus](#building-the-lyric-corpus)
- [Where data lives](#where-data-lives)
- [Who can reach what](#who-can-reach-what)
- [From a change to the live bot](#from-a-change-to-the-live-bot)

## The whole system

One Cloudflare Worker does everything. There is no other server, no queue and no external AI key.

```mermaid
flowchart LR
  subgraph triggers["What wakes it"]
    cron["Cron Triggers"]
    owner["Owner's browser"]
    cfsh["scripts/cf.sh"]
  end

  access{{"Cloudflare Access"}}

  subgraph worker["Worker: pop-punk-bluesky"]
    index["index.ts<br/>ACTIONS registry, routes, auth"]
    replies["replies.ts<br/>mentions"]
    original["originalPost.ts<br/>scheduled posts"]
    corpus["lyrics/*<br/>corpus jobs"]
    match["match.ts + ai.ts<br/>choose and compose"]
    bluesky["bluesky.ts<br/>the only send path"]
    dash["dashboard.ts + analytics.ts"]
  end

  subgraph cloudflare["Cloudflare bindings"]
    ai["AI<br/>Workers AI"]
    vec["LYRICS_INDEX<br/>Vectorize: pop-punk-lyrics"]
    d1[("DB<br/>D1: pop_punk_bluesky")]
    kv[("STATE<br/>KV")]
  end

  subgraph outside["Outside services"]
    bsky["Bluesky"]
    lyrics["MusicBrainz, LRCLIB,<br/>lyrics.ovh"]
  end

  cron --> index
  owner --> access --> index
  cfsh -->|"/run/* with key"| index
  index --> replies & original & corpus & dash
  replies --> match
  original --> match
  replies --> bluesky
  original --> bluesky
  bluesky <--> bsky
  corpus --> lyrics
  corpus --> ai & vec & d1
  match --> ai & vec & d1 & kv
  bluesky --> kv
  dash --> d1 & kv
```

The other bots on the account ([bluesky-grunge-bot](https://github.com/blueDog-Consulting/bluesky-grunge-bot) and
[serverless-social-bot](https://github.com/jerdog/serverless-social-bot)) have their own Worker, KV and
databases. **Never share a KV, D1 or Vectorize resource between bots.** KV holds the Bluesky session, so a
shared namespace makes one bot post as the other.

## What starts each job

Cron times are UTC. Each schedule is written in both `wrangler.jsonc` and `ACTIONS` in `src/index.ts`, and
`crons.test.ts` fails if they differ.

| Action | Schedule | What it does |
| --- | --- | --- |
| `poll` | Every 3 minutes | Answers new mentions and replies |
| `post` | Daily at 15:00 and 21:00 | Publishes one original post |
| `refresh` | Mondays at 04:00 | Harvests lyrics, then indexes up to 2,000 waiting lines |
| `embed` | Daily at 05:00 | Indexes up to 10,000 more waiting lines and reports how many remain |
| `build-corpus` | Manual | Harvests lyrics without indexing them |
| `backfill-positions` | Manual | Gives a position to lines stored before positions existed |

Every action can also be run by hand at `/run/<action>`. Each firing, cron or manual, is recorded in the D1
`runs` table by `withRun` and shows up under **Recent runs** on the dashboard.

## Replying to a mention

```mermaid
flowchart TD
  start["poll cron, every 3 min"] --> list["Read mentions and replies<br/>from the last 24 hours,<br/>newest page first"]
  list --> sib{"From one of<br/>our own bots?"}
  sib -->|yes| ignore["Ignore"]
  sib -->|no| handled{"handled: flag<br/>in KV?"}
  handled -->|yes| ignore
  handled -->|no| safe{"Has text and passes<br/>the safety filter?"}
  manual["Dashboard: Reply to a post"] --> safe
  safe -->|no| skip["No reply"]
  safe -->|yes| embed["Embed the post<br/>AI_EMBED_MODEL"]
  embed --> query["Vectorize: closest lines<br/>MATCH_TOP_K, minus downvoted"]
  query --> any{"Any lines?"}
  any -->|no| nomatch["No reply: no-match"]
  any -->|yes| judge["Clef scores every line<br/>AI_TEXT_MODEL"]
  any -->|yes| rerank["Reranker orders every line<br/>AI_RERANK_MODEL"]
  judge --> pick["Best line not used in 30 days.<br/>Reranker breaks ties, and decides<br/>if Clef gives no answer"]
  rerank --> pick
  pick --> compose["Grow into a passage<br/>and add the credit"]
  compose --> send["Publish the reply"]
  send --> record["Save to D1 posts,<br/>mark the line recent in KV"]
  record --> mark["Set the handled: flag"]
  skip --> mark
  nomatch --> mark
```

- **A manual reply** follows the same path from the safety filter on. It also checks the `handled:` flag,
  unless **reply again** is ticked, and may target a sibling bot.
- **A bad model answer costs quality, not the reply.** If Clef fails, the reranker's order is used; if that
  fails too, the vector order is.
- **A skipped mention is final.** Empty, unsafe and no-match mentions are all marked handled by the poller.
- **An error on one mention does not block the rest.** It is counted as `errored` and marked handled, because
  the failure may have come after the reply went out.
- **`DRY_RUN`** stops only the publish step. Flags and records are still written.

### How a passage is built

```mermaid
flowchart LR
  line["Chosen line<br/>at position N"] --> back["Add N-1, N-2, ..."]
  back --> stop{"Gap in positions,<br/>8 lines, or<br/>out of characters?"}
  stop -->|no| back
  stop -->|yes| lead{"Added any<br/>earlier line?"}
  lead -->|yes| done["Quote ends on<br/>the chosen line"]
  lead -->|no| fwd["Add N+1, N+2, ...<br/>under the same limits"]
  fwd --> done2["Quote starts on<br/>the chosen line"]
```

A gap means a line was dropped at harvest, so the lines on either side are not neighbours in the song. The
builder never crosses one.

## Publishing an original post

```mermaid
flowchart LR
  cron["post cron<br/>15:00 and 21:00 UTC"] --> rows["16 random indexed lines from D1,<br/>minus downvoted"]
  rows --> fresh["First one not<br/>used in 30 days"]
  fresh --> compose["Same passage<br/>and credit step"]
  compose --> send["Publish"]
  send --> record["Save to D1 posts,<br/>mark the line recent in KV"]
```

No AI model is called here. If all 16 lines are recent, nothing is posted that time.

## Building the lyric corpus

```mermaid
flowchart TD
  bands["data/bands.json<br/>79 band names"] --> tracks["Track titles: seedTracks,<br/>or MusicBrainz"]
  tracks --> cache{"Song asked for in<br/>the last 30 days?"}
  cache -->|yes| skip["Skip"]
  cache -->|no| fetch["LRCLIB, then lyrics.ovh"]
  fetch --> extract["extractLines: number every sung line,<br/>drop repeats and over-long ones"]
  extract --> d1[("D1 lyric_lines<br/>embedded = 0")]
  d1 --> embed["embedPending<br/>candidate lines only"]
  embed --> vec["Vectorize"]
  embed --> flag["embedded = 1"]
```

`refresh` harvests every band and then indexes up to 2,000 lines. The daily `embed` job clears whatever is left.
Until a line is indexed, neither a reply nor an original post can use it. Building only ever adds: removing a
band from `data/bands.json` does not delete its lines.

Lines under 12 characters are stored so passages have no holes, but are never indexed or matched on their own.
Lyric text lives only in D1 and Vectorize. **Never commit any to the repo.**

## Where data lives

### D1

```mermaid
erDiagram
  bands ||--o{ songs : has
  songs ||--o{ lyric_lines : has
  lyric_lines |o..o{ posts : "quoted in (line_id, not enforced)"

  bands {
    int id PK
    text name UK
    text mbid
  }
  songs {
    int id PK
    int band_id FK
    text title
    text source "lrclib or lyrics.ovh"
    int fetched_at
  }
  lyric_lines {
    text id PK "hash, also the Vectorize id"
    int song_id FK
    text line
    int pos "place in the song"
    int candidate "1 = may be matched"
    int embedded "1 = in Vectorize"
  }
  posts {
    int id PK
    text uri
    text kind "reply or original"
    text text "exactly what was posted"
    text line_id
    text pick_reason
    text text_model
    int dry_run
    int vote "-1, 0 or 1"
  }
  runs {
    int id PK
    text kind "action name"
    text trigger "cron or manual"
    int ok
    text stats "JSON"
    text error
  }
  fetch_cache {
    text cache_key PK "source:artist:title"
    text status "hit or miss"
    int fetched_at
  }
  schema_migrations {
    text filename PK
    int applied_at
  }
```

Main columns only; [`schema.sql`](../schema.sql) has them all. A 👎 sets `posts.vote` to -1, and every query
that picks lines leaves out any line with a downvoted post.

### KV (`STATE`)

| Key | Holds | Expires |
| --- | --- | --- |
| `bsky:session` | The signed-in Bluesky session. Decides which account the bot posts as | Never |
| `handled:<post uri>` | This post has been dealt with | 30 days |
| `recent:<line id>` | This line was quoted recently | 30 days |
| `settings:overrides` | Tuning values saved on the dashboard | Never |

An old `bsky:notif_cursor` key may still be there. Nothing reads it.

### Vectorize (`pop-punk-lyrics`)

One 1024-number vector per candidate line. The id is `lyric_lines.id`, and the metadata carries the line, band
and song, so replies are matched without reading the line from D1.

## Who can reach what

```mermaid
flowchart TD
  req["Request to the Worker"] --> path{"Path?"}
  path -->|"/run/*"| key{"?key= or cookie matches<br/>MANUAL_TRIGGER_KEY?"}
  key -->|no| deny["401"]
  key -->|yes| run["Run the action"]
  path -->|"/dashboard"| dash{"Access sign-in, or<br/>cookie or key valid?"}
  dash -->|no| deny
  dash -->|yes| cookie["Set the session cookie,<br/>show the page"]
  path -->|"/api/*"| key2{"Cookie or<br/>key valid?"}
  path -->|"/health"| health["Status, no key needed"]
  key2 -->|no| deny
  key2 -->|yes| api["Vote, settings, reply-to"]
```

This is what the code checks. [Cloudflare Access](make-your-own.md#7-lock-down-the-dashboard) can add a sign-in
in front, but its rules live in Zero Trust, not in this repo. Keep `MANUAL_TRIGGER_KEY` long and private:
`/run/post` publishes publicly. Crons do not go through Access.

## From a change to the live bot

```mermaid
flowchart LR
  branch["Push a branch"] --> ci["GitHub Actions: typecheck,<br/>tests, migration test"]
  ci --> pr["Pull request"]
  pr --> mig{"New migration?"}
  mig -->|yes| schema["First, from your machine:<br/>./scripts/cf.sh schema"]
  mig -->|no| merge["Merge to main"]
  schema --> merge
  merge --> build["Automatic deploy:<br/>typecheck and tests"]
  build -->|pass| live["Deployed: live bot"]
  build -->|fail| old["Previous version<br/>keeps running"]
```

There is no staging, so **a merge to `main` changes what the public account does**. The automatic deploy does not
run migrations. `./scripts/cf.sh deploy` still deploys from your own machine.
