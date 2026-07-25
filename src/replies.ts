import type { Env } from "./env";
import { isDryRun } from "./env";
import { listMentions, reply, type MentionNotification } from "./bluesky";
import { matchLyric, formatSnippet } from "./match";
import { getNotifCursor, setNotifCursor, isHandled, markHandled } from "./state";
import { loadSettings } from "./settings";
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
export function cleanPostText(text: string, botHandle: string): string {
  return text.replace(new RegExp(`@${botHandle}\\b`, "gi"), "").replace(/\s+/g, " ").trim();
}

export interface PollStats {
  scanned: number;
  answered: number;
  skipped: number;
}

/**
 * Poll notifications and reply to new mentions/replies with a contextual lyric.
 * Idempotent: advances the KV cursor and records handled URIs so overlapping
 * cron runs never double-reply.
 */
export async function handleMentions(env: Env): Promise<PollStats> {
  const stats: PollStats = { scanned: 0, answered: 0, skipped: 0 };
  const cursor = await getNotifCursor(env);
  const { mentions, cursor: next } = await listMentions(env, cursor);

  // Resolve settings and the downvote exclusion set once for the whole batch.
  const settings = await loadSettings(env);
  const exclude = await getDownvotedLineIds(env);

  for (const m of mentions) {
    stats.scanned++;
    if (await isHandled(env, m.uri)) {
      stats.skipped++;
      continue;
    }
    const answered = await answerOne(env, m, settings, exclude);
    if (answered) stats.answered++;
    else stats.skipped++;
    await markHandled(env, m.uri);
  }

  if (next) await setNotifCursor(env, next);
  return stats;
}

async function answerOne(
  env: Env,
  m: MentionNotification,
  settings: Awaited<ReturnType<typeof loadSettings>>,
  exclude: Set<string>,
): Promise<boolean> {
  const botHandle = env.BLUESKY_HANDLE.replace(/^@/, "");
  const text = cleanPostText(m.text, botHandle);

  if (!text || !isSafeToAnswer(text)) return false;

  const match = await matchLyric(env, text, { settings, exclude });
  if (!match) return false;

  const snippet = formatSnippet(match, settings.snippetMaxChars);
  const ref = await reply(env, snippet, { root: m.root, parent: m.parent });

  await recordPost(env, {
    uri: ref?.uri ?? null,
    cid: ref?.cid ?? null,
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
    dryRun: isDryRun(env),
    createdAt: Math.floor(Date.now() / 1000),
  });

  console.log(
    "reply:",
    JSON.stringify({
      to: m.authorHandle,
      band: match.band,
      song: match.song,
      score: match.score,
      rerankScore: match.rerankScore,
      reason: match.reason,
    }),
  );
  return true;
}
