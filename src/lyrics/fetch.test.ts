import { describe, it, expect } from "vitest";
import { extractLines } from "./fetch";

describe("extractLines", () => {
  it("keeps short, distinct, meaningful lines and drops section markers", () => {
    // Synthetic content — not real lyrics.
    const raw = [
      "[Chorus]",
      "the parking lot was empty when we left",
      "the parking lot was empty when we left", // duplicate
      "hey", // too short
      "(Verse 1)",
      "we drove around all summer with the windows down",
      "   ",
    ].join("\n");

    const lines = extractLines(raw, 150);
    expect(lines).toEqual([
      "the parking lot was empty when we left",
      "we drove around all summer with the windows down",
    ]);
  });

  it("drops lines longer than the cap", () => {
    const long = "x".repeat(200);
    const lines = extractLines(`a short but valid line here\n${long}`, 150);
    expect(lines).toEqual(["a short but valid line here"]);
  });

  it("returns empty for whitespace-only input", () => {
    expect(extractLines("\n\n   \n", 150)).toEqual([]);
  });
});
