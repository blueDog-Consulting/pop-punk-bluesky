import { describe, it, expect, vi } from "vitest";
import { formatSnippet, matchLyric } from "./match";
import type { Env } from "./env";

describe("formatSnippet", () => {
  it("appends band + song attribution", () => {
    // Synthetic line — not real lyrics.
    const s = formatSnippet(
      { line: "we drove around all night", band: "Example Band", song: "Sample Song" },
      150,
    );
    expect(s).toContain("we drove around all night");
    expect(s).toContain("— Example Band");
    expect(s).toContain("“Sample Song”");
  });

  it("stays within the 300-grapheme Bluesky limit and truncates long lines", () => {
    const long = "a ".repeat(200).trim();
    const s = formatSnippet({ line: long, band: "B", song: "S" }, 300);
    expect([...s].length).toBeLessThanOrEqual(300);
    expect(s).toContain("…");
  });

  it("applies the tunable copyright cap when it is tighter than the post limit", () => {
    const long = "a ".repeat(200).trim();
    const s = formatSnippet({ line: long, band: "B", song: "S" }, 50);
    // The line itself is capped at 50; attribution is added on top.
    expect(s.split("\n")[0].length).toBeLessThanOrEqual(50);
    expect(s).toContain("…");
  });
});

describe("matchLyric pipeline", () => {
  // Synthetic lines — not real lyrics.
  const vectorMatches = [
    { id: "a", score: 0.80, metadata: { line: "line about leaving town", band: "B1", song: "S1" } },
    { id: "b", score: 0.79, metadata: { line: "line about summer nights", band: "B2", song: "S2" } },
    { id: "c", score: 0.78, metadata: { line: "line about growing up", band: "B3", song: "S3" } },
  ];

  function makeEnv(aiRun: ReturnType<typeof vi.fn>) {
    return {
      AI: { run: aiRun },
      LYRICS_INDEX: { query: vi.fn().mockResolvedValue({ matches: vectorMatches }) },
      AI_EMBED_MODEL: "embed-model",
      AI_RERANK_MODEL: "rerank-model",
      AI_TEXT_MODEL: "text-model",
    } as unknown as Env;
  }

  // Settings are passed in explicitly — matchLyric no longer loads them itself.
  const settings = { matchTopK: 25, rerankTopN: 2, snippetMaxChars: 150 };
  const noExclusions = new Set<string>();

  it("runs embed -> rerank -> pick and returns the LLM's choice from the shortlist", async () => {
    const run = vi.fn().mockImplementation((model: string) => {
      if (model === "embed-model") return Promise.resolve({ data: [[0.1, 0.2, 0.3]] });
      if (model === "rerank-model")
        // Reranker promotes "c" over the higher-similarity "a".
        return Promise.resolve({ response: [{ id: 2, score: 0.95 }, { id: 0, score: 0.30 }] });
      // LLM picks candidate #1 of the shortlist -> "c".
      return Promise.resolve({ response: '{"choice": 1, "reason": "best fit"}' });
    });

    const env = makeEnv(run);
    const match = await matchLyric(env, "what happened after high school?", settings, noExclusions);

    expect(match).not.toBeNull();
    expect(match!.id).toBe("c");
    expect(match!.rerankScore).toBeCloseTo(0.95);
    expect(match!.score).toBeCloseTo(0.78); // original Vectorize score preserved
    expect(match!.reason).toBe("best fit");

    // Vectorize queried with the wide recall width.
    expect(env.LYRICS_INDEX.query).toHaveBeenCalledWith([0.1, 0.2, 0.3], {
      topK: 25,
      returnMetadata: "all",
    });
    // Reranker saw all 3 candidates; the LLM only saw the 2 survivors.
    const rerankCall = run.mock.calls.find((c) => c[0] === "rerank-model")!;
    expect(rerankCall[1].contexts).toHaveLength(3);
    const llmCall = run.mock.calls.find((c) => c[0] === "text-model")!;
    const prompt = llmCall[1].messages[1].content as string;
    expect(prompt).toContain("line about growing up");
    expect(prompt).not.toContain("line about summer nights");
  });

  it("returns null on an empty corpus", async () => {
    const env = makeEnv(vi.fn().mockResolvedValue({ data: [[0.1]] }));
    (env.LYRICS_INDEX.query as ReturnType<typeof vi.fn>).mockResolvedValue({ matches: [] });
    expect(await matchLyric(env, "anything", settings, noExclusions)).toBeNull();
  });

  it("returns null for blank input without calling the models", async () => {
    const run = vi.fn();
    expect(await matchLyric(makeEnv(run), "   ", settings, noExclusions)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("drops downvoted lines before they reach the reranker", async () => {
    const run = vi.fn().mockImplementation((model: string) => {
      if (model === "embed-model") return Promise.resolve({ data: [[0.1]] });
      if (model === "rerank-model") return Promise.resolve({ response: [{ id: 0, score: 0.9 }] });
      return Promise.resolve({ response: '{"choice": 1, "reason": "ok"}' });
    });
    const env = makeEnv(run);

    const match = await matchLyric(env, "a post", settings, new Set(["a", "b"]));

    // Only the un-downvoted "c" survives to the reranker, and is what's returned.
    const rerankCall = run.mock.calls.find((c) => c[0] === "rerank-model");
    expect(rerankCall).toBeUndefined(); // single candidate short-circuits rerank
    expect(match!.id).toBe("c");
  });

  it("returns null when every candidate is excluded", async () => {
    const run = vi.fn().mockResolvedValue({ data: [[0.1]] });
    const env = makeEnv(run);
    expect(await matchLyric(env, "a post", settings, new Set(["a", "b", "c"]))).toBeNull();
  });
});
