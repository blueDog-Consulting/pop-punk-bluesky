import { describe, it, expect } from "vitest";
import { formatSnippet } from "./match";

describe("formatSnippet", () => {
  it("appends band + song attribution", () => {
    // Synthetic line — not real lyrics.
    const s = formatSnippet({ line: "we drove around all night", band: "Example Band", song: "Sample Song" });
    expect(s).toContain("we drove around all night");
    expect(s).toContain("— Example Band");
    expect(s).toContain("“Sample Song”");
  });

  it("stays within the 300-grapheme Bluesky limit and truncates long lines", () => {
    const long = "a ".repeat(200).trim();
    const s = formatSnippet({ line: long, band: "B", song: "S" });
    expect([...s].length).toBeLessThanOrEqual(300);
    expect(s).toContain("…");
  });
});
