import { describe, it, expect, vi } from "vitest";
import { judgeLyrics, type Candidate } from "./ai";
import type { Env } from "./env";

/** One AI env stub for the file: every case here varies only what `run` returns. */
const makeAiEnv = (run: unknown) =>
  ({ AI: { run }, AI_TEXT_MODEL: "@cf/cloudflare/clef-flash" }) as unknown as Env;

// Synthetic lines — not real lyrics.
const CANDIDATES: Candidate[] = [
  { id: "a", line: "line one", band: "B1", song: "S1" },
  { id: "b", line: "line two", band: "B2", song: "S2" },
  { id: "c", line: "line three", band: "B3", song: "S3" },
];

/** The response shape Clef really returns, as captured from a live call. */
const clefAnswer = (probabilities: Record<string, unknown>) => ({
  model: "clef-flash",
  answers: { pick: { type: "choice", choice: "2", probabilities, confidence: 0.6 } },
  usage: { input_tokens: 284, output_tokens: 0 },
});

describe("judgeLyrics", () => {
  it("maps each option's probability back to its candidate", async () => {
    const run = vi.fn().mockResolvedValue(clefAnswer({ "1": 0.1, "2": 0.7, "3": 0.2 }));
    const odds = await judgeLyrics(makeAiEnv(run), "a post", CANDIDATES);
    expect(odds).toEqual(new Map([["a", 0.1], ["b", 0.7], ["c", 0.2]]));
  });

  it("sends one choice question covering every candidate", async () => {
    const run = vi.fn().mockResolvedValue(clefAnswer({ "1": 1 }));
    await judgeLyrics(makeAiEnv(run), "a post", CANDIDATES);

    const [model, input] = run.mock.calls[0];
    expect(model).toBe("@cf/cloudflare/clef-flash");
    expect(input.model).toBe("clef-flash"); // Clef rejects the full id here
    expect(input.state).toBe("a post");
    expect(input.questions.pick.type).toBe("choice");
    expect(input.questions.pick.criteria).toEqual({
      "1": '"line one" — B1, "S1"',
      "2": '"line two" — B2, "S2"',
      "3": '"line three" — B3, "S3"',
    });
  });

  it("returns null when the model throws", async () => {
    const run = vi.fn().mockRejectedValue(new Error("model unavailable"));
    expect(await judgeLyrics(makeAiEnv(run), "a post", CANDIDATES)).toBeNull();
  });

  it.each([
    ["nothing", undefined],
    ["an empty object", {}],
    ["a text model's shape", { choices: [{ message: { content: '{"choice": 2}' } }] }],
    ["no probabilities", { answers: { pick: { choice: "2" } } }],
    ["options that were never offered", clefAnswer({ "9": 1 })],
    ["non-numeric probabilities", clefAnswer({ "1": "high" })],
  ])("returns null for %s, so the caller knows it was not a pick", async (_name, out) => {
    const run = vi.fn().mockResolvedValue(out);
    expect(await judgeLyrics(makeAiEnv(run), "a post", CANDIDATES)).toBeNull();
  });

  it("doesn't call the model for fewer than two candidates, which it would reject", async () => {
    const run = vi.fn();
    expect(await judgeLyrics(makeAiEnv(run), "a post", [CANDIDATES[0]])).toEqual(new Map([["a", 1]]));
    expect(await judgeLyrics(makeAiEnv(run), "a post", [])).toEqual(new Map());
    expect(run).not.toHaveBeenCalled();
  });
});
