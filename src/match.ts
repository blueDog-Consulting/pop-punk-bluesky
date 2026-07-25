import type { Env } from "./env";
import { matchTopK, rerankTopN } from "./env";
import { embed, rerank, pickBestLyric, type Candidate } from "./ai";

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
 */
export async function matchLyric(env: Env, postText: string): Promise<Match | null> {
  const cleaned = postText.trim();
  if (!cleaned) return null;

  const queryVec = await embed(env, cleaned);
  const topK = matchTopK(env);

  const results = await env.LYRICS_INDEX.query(queryVec, {
    topK,
    returnMetadata: "all",
  });

  const candidates: Candidate[] = [];
  const scoreById = new Map<string, number>();
  for (const m of results.matches ?? []) {
    const md = (m.metadata ?? {}) as { line?: string; band?: string; song?: string };
    if (!md.line || !md.band || !md.song) continue;
    candidates.push({ id: m.id, line: md.line, band: md.band, song: md.song });
    scoreById.set(m.id, m.score ?? 0);
  }

  if (candidates.length === 0) return null;

  // Narrow the wide recall set down to the few genuinely relevant lines.
  const shortlist = await rerank(env, cleaned, candidates, rerankTopN(env));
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

/** Format a match as a short, attributed snippet, capped to the Bluesky limit. */
export function formatSnippet(match: { line: string; band: string; song: string }): string {
  const attribution = `\n— ${match.band}, “${match.song}”`;
  const budget = 300 - attribution.length;
  const line = match.line.length > budget ? match.line.slice(0, budget - 1).trimEnd() + "…" : match.line;
  return `${line}${attribution}`;
}
