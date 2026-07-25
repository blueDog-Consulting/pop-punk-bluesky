import { describe, it, expect, vi } from "vitest";
import { parseChoice, readChoice, pickBestLyric, type Candidate } from "./ai";
import type { Env } from "./env";

describe("parseChoice", () => {
  it("parses clean JSON", () => {
    expect(parseChoice('{"choice": 3, "reason": "matches the mood"}')).toEqual({
      choice: 3,
      reason: "matches the mood",
    });
  });

  it("extracts JSON embedded in prose / markdown fences", () => {
    const text = 'Sure! Here is my pick:\n```json\n{"choice": 2, "reason": "fits"}\n```';
    expect(parseChoice(text)).toEqual({ choice: 2, reason: "fits" });
  });

  it("coerces a stringified choice", () => {
    expect(parseChoice('{"choice": "1", "reason": ""}')).toEqual({ choice: 1, reason: "" });
  });

  it("returns null when no JSON object is present", () => {
    expect(parseChoice("I could not decide")).toBeNull();
  });

  it("returns null when choice is missing/non-numeric", () => {
    expect(parseChoice('{"reason": "no choice"}')).toBeNull();
  });

  // The configured model (Gemma 4) has a thinking mode, so traces must not confuse parsing.
  it("strips <think> blocks and reads the committed answer", () => {
    const text =
      '<think>Maybe {"choice": 1} fits? No, on reflection 3 is better.</think>\n' +
      '{"choice": 3, "reason": "matches the breakup framing"}';
    expect(parseChoice(text)).toEqual({ choice: 3, reason: "matches the breakup framing" });
  });

  it("takes the last committed object when the model floats a tentative pick first", () => {
    const text = 'First thought: {"choice": 1, "reason": "eh"}. Final: {"choice": 2, "reason": "better"}';
    expect(parseChoice(text)).toEqual({ choice: 2, reason: "better" });
  });

  it("handles an unterminated thinking trace with no answer", () => {
    expect(parseChoice("<think>still deliberating about which line")).toBeNull();
  });

  it("still parses when the only JSON follows an unclosed trace", () => {
    // Defensive: unterminated <think> is dropped along with everything after it.
    expect(parseChoice('{"choice": 4, "reason": "ok"}<think>trailing')).toEqual({
      choice: 4,
      reason: "ok",
    });
  });
});

describe("readChoice", () => {
  it("reads a structured object returned on `response` (JSON mode honored)", () => {
    expect(readChoice({ response: { choice: 2, reason: "fits" } })).toEqual({
      choice: 2,
      reason: "fits",
    });
  });

  it("reads a JSON string on `response` (plain generation)", () => {
    expect(readChoice({ response: '{"choice": 3, "reason": "ok"}' })).toEqual({
      choice: 3,
      reason: "ok",
    });
  });

  it("reads the object when it arrives at the top level", () => {
    expect(readChoice({ choice: 1, reason: "top" })).toEqual({ choice: 1, reason: "top" });
  });

  it("tolerates a missing reason", () => {
    expect(readChoice({ response: { choice: 2 } })).toEqual({ choice: 2, reason: "" });
  });

  it("returns null for unusable shapes", () => {
    expect(readChoice(null)).toBeNull();
    expect(readChoice("nope")).toBeNull();
    expect(readChoice({})).toBeNull();
    expect(readChoice({ response: { reason: "no choice" } })).toBeNull();
  });
});

describe("pickBestLyric", () => {
  const candidates: Candidate[] = [
    { id: "a", line: "line one", band: "B1", song: "S1" },
    { id: "b", line: "line two", band: "B2", song: "S2" },
    { id: "c", line: "line three", band: "B3", song: "S3" },
  ];
  const envWith = (run: unknown) =>
    ({ AI: { run }, AI_TEXT_MODEL: "text-model" }) as unknown as Env;

  it("requests structured output with the choice schema", async () => {
    const run = vi.fn().mockResolvedValue({ response: { choice: 2, reason: "fits" } });
    const picked = await pickBestLyric(envWith(run), "a post", candidates);

    expect(picked).toEqual({ id: "b", reason: "fits" });
    expect(run).toHaveBeenCalledTimes(1);
    const [, opts] = run.mock.calls[0];
    expect(opts.response_format.type).toBe("json_schema");
    expect(opts.response_format.json_schema.required).toEqual(["choice", "reason"]);
  });

  it("retries without response_format when the model rejects it", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("unsupported parameter: response_format"))
      .mockResolvedValueOnce({ response: '{"choice": 3, "reason": "plain"}' });

    const picked = await pickBestLyric(envWith(run), "a post", candidates);

    expect(picked).toEqual({ id: "c", reason: "plain" });
    expect(run).toHaveBeenCalledTimes(2);
    // The retry drops the unsupported field rather than repeating it.
    expect(run.mock.calls[1][1].response_format).toBeUndefined();
  });

  it("does not spend a second call when the first response is merely unparseable", async () => {
    const run = vi.fn().mockResolvedValue({ response: "I cannot decide" });
    const picked = await pickBestLyric(envWith(run), "a post", candidates);

    expect(run).toHaveBeenCalledTimes(1);
    expect(picked.id).toBe("a"); // deterministic fallback
    expect(picked.reason).toMatch(/fallback/);
  });

  it("falls back to the first candidate when both attempts fail", async () => {
    const run = vi.fn().mockRejectedValue(new Error("model down"));
    const picked = await pickBestLyric(envWith(run), "a post", candidates);
    expect(picked.id).toBe("a");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("ignores an out-of-range choice", async () => {
    const run = vi.fn().mockResolvedValue({ response: { choice: 99, reason: "bogus" } });
    const picked = await pickBestLyric(envWith(run), "a post", candidates);
    expect(picked.id).toBe("a");
  });

  it("short-circuits a single candidate without calling the model", async () => {
    const run = vi.fn();
    expect(await pickBestLyric(envWith(run), "a post", [candidates[0]])).toEqual({
      id: "a",
      reason: "only candidate",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("throws when given no candidates", async () => {
    await expect(pickBestLyric(envWith(vi.fn()), "a post", [])).rejects.toThrow(/no candidates/);
  });
});
