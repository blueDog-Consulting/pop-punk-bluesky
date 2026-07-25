import { describe, it, expect } from "vitest";
import { parseChoice } from "./ai";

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
