import { describe, it, expect } from "vitest";
import { isSafeToAnswer, cleanPostText } from "./replies";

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

