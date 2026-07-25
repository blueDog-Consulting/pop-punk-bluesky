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

export interface Choice {
  choice: number;
  reason: string;
}

/**
 * Schema for the pick, constraining ONLY the integer choice — deliberately no
 * free-text field.
 *
 * Gemma 4 (26B-A4B included) has a documented model-level repetition bias that
 * grammar-constrained decoding amplifies into runaway loops, and the reported
 * trigger is precisely a free-text string field in the schema. The `reason` is
 * still requested in the prompt and picked up by `parseChoice` whenever the model
 * answers in prose; it's explanatory only, so it isn't worth constraining.
 *
 * The enum pins the output to the actual candidate indices, which keeps the
 * grammar's token space as small as possible.
 */
function choiceSchema(candidateCount: number) {
  return {
    type: "object",
    properties: {
      choice: {
        type: "integer",
        enum: Array.from({ length: candidateCount }, (_, i) => i + 1),
        description: "1-based index of the chosen line",
      },
    },
    required: ["choice"],
  };
}

/**
 * Ask the text model to choose the single most contextually-fitting lyric line
 * for a given Bluesky post. Returns the chosen candidate's id, or the first
 * candidate as a deterministic fallback if the model output can't be used.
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
    "Never invent a line; pick strictly from the list. " +
    // Gemma 4's thinking mode can't be switched off through the Workers AI
    // binding (it's driven by a chat-template token). Google's documented
    // mitigation is to ask for a shorter trace, which bounds the latency and
    // output tokens we pay for on a task that needs no deliberation.
    "Decide immediately. Do not deliberate or explain your reasoning at length.";

  const user = `User post:\n"""${postText.slice(0, 800)}"""\n\nCandidate lines:\n${list}`;

  const parsed = await requestChoice(
    env,
    [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    candidates.length,
  );

  let choice = 1;
  let reason = "fallback: first candidate";
  if (parsed && parsed.choice >= 1 && parsed.choice <= candidates.length) {
    choice = parsed.choice;
    reason = parsed.reason || reason;
  }

  return { id: candidates[choice - 1].id, reason };
}

/**
 * Request the pick, preferring structured output. If the model or the platform
 * rejects `response_format` the call is retried once without it, so this works
 * whether or not the configured model supports JSON mode. Only a thrown error
 * triggers the retry — an unparseable-but-successful response isn't worth a
 * second inference call.
 */
async function requestChoice(
  env: Env,
  messages: Array<{ role: string; content: string }>,
  candidateCount: number,
): Promise<Choice | null> {
  const base = {
    messages,
    temperature: 0.4,
    // Headroom for a reasoning trace, but bounded: it also caps the damage if the
    // model falls into a repetition loop under grammar-constrained decoding.
    max_tokens: 1200,
    // Counters the model-level repetition bias that constrained decoding amplifies.
    repetition_penalty: 1.1,
  };
  const model = env.AI_TEXT_MODEL as keyof AiModels;

  let out: unknown;
  try {
    out = await env.AI.run(model, {
      ...base,
      response_format: { type: "json_schema", json_schema: choiceSchema(candidateCount) },
    } as never);
  } catch {
    try {
      out = await env.AI.run(model, base as never);
    } catch {
      return null; // both attempts failed — caller falls back deterministically
    }
  }
  return readChoice(out);
}

/**
 * Normalize whatever the model returned into a Choice, covering the shapes JSON
 * mode and plain text generation can produce: a parsed object on `response`, a
 * JSON/prose string on `response`, or the object at the top level.
 */
export function readChoice(out: unknown): Choice | null {
  if (!out || typeof out !== "object") return null;
  const response = (out as { response?: unknown }).response;

  if (typeof response === "string") return parseChoice(response);
  if (response && typeof response === "object") return coerceChoice(response);
  if ("choice" in (out as Record<string, unknown>)) return coerceChoice(out);
  return null;
}

/** Read a Choice out of an already-structured object. */
function coerceChoice(obj: unknown): Choice | null {
  const o = obj as { choice?: unknown; reason?: unknown };
  const choice = typeof o.choice === "number" ? o.choice : Number.parseInt(String(o.choice), 10);
  if (!Number.isFinite(choice)) return null;
  return { choice, reason: typeof o.reason === "string" ? o.reason : "" };
}

/**
 * Extract {"choice": n, "reason": "..."} from a model response, tolerating prose,
 * markdown fences, and reasoning models that emit a <think> trace first.
 *
 * Thinking traces are stripped, then the LAST parseable object wins: a model that
 * reasons out loud may float a tentative pick mid-trace before committing to its
 * final answer, and the final one is the real choice.
 */
export function parseChoice(text: string): Choice | null {
  // Drop <think>...</think> blocks, plus an unterminated trailing trace.
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/i, " ");

  const objects = cleaned.match(/\{[^{}]*\}/g);
  if (!objects) return null;

  for (const raw of objects.reverse()) {
    try {
      const parsed = coerceChoice(JSON.parse(raw));
      if (parsed) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}
