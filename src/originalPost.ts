import type { Env } from "./env";
import { isDryRun } from "./env";
import { post } from "./bluesky";
import { formatSnippet } from "./match";
import { getRandomLyricLine, wasRecentlyPosted, markRecentlyPosted } from "./state";
import { getDownvotedLineIds, recordPost } from "./analytics";
import { loadSettings } from "./settings";

/**
 * Publish one original post built from a random corpus line, avoiding lines used
 * recently and lines that were previously downvoted. Returns the chosen line's
 * id, or null if nothing suitable was found.
 */
export async function publishOriginal(env: Env, maxAttempts = 8): Promise<string | null> {
  const downvoted = await getDownvotedLineIds(env);
  const settings = await loadSettings(env);

  for (let i = 0; i < maxAttempts; i++) {
    const row = await getRandomLyricLine(env);
    if (!row) return null; // empty corpus
    if (downvoted.has(row.id)) continue; // feedback: don't reuse a panned line
    if (await wasRecentlyPosted(env, row.id)) continue;

    const snippet = formatSnippet(
      { line: row.line, band: row.band_name, song: row.song_title },
      settings.snippetMaxChars,
    );
    const ref = await post(env, snippet);
    await markRecentlyPosted(env, row.id);

    await recordPost(env, {
      uri: ref?.uri ?? null,
      cid: ref?.cid ?? null,
      kind: "original",
      text: snippet,
      lineId: row.id,
      bandName: row.band_name,
      songTitle: row.song_title,
      dryRun: isDryRun(env),
      createdAt: Math.floor(Date.now() / 1000),
    });

    console.log("original:", JSON.stringify({ band: row.band_name, song: row.song_title }));
    return row.id;
  }
  return null;
}
