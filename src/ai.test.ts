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
});
