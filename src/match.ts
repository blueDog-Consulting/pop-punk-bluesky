import type { Env } from "./env";
import { embed, rerank, pickBestLyric, type Candidate } from "./ai";
import { POST_MAX_GRAPHEMES } from "./bluesky";
import { getPassageContext } from "./state";
import type { Settings } from "./settings";

export interface Match {
  id: string;
  /** The single line the matcher actually chose — what analytics and votes key on. */
  line: string;
  /**
   * What gets quoted: `line` plus the lines leading up to it, when they're known to
   * be adjacent and they fit. Equal to `line` when neither holds.
   */
  text: string;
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
    text: await expandToPassage(env, chosen.id, chosen.line, chosen.band, chosen.song, settings),
    band: chosen.band,
    song: chosen.song,
    score: scoreById.get(chosen.id) ?? 0,
    rerankScore: chosen.rerankScore,
    reason: picked.reason,
  };
}

/**
 * Grow one matched line into the passage that leads up to it, staying inside the
 * post budget. Falls back to the bare line on any failure — a passage is a nicety,
 * and losing the reply over it would be a bad trade.
 */
export async function expandToPassage(
  env: Env,
  lineId: string,
  line: string,
  band: string,
  song: string,
  settings: Settings,
): Promise<string> {
  if (settings.passageMaxLines <= 1) return line;
  try {
    const ctx = await getPassageContext(env, lineId, settings.passageMaxLines);
    if (ctx.matchPos === null) return line;
    return buildPassage(ctx.lines, ctx.matchPos, {
      budget: snippetBudget(band, song, settings.snippetMaxChars),
      maxLines: settings.passageMaxLines,
    });
  } catch {
    return line;
  }
}

/**
 * Assemble the longest contiguous run of lines ending at `matchPos` that fits.
 *
 * Grows backwards, so the quote reads as build-up landing on the line the matcher
 * actually chose — that arrival is the point, and filling the budget forwards would
 * bury the chosen line mid-quote. Forward growth is only a fallback for when there
 * is no lead-in to take (the match opens its run), where the alternative is the
 * single bare line.
 *
 * Expansion stops the moment the next position is absent: a gap means the extractor
 * dropped a line there, so the two sides are not adjacent in the song and joining
 * them would fabricate a lyric that was never sung.
 *
 * Counts in code points, and charges a character for each newline, because the
 * platform limit counts them too.
 */
export function buildPassage(
  lines: Array<{ line: string; pos: number }>,
  matchPos: number,
  opts: { budget: number; maxLines: number },
): string {
  const byPos = new Map(lines.map((l) => [l.pos, l.line]));
  const anchor = byPos.get(matchPos);
  if (anchor === undefined) return "";

  const width = (s: string) => [...s].length;
  let used = width(anchor);
  if (used > opts.budget) return anchor; // formatSnippet truncates this case

  let first = matchPos;
  let last = matchPos;
  let count = 1;

  // Each step costs the line plus the newline joining it.
  const grow = (step: -1 | 1) => {
    let cursor = step < 0 ? first : last;
    while (count < opts.maxLines) {
      const next = byPos.get(cursor + step);
      if (next === undefined) break;
      const cost = width(next) + 1;
      if (used + cost > opts.budget) break;
      used += cost;
      count++;
      cursor += step;
      if (step < 0) first = cursor;
      else last = cursor;
    }
  };

  grow(-1);
  if (first === matchPos) grow(1); // no lead-in existed — take what follows instead

  const out: string[] = [];
  for (let p = first; p <= last; p++) out.push(byPos.get(p)!);
  return out.join("\n");
}

/**
 * Characters available for the quote itself, once attribution is accounted for.
 *
 * Two caps apply and the tighter wins: `maxChars` (the tunable copyright guard
 * rail) and whatever the platform limit leaves. Shared by the passage builder and
 * `formatSnippet` so they can't disagree about what fits.
 */
export function snippetBudget(band: string, song: string, maxChars: number): number {
  return Math.min(maxChars, POST_MAX_GRAPHEMES - [...attribution(band, song)].length);
}

/** Blank line then the credit — the same shape for one line or several. */
const attribution = (band: string, song: string) => `\n\n— ${band}, “${song}”`;

/**
 * Format a quote — one line or a passage — as an attributed snippet.
 *
 * `text` normally arrives already inside the budget from `buildPassage`; the
 * truncation here is the backstop for the paths that don't go through it, and for
 * a single line longer than the budget. It counts in code points, since `.length`
 * would over-count astral characters and emoji. bluesky.ts asserts the real
 * grapheme limit behind this.
 *
 * `maxChars` is required on purpose — a default would silently disable the
 * copyright cap for any caller that forgot it.
 */
export function formatSnippet(
  match: { text: string; band: string; song: string },
  maxChars: number,
): string {
  const credit = attribution(match.band, match.song);
  const budget = snippetBudget(match.band, match.song, maxChars);
  const chars = [...match.text];
  const text =
    chars.length > budget ? chars.slice(0, budget - 1).join("").trimEnd() + "…" : match.text;
  return `${text}${credit}`;
}
