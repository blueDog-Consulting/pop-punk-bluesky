import type { Env } from "./env";
import { embed, rerank, pickBestLyric, type Candidate } from "./ai";
import { POST_MAX_GRAPHEMES } from "./bluesky";
import type { Settings } from "./settings";

export interface Match {
  id: string;
  line: string;
  band: string;
  song: string;
  /** Vectorize similarity score for the chosen line. */
  score: number;
  /** Cross-encoder relevance score for the chosen line. */
  rerankScore: number;
  reason: string;
}

/**
 * Contextual lyric match for a Bluesky post:
 *   embed(post) -> Vectorize top-K -> cross-encoder rerank -> LLM picks the best line.
 *
 * The wide Vectorize recall gives the reranker plenty to work with; the reranker
 * then cheaply discards the near-misses so the LLM only judges a short list.
 * Returns null if the corpus has no usable candidates.
 *
 * `settings` and `exclude` are required rather than lazily loaded: callers resolve
 * them once per batch, and Vectorize can't express the exclusion predicate itself
 * (unlike the SQL line source in state.ts), so it is applied to the results here.
 */
export async function matchLyric(
  env: Env,
  postText: string,
  settings: Settings,
  exclude: Set<string>,
): Promise<Match | null> {
  const cleaned = postText.trim();
  if (!cleaned) return null;

  const queryVec = await embed(env, cleaned);

  const results = await env.LYRICS_INDEX.query(queryVec, {
    topK: settings.matchTopK,
    returnMetadata: "all",
  });

  const candidates: Candidate[] = [];
  const scoreById = new Map<string, number>();
  for (const m of results.matches ?? []) {
    if (exclude.has(m.id)) continue; // previously downvoted — don't reuse
    const md = (m.metadata ?? {}) as { line?: string; band?: string; song?: string };
    if (!md.line || !md.band || !md.song) continue;
    candidates.push({ id: m.id, line: md.line, band: md.band, song: md.song });
    scoreById.set(m.id, m.score ?? 0);
  }

  if (candidates.length === 0) return null;

  // Narrow the wide recall set down to the few genuinely relevant lines.
  const shortlist = await rerank(env, cleaned, candidates, settings.rerankTopN);
  if (shortlist.length === 0) return null;

  const picked = await pickBestLyric(env, cleaned, shortlist);
  const chosen = shortlist.find((c) => c.id === picked.id) ?? shortlist[0];

  return {
    id: chosen.id,
    line: chosen.line,
    band: chosen.band,
    song: chosen.song,
    score: scoreById.get(chosen.id) ?? 0,
    rerankScore: chosen.rerankScore,
    reason: picked.reason,
  };
}

/**
 * Format a match as a short, attributed snippet.
 *
 * Two caps apply and the tighter wins: `maxChars` (the tunable copyright guard
 * rail) and whatever the platform limit leaves after the attribution. The
 * platform number is imported from bluesky.ts rather than hardcoded, and counted
 * in code points — `.length` would over-count astral characters and emoji.
 * bluesky.ts asserts the real grapheme limit as a backstop.
 *
 * `maxChars` is required on purpose — a default would silently disable the
 * copyright cap for any caller that forgot it.
 */
export function formatSnippet(
  match: { line: string; band: string; song: string },
  maxChars: number,
): string {
  const attribution = `\n— ${match.band}, “${match.song}”`;
  const budget = Math.min(maxChars, POST_MAX_GRAPHEMES - [...attribution].length);
  const chars = [...match.line];
  const line =
    chars.length > budget ? chars.slice(0, budget - 1).join("").trimEnd() + "…" : match.line;
  return `${line}${attribution}`;
}
