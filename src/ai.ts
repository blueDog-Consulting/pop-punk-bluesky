import type { Env } from "./env";

// Thin wrappers around Workers AI. No external LLM key required.

/** Embed a single text into a vector using the configured embedding model. */
export async function embed(env: Env, text: string): Promise<number[]> {
  const out = (await env.AI.run(env.AI_EMBED_MODEL as keyof AiModels, {
    text: [text],
  })) as { data: number[][] };
  const vec = out?.data?.[0];
  if (!vec || vec.length === 0) {
    throw new Error("embedding model returned no vector");
  }
  return vec;
}

/** Embed many texts at once (batched by the caller). */
export async function embedMany(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const out = (await env.AI.run(env.AI_EMBED_MODEL as keyof AiModels, {
    text: texts,
  })) as { data: number[][] };
  return out?.data ?? [];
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
 * Re-score Vectorize candidates with a cross-encoder and return the best `topN`,
 * highest-scoring first. Unlike embeddings (which compare two vectors computed
 * independently), a reranker reads the post and the candidate line together, so
 * it's far better at judging "does this line actually answer this post".
 *
 * Falls back to the input order (truncated to topN) if the model errors or
 * returns an unusable shape — matching never hard-fails on the reranker.
 */
export async function rerank(
  env: Env,
  postText: string,
  candidates: Candidate[],
  topN: number,
): Promise<RankedCandidate[]> {
  const fallback = () =>
    candidates.slice(0, topN).map((c) => ({ ...c, rerankScore: 0 }));

  if (candidates.length === 0) return [];
  if (candidates.length === 1) return [{ ...candidates[0], rerankScore: 0 }];

  try {
    const out = (await env.AI.run(env.AI_RERANK_MODEL as keyof AiModels, {
      query: postText,
      // The index in this array is what the response refers back to.
      contexts: candidates.map((c) => ({ text: c.line })),
      top_k: Math.min(topN, candidates.length),
    })) as { response?: Array<{ id?: number; score?: number }> };

    const ranked: RankedCandidate[] = [];
    for (const r of out?.response ?? []) {
      if (typeof r.id !== "number") continue;
      const c = candidates[r.id];
      if (!c) continue; // guard against an out-of-range index
      ranked.push({ ...c, rerankScore: r.score ?? 0 });
    }

    if (ranked.length === 0) return fallback();
    // The model returns best-first, but sort defensively so callers can rely on it.
    ranked.sort((a, b) => b.rerankScore - a.rerankScore);
    return ranked.slice(0, topN);
  } catch {
    return fallback();
  }
}

/**
 * Ask the text model to choose the single most contextually-fitting lyric line
 * for a given Bluesky post. Returns the chosen candidate's id, or the first
 * candidate as a deterministic fallback if the model output can't be parsed.
 */
export async function pickBestLyric(
  env: Env,
  postText: string,
  candidates: Candidate[],
): Promise<{ id: string; reason: string }> {
  if (candidates.length === 0) throw new Error("no candidates to pick from");
  if (candidates.length === 1) return { id: candidates[0].id, reason: "only candidate" };

  const list = candidates
    .map((c, i) => `${i + 1}. "${c.line}" — ${c.band}, "${c.song}"`)
    .join("\n");

  const system =
    "You are curating replies for a 2000s pop-punk lyrics bot on Bluesky. " +
    "Given a user's post and a numbered list of candidate lyric lines, choose the ONE line " +
    "that best fits the post's mood, topic, or wording as a witty or fitting reply. " +
    'Respond ONLY as compact JSON: {"choice": <number>, "reason": "<short reason>"}. ' +
    "Never invent a line; pick strictly from the list.";

  const user = `User post:\n"""${postText.slice(0, 800)}"""\n\nCandidate lines:\n${list}`;

  let choice = 1;
  let reason = "fallback: first candidate";
  try {
    const out = (await env.AI.run(env.AI_TEXT_MODEL as keyof AiModels, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.4,
      // Generous headroom: the configured model may have a thinking mode, and a
      // reasoning trace must not consume the budget before the JSON is emitted.
      max_tokens: 1200,
    })) as { response?: string };

    const parsed = parseChoice(out?.response ?? "");
    if (parsed && parsed.choice >= 1 && parsed.choice <= candidates.length) {
      choice = parsed.choice;
      reason = parsed.reason || reason;
    }
  } catch {
    // Fall through to deterministic fallback.
  }

  return { id: candidates[choice - 1].id, reason };
}

/**
 * Extract {"choice": n, "reason": "..."} from a model response, tolerating prose,
 * markdown fences, and reasoning models that emit a <think> trace first.
 *
 * Thinking traces are stripped, then the LAST parseable object wins: a model that
 * reasons out loud may float a tentative pick mid-trace before committing to its
 * final answer, and the final one is the real choice.
 */
export function parseChoice(text: string): { choice: number; reason: string } | null {
  // Drop <think>...</think> blocks, plus an unterminated trailing trace.
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/i, " ");

  const objects = cleaned.match(/\{[^{}]*\}/g);
  if (!objects) return null;

  for (const raw of objects.reverse()) {
    try {
      const obj = JSON.parse(raw) as { choice?: unknown; reason?: unknown };
      const choice =
        typeof obj.choice === "number" ? obj.choice : Number.parseInt(String(obj.choice), 10);
      if (!Number.isFinite(choice)) continue;
      return { choice, reason: typeof obj.reason === "string" ? obj.reason : "" };
    } catch {
      continue;
    }
  }
  return null;
}
