import type { Env } from "./env";
import { post } from "./bluesky";
import { formatSnippet } from "./match";
import { getRandomLyricLine, wasRecentlyPosted, markRecentlyPosted } from "./state";

/**
 * Publish one original post built from a random corpus line, avoiding lines used
 * recently. Returns the chosen line's id, or null if nothing suitable was found.
 */
export async function publishOriginal(env: Env, maxAttempts = 5): Promise<string | null> {
  for (let i = 0; i < maxAttempts; i++) {
    const row = await getRandomLyricLine(env);
    if (!row) return null; // empty corpus
    if (await wasRecentlyPosted(env, row.id)) continue;

    const snippet = formatSnippet({ line: row.line, band: row.band_name, song: row.song_title });
    await post(env, snippet);
    await markRecentlyPosted(env, row.id);
    console.log("original:", JSON.stringify({ band: row.band_name, song: row.song_title }));
    return row.id;
  }
  return null;
}
