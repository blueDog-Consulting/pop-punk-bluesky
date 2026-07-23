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
      max_tokens: 200,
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

// Extract {"choice": n, "reason": "..."} even if the model wraps it in prose/markdown.
export function parseChoice(text: string): { choice: number; reason: string } | null {
  const match = text.match(/\{[\s\S]*?\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as { choice?: unknown; reason?: unknown };
    const choice = typeof obj.choice === "number" ? obj.choice : Number.parseInt(String(obj.choice), 10);
    if (!Number.isFinite(choice)) return null;
    return { choice, reason: typeof obj.reason === "string" ? obj.reason : "" };
  } catch {
    return null;
  }
}
