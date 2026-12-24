import { botHandle, type Env } from "./env";
import { listMentions, reply, type MentionNotification } from "./bluesky";
import { matchLyric, composeQuote } from "./match";
import {
  isHandled,
  markHandled,
  markRecentlyPosted,
} from "./state";
import { loadSettings, type Settings } from "./settings";
import { getDownvotedLineIds, recordPost } from "./analytics";

// Lightweight guardrail: skip posts that look abusive/NSFW so the bot never
// engages with them. Not a moderation system — just a courtesy filter.
const BLOCKED = [
  "nazi",
  "kys",
  "kill yourself",
  "slur", // placeholder token; extend with your own denylist as needed
];

export function isSafeToAnswer(text: string): boolean {
  const t = text.toLowerCase();
  return !BLOCKED.some((w) => t.includes(w));
}

/** Strip a leading @mention of the bot so it doesn't skew the contextual match. */
export function cleanPostText(text: string, handle: string): string {
  return text
    .replace(new RegExp(`@${handle}\\b`, "gi"), "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * How far back a poll looks. Must stay well below the 30-day life of a `handled:`
 * flag: past that, an already-answered mention looks new and gets a second reply.
 */
export const MENTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Our own other bots, which the poller never answers. Each answers replies to its
 * posts, so two of them in one thread would answer each other forever, in public.
 * The manual reply route can still target them.
 */
export const SIBLING_BOT_DIDS = new Set<string>([
  "did:plc:5dpkeci4oeiihjhwvpamh3cq", // pop-punk-bot.bsky.social
  "did:plc:5p6iao2ysk75s2s4mci7hmbw", // grungebot.bsky.social
  "did:plc:dqf6v66ln6vdvinelyajjzpb", // iamjerbot.bsky.social
]);

export interface PollStats {
  scanned: number;
  answered: number;
  /** Mentions whose reply attempt threw (e.g. an AI/model failure). Still marked
   *  handled — see the loop below — so this counts mentions given up on, not retries. */
  errored: number;
}

/**
 * Poll notifications and reply to new mentions/replies with a contextual lyric.
 * Idempotent: re-reads the last MENTION_MAX_AGE_MS on every poll and relies on the
 * `handled:` flags to skip what earlier runs dealt with.
 */
export async function handleMentions(env: Env): Promise<PollStats> {
  const mentions = (await listMentions(env, Date.now() - MENTION_MAX_AGE_MS)).filter(
    (m) => !SIBLING_BOT_DIDS.has(m.authorDid),
  );
  const handle = botHandle(env);

  // Resolved once for the whole batch, but only if there is a batch. Started
  // eagerly they cost a KV read and a D1 SELECT on every poll — and nearly every
  // poll is idle, so that was ~480 wasted round trips a day at the current cadence
  // for work no mention needed.
  let context: Promise<[Settings, Set<string>]> | undefined;
  const replyContext = () =>
    (context ??= Promise.all([loadSettings(env), getDownvotedLineIds(env)]));

  // The dedupe checks are independent of each other — one batch, not N serial reads.
  const alreadyHandled = await Promise.all(mentions.map((m) => isHandled(env, m.uri)));

  let scanned = 0;
  let answered = 0;
  let errored = 0;
  const marks: Array<Promise<void>> = [];

  for (const [i, m] of mentions.entries()) {
    scanned++;
    if (alreadyHandled[i]) continue;
    const [settings, exclude] = await replyContext();
    // One poisoned mention (a model runaway, a transient API failure) must not cost
    // every mention behind it: this loop is serial, so an unhandled exception
    // here used to strand every later mention in this batch, and again on every poll
    // after, until the same mention stopped failing. Isolate it instead.
    try {
      const outcome = await replyToPost(env, m, settings, exclude, handle, {
        alreadyChecked: true, // the batched prefetch above already answered this
      });
      if (outcome.replied) answered++;
    } catch (err) {
      errored++;
      console.error("replyToPost failed", m.uri, err);
    }
    // Mark handled either way — including on error. A mention that keeps throwing
    // would otherwise retry, and fail, forever, ahead of every mention behind it.
    //
    // Nothing later in the loop depends on the mark landing; it is awaited before
    // the run ends, which is what keeps the next poll from repeating it.
    marks.push(markHandled(env, m.uri));
  }

  await Promise.all(marks);
  return { scanned, answered, errored };
}

export interface ReplyOutcome {
  replied: boolean;
  /** Why not, when `replied` is false — surfaced by the manual route. */
  reason?: "empty" | "unsafe" | "no-match" | "already-answered";
  snippet?: string;
  band?: string;
  song?: string;
  uri?: string;
}

/**
 * Compose and send one reply. Shared by the notification poller and the manual
 * "reply to this post" route, so both take the identical path: safety filter ->
 * match -> snippet -> reply -> record.
 */
export async function replyToPost(
  env: Env,
  m: MentionNotification,
  settings: Settings,
  exclude: Set<string>,
  handle: string,
  opts: { alreadyChecked?: boolean; force?: boolean } = {},
): Promise<ReplyOutcome> {
  const text = cleanPostText(m.text, handle);

  if (!text) return { replied: false, reason: "empty" };
  if (!isSafeToAnswer(text)) return { replied: false, reason: "unsafe" };

  // Dedupe belongs on the shared path, not only in the poller. The manual route
  // had none, so pasting a URL the poller had already answered — or pasting the
  // same one twice — published a second public reply to that post.
  //
  // `alreadyChecked` lets the poller keep its batched prefetch instead of paying a
  // second read per mention; `force` makes a deliberate re-reply an explicit
  // decision rather than an omission.
  if (!opts.force && !opts.alreadyChecked && (await isHandled(env, m.uri))) {
    return { replied: false, reason: "already-answered" };
  }

  const match = await matchLyric(env, text, settings, exclude);
  if (!match) return { replied: false, reason: "no-match" };

  const snippet = await composeQuote(env, match, settings);
  const ref = await reply(env, snippet, { root: m.root, parent: m.parent });

  // Retire the line for a while, the same way an original post does. Without this
  // the reply path is a pure function of the post text, so every similar mention
  // gets answered with the identical words — and re-running the same post always
  // returns the same line.
  //
  // Concurrent with the analytics write: independent, and this sits inside the
  // serialized reply loop, whose duration is what bounds how fast the poll may run.
  await Promise.all([
    markRecentlyPosted(env, match.id),
    recordPost(env, {
      uri: ref?.uri,
      cid: ref?.cid,
      kind: "reply",
      text: snippet,
      lineId: match.id,
      bandName: match.band,
      songTitle: match.song,
      vectorScore: match.score,
      rerankScore: match.rerankScore,
      pickReason: match.reason,
      textModel: env.AI_TEXT_MODEL,
      replyToUri: m.uri,
      replyToHandle: m.authorHandle,
      replyToText: m.text,
    }),
  ]);

  return {
    replied: true,
    snippet,
    band: match.band,
    song: match.song,
      uri: ref?.uri,
  };
}
