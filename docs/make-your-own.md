# Make your own bot from this one

How to turn this repo into a bot of your own: a different genre, account and Cloudflare setup, sharing nothing
with the original. [README](../README.md) explains what each feature does; this page is only the steps.

- [What you need](#what-you-need)
- [1. Copy the repo](#1-copy-the-repo)
- [2. Change what makes it this bot](#2-change-what-makes-it-this-bot)
- [3. Add your credentials](#3-add-your-credentials)
- [4. Create the storage and deploy](#4-create-the-storage-and-deploy)
- [5. Build the lyric corpus](#5-build-the-lyric-corpus)
- [6. Watch it, then go live](#6-watch-it-then-go-live)
- [7. Lock down the dashboard](#7-lock-down-the-dashboard)
- [8. Deploy on merge](#8-deploy-on-merge)
- [Quoting something other than songs](#quoting-something-other-than-songs)
- [Taking one part into a bot you already have](#taking-one-part-into-a-bot-you-already-have)

## What you need

- **A Bluesky account just for the bot**, and an app password for it (Settings → Privacy and Security → App
  Passwords). Say in its bio that it is a bot and who runs it.
- **A Cloudflare account on the Workers Paid plan.** The Free plan allows 50 outside requests per run, and a
  corpus build makes several for every band, so the full list can't be harvested there. Free also allows only 5
  Cron Triggers per account; this bot uses all 5.
- **Node 22.13 or newer**, and `bash` with `curl`.

## 1. Copy the repo

```bash
git clone https://github.com/blueDog-Consulting/pop-punk-bluesky.git my-lyric-bot
cd my-lyric-bot
git remote remove origin    # then add your own
npm install
```

## 2. Change what makes it this bot

Do this before any `cf.sh` command. The names below decide which storage is created, and each must match in both
places it appears.

| File | Change | To |
| --- | --- | --- |
| `wrangler.jsonc` | `name` | Your Worker's name. The KV namespace is named after it |
| `wrangler.jsonc` | `DRY_RUN` | `"true"`. **It ships as `"false"`, which posts publicly from the first cron** |
| `wrangler.jsonc` and `scripts/cf.sh` | `database_name` and `D1_NAME` | One new database name, the same in both |
| `wrangler.jsonc` and `scripts/cf.sh` | `index_name` and `VECTORIZE_INDEX` | One new index name, the same in both |
| `data/bands.json` | `bands` | Your bands. Names only, never lyrics. `seedTracks` is an optional list of songs to fetch instead of asking MusicBrainz |
| `src/ai.ts` | `GENRE` | How the model is told what it is choosing from, such as `"1980s synth-pop"` |
| `src/dashboard.ts` | `BOT` | Dashboard name and accent colors |
| `src/lyrics/fetch.ts` | `USER_AGENT` | Your bot's name and a link to you. MusicBrainz asks for a real contact |
| `src/replies.ts` | `SIBLING_BOT_DIDS` | The DIDs of any other bots you run that answer replies. Empty the list if you have none. To look up a DID: `https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=<handle>` |

Leave `database_id` and the KV `id` alone: step 4 replaces them with yours. Until it does, they point at the
original bot's storage, which your account can't reach.

Optional: posting times are `triggers.crons` in `wrangler.jsonc` **and** `ACTIONS` in `src/index.ts`. Change both;
a test fails if they differ. The words that stop a reply are in `isSafeToAnswer` in `src/replies.ts`.

Check it before going further:

```bash
npm run typecheck && npm test
```

## 3. Add your credentials

```bash
cp .dev.vars.example .dev.vars
```

Fill in every value. The file is git-ignored and explains each one, including the permissions the Cloudflare API
token needs. For `MANUAL_TRIGGER_KEY`, use the output of `openssl rand -hex 32`.

```bash
./scripts/cf.sh whoami    # must name your account
```

## 4. Create the storage and deploy

```bash
./scripts/cf.sh provision    # creates KV, D1 and Vectorize, writes the ids into wrangler.jsonc
./scripts/cf.sh schema       # creates the tables
./scripts/cf.sh secrets      # asks for the handle, the app password and MANUAL_TRIGGER_KEY
./scripts/cf.sh deploy       # typecheck and tests, then deploy
```

Give `secrets` the same `MANUAL_TRIGGER_KEY` that is in `.dev.vars`, or step 5 is refused. Commit the changed
`wrangler.jsonc`; the ids are not secret.

**Never point two bots at one KV namespace.** It holds the Bluesky login, so the second bot would post as the first.

## 5. Build the lyric corpus

Start small, then do the rest:

```bash
URL=https://my-lyric-bot.<your-subdomain>.workers.dev
./scripts/cf.sh seed "$URL" 3 3    # 3 bands, 3 songs each
./scripts/cf.sh seed "$URL"        # every band, up to 8 songs each
```

`"$URL/health"` shows how many lines are stored. Read the terms of [LRCLIB](https://lrclib.net) and
[lyrics.ovh](https://lyrics.ovh) first, and keep the quote limits: lyrics are copyrighted, and short credited
quotes are what this design relies on.

## 6. Watch it, then go live

With `DRY_RUN` on, the bot writes posts and records them on the dashboard without sending them. Open
`$URL/dashboard?key=<MANUAL_TRIGGER_KEY>` and make a few:

```bash
curl "$URL/run/post?key=$KEY"    # KEY is your MANUAL_TRIGGER_KEY
```

A 👎 retires a line for good, so this is a useful time to rate. Two things a dry run does change: a line it uses is
rested for 30 days, and a mention it "answers" is marked answered, so the live bot won't answer that one.

When you are happy, set `DRY_RUN` to `"false"` in `wrangler.jsonc` and run `./scripts/cf.sh deploy`. Then mention the
bot from another account. It checks every 3 minutes.

To stop it, set `DRY_RUN` back to `"true"` and deploy, or remove the crons in the Cloudflare dashboard.

## 7. Lock down the dashboard

Every route except `/health` needs `MANUAL_TRIGGER_KEY`. For a sign-in page in front as well, add
[Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/):

1. Protect the whole Worker, and allow only your email.
2. Add a second Access application for the path `/run/*` with a **Bypass** policy, so that `cf.sh seed` can still
   call it. The key still guards that path, so keep it long and private.

## 8. Deploy on merge

Optional. In the Cloudflare dashboard, open your Worker → Settings → Builds and connect your repo:

- **Production branch:** `main`
- **Build command:** `npm install && npm run typecheck && npm test`
- **Deploy command:** `npx wrangler deploy`
- **Build variable:** `NODE_VERSION` = `24`

Commit the provisioned `wrangler.jsonc` first. Workers Builds does not run database migrations: when a change adds
one, run `./scripts/cf.sh schema` before you merge.

## Quoting something other than songs

The matching doesn't care that the text is lyrics. It needs rows in the D1 `lyric_lines` table: a line, its place in
the work, and who and what to credit. To quote books, films or your own writing, replace `src/lyrics/fetch.ts` and the
band and track lookup in `src/lyrics/corpus.ts`, and write lines through the same `songWrite` helper. Then review
`formatSnippet` in `src/match.ts`, which writes the credit. Only quote text you have the right to use.

## Taking one part into a bot you already have

| You want | Take | It needs |
| --- | --- | --- |
| Bluesky login, posting and mention polling | `src/bluesky.ts` | KV for the session, `@atproto/api` |
| Never answering twice | `isHandled` and `markHandled` in `src/state.ts` | KV |
| Choosing the best match for a post | `src/match.ts`, `src/ai.ts` | Workers AI, Vectorize, D1 |
| Wrangler pinned to one account | `scripts/cf.sh` | `bash`, an API token |
| The dashboard | `src/dashboard.ts`, `src/analytics.ts`, `src/settings.ts` | D1 and KV, with the tables in `schema.sql` |

These files import each other and `src/env.ts`, so expect to bring small helpers along.
[docs/architecture.md](architecture.md) shows how they connect.
