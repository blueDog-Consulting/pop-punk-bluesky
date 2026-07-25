import type { Env } from "./env";
import { post } from "./bluesky";
import { expandToPassage, formatSnippet } from "./match";
import { getRandomLyricLines, wasRecentlyPosted, markRecentlyPosted } from "./state";
import { recordPost } from "./analytics";
import { loadSettings } from "./settings";

/**
 * Publish one original post from a random eligible corpus line.
 *
 * Downvoted lines are already excluded by `getRandomLyricLines` (in SQL), so the
 * only check left here is the recent-use window. Candidates are fetched in one
 * query — the random scan dominates the cost, so asking for a batch is far cheaper
 * than re-querying per attempt.
 */
export async function publishOriginal(env: Env, candidates = 16): Promise<string | null> {
  const [rows, settings] = await Promise.all([
    getRandomLyricLines(env, candidates),
    loadSettings(env),
  ]);
  if (rows.length === 0) return null; // empty corpus, or everything excluded

  for (const row of rows) {
    if (await wasRecentlyPosted(env, row.id)) continue;

    // Originals quote a passage too — same helper, so the two paths can't drift.
    const text = await expandToPassage(
      env,
      row.id,
      row.line,
      row.band_name,
      row.song_title,
      settings,
    );
    const snippet = formatSnippet(
      { text, band: row.band_name, song: row.song_title },
      settings.snippetMaxChars,
    );
    const ref = await post(env, snippet);
    await markRecentlyPosted(env, row.id);

    await recordPost(env, {
      uri: ref?.uri,
      cid: ref?.cid,
      kind: "original",
      text: snippet,
      lineId: row.id,
      bandName: row.band_name,
      songTitle: row.song_title,
    });

    return row.id;
  }
  return null; // every candidate was posted recently
}
