import { describe, it, expect } from "vitest";
import { isSafeToAnswer, cleanPostText } from "./replies";
import { lineId } from "./lyrics/corpus";

describe("isSafeToAnswer", () => {
  it("allows ordinary posts", () => {
    expect(isSafeToAnswer("hey what's a good summer road-trip song?")).toBe(true);
  });
  it("blocks flagged content", () => {
    expect(isSafeToAnswer("kys loser")).toBe(false);
  });
});

describe("cleanPostText", () => {
  it("strips the bot mention and collapses whitespace", () => {
    expect(cleanPostText("@bot.bsky.social   what should I listen to?", "bot.bsky.social")).toBe(
      "what should I listen to?",
    );
  });
});

describe("lineId", () => {
  it("is stable and deterministic for the same inputs", () => {
    const a = lineId("Band", "Song", "a synthetic line");
    const b = lineId("Band", "Song", "a synthetic line");
    expect(a).toBe(b);
  });
  it("differs for different lines", () => {
    expect(lineId("Band", "Song", "line one")).not.toBe(lineId("Band", "Song", "line two"));
  });
});
