import type { Env } from "./env";

// Thin wrappers around Workers AI. No external LLM key required.

/**
 * What this bot quotes, as it reads in the pick instructions. The only line in
 * this file that differs between the pop-punk and grunge repos.
 */
const GENRE = "2000s pop-punk";

/**
 * The one place a model id crosses into Workers AI's per-model overloads.
 * Model ids are env vars by design (config over code), so the overload can't be
 * resolved statically; this is the single cast rather than one per call site.
 */
function runModel<T>(env: Env, modelId: string, input: object): Promise<T> {
  return env.AI.run(modelId as keyof AiModels, input as never) as Promise<T>;
}

/** Embed many texts at once (batched by the caller). */
export async function embedMany(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const out = await runModel<{ data?: number[][] }>(env, env.AI_EMBED_MODEL, { text: texts });
  return out?.data ?? [];
}

/** Embed a single text. Throws if the model returns nothing usable. */
export async function embed(env: Env, text: string): Promise<number[]> {
  const [vec] = await embedMany(env, [text]);
  if (!vec?.length) throw new Error("embedding model returned no vector");
  return vec;
}

export interface Candidate {
  id: string;
  line: string;
  band: string;
  song: string;
}

export interface RankedCandidate extends Candidate {
  /** Cross-encoder relevance score for this candidate against the post. */
  rerankScore: number;
}

/**
 * Order Vectorize candidates by a cross-encoder's relevance score, best first.
 * Unlike embeddings (which compare two vectors computed independently), a reranker
 * reads the post and the candidate line together.
 *
 * It no longer decides the reply on its own: this order is what `matchLyric` uses
 * when the decision model gives no answer, and how it breaks ties when it does.
 *
 * Every candidate comes back. Ones the model didn't score go last with a score of
 * 0, and if it errors the input order is kept: matching never hard-fails here.
 */
export async function rerank(
  env: Env,
  postText: string,
  candidates: Candidate[],
): Promise<RankedCandidate[]> {
  const scores = new Map<number, number>();

  // 0 or 1 candidates: nothing to rank, skip the inference entirely.
  if (candidates.length > 1) {
    try {
      const out = await runModel<{ response?: Array<{ id?: number; score?: number }> }>(
        env,
        env.AI_RERANK_MODEL,
        {
          query: postText,
          // The index in this array is what the response refers back to.
          contexts: candidates.map((c) => ({ text: c.line })),
          top_k: candidates.length,
        },
      );
      for (const r of out?.response ?? []) {
        if (typeof r.id === "number") scores.set(r.id, r.score ?? 0);
      }
    } catch (e) {
      console.warn("rerank failed; falling back to vector order", e);
    }
  }

  return candidates
    .map((c, i) => ({ ...c, rerankScore: scores.get(i) ?? 0, scored: scores.has(i) }))
    .sort((a, b) => Number(b.scored) - Number(a.scored) || b.rerankScore - a.rerankScore)
    .map(({ scored: _scored, ...c }) => c);
}

/**
 * Recorded as `pick_reason` when the decision model gave no usable answer and the
 * reranker's order was used instead. The dashboard counts replies by this exact
 * string, so a real pick must never carry it.
 */
export const FALLBACK_REASON = "fallback: first candidate";

/** Longest slice of a post worth sending; Bluesky posts are 300 graphemes anyway. */
const POST_MAX_CHARS = 800;

/**
 * Ask the decision model which lyric line best answers a post. Returns each
 * candidate's probability of being the best reply, keyed by candidate id, or null
 * if there was no usable answer.
 *
 * Probabilities for all of them, rather than one winner, so the caller can move to
 * the next best line when the winner was quoted recently.
 *
 * Written for Cloudflare's Clef models, which answer typed questions instead of
 * generating text: there is no prose to parse and nothing that can invent a line.
 * A text-generation model id in `AI_TEXT_MODEL` will not work here.
 */
export async function judgeLyrics(
  env: Env,
  postText: string,
  candidates: Candidate[],
): Promise<Map<string, number> | null> {
  // Clef needs at least two options, and a lone candidate needs no judging.
  if (candidates.length < 2) return new Map(candidates.map((c) => [c.id, 1]));

  try {
    const out = await runModel<{
      answers?: { pick?: { probabilities?: Record<string, unknown> } };
    }>(env, env.AI_TEXT_MODEL, {
      // Clef also wants its short name in the body: the last segment of the id.
      model: env.AI_TEXT_MODEL.split("/").pop(),
      state: postText.slice(0, POST_MAX_CHARS),
      questions: {
        pick: {
          type: "choice",
          instructions:
            `Which ${GENRE} lyric line is the best reply to this social media post: ` +
            "the one that best fits its mood, topic or wording and reads as witty or fitting?",
          criteria: Object.fromEntries(
            candidates.map((c, i) => [String(i + 1), `"${c.line}" — ${c.band}, "${c.song}"`]),
          ),
        },
      },
    });

    const probabilities = out?.answers?.pick?.probabilities ?? {};
    const byId = new Map<string, number>();
    candidates.forEach((c, i) => {
      const p = probabilities[String(i + 1)];
      if (typeof p === "number" && Number.isFinite(p)) byId.set(c.id, p);
    });
    if (byId.size > 0) return byId;
    console.warn("decision model returned no usable pick", JSON.stringify(out)?.slice(0, 300));
  } catch (e) {
    console.warn("decision model failed", e);
  }
  return null;
}
