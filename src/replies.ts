import { botHandle, type Env } from "./env";
import { listMentions, reply, type MentionNotification } from "./bluesky";
import { matchLyric, composeQuote } from "./match";
import {
  getNotifCursor,
  setNotifCursor,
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

export interface PollStats {
  scanned: number;
  answered: number;
}

/**
 * Poll notifications and reply to new mentions/replies with a contextual lyric.
 * Idempotent: advances the KV cursor and records handled URIs so overlapping
 * cron runs never double-reply.
 */
export async function handleMentions(env: Env): Promise<PollStats> {
  // Settings and the downvote set don't depend on the mention list, so start them
  // first and let them resolve behind the Bluesky round trip. Both are resolved
  // once for the whole batch, not per mention.
  const settingsP = loadSettings(env);
  const excludeP = getDownvotedLineIds(env);

  const cursor = await getNotifCursor(env);
  const { mentions, cursor: next } = await listMentions(env, cursor);
  const [settings, exclude] = await Promise.all([settingsP, excludeP]);
  const handle = botHandle(env);

  // The dedupe checks are independent of each other — one batch, not N serial reads.
  const alreadyHandled = await Promise.all(mentions.map((m) => isHandled(env, m.uri)));

  let scanned = 0;
  let answered = 0;
  const marks: Array<Promise<void>> = [];

  for (const [i, m] of mentions.entries()) {
    scanned++;
    if (alreadyHandled[i]) continue;
    if ((await replyToPost(env, m, settings, exclude, handle)).replied) answered++;
    // Nothing later in the loop depends on the mark landing; it is awaited before
    // the cursor advances, which is what keeps the run idempotent.
    marks.push(markHandled(env, m.uri));
  }

  await Promise.all(marks);
  // Only when it actually moved. Bluesky returns a cursor on every call, so writing
  // unconditionally spent a KV write on every poll however quiet — the cost that
  // scales with cron frequency rather than with how much there is to do.
  if (next && next !== cursor) await setNotifCursor(env, next);
  return { scanned, answered };
}

export interface ReplyOutcome {
  replied: boolean;
  /** Why not, when `replied` is false — surfaced by the manual route. */
  reason?: "empty" | "unsafe" | "no-match";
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
): Promise<ReplyOutcome> {
  const text = cleanPostText(m.text, handle);

  if (!text) return { replied: false, reason: "empty" };
  if (!isSafeToAnswer(text)) return { replied: false, reason: "unsafe" };

  const match = await matchLyric(env, text, settings, exclude);
  if (!match) return { replied: false, reason: "no-match" };

  const snippet = await composeQuote(env, match, settings);
  const ref = await reply(env, snippet, { root: m.root, parent: m.parent });

  // Retire the line for a while, the same way an original post does. Without this
  // the reply path is a pure function of the post text, so every similar mention
  // gets answered with the identical words — and re-running the same post always
  // returns the same line.
  await markRecentlyPosted(env, match.id);

  await recordPost(env, {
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
  });

  return {
    replied: true,
    snippet,
    band: match.band,
    song: match.song,
    uri: ref?.uri,
  };
}
