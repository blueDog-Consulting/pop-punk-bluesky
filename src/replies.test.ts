import { describe, it, expect, vi, afterEach } from "vitest";
import { isSafeToAnswer, cleanPostText, handleMentions } from "./replies";
import * as bluesky from "./bluesky";
import type { Env } from "./env";

afterEach(() => vi.restoreAllMocks());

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


const mention = (uri: string) => ({
  uri,
  cid: "c",
  reason: "mention" as const,
  authorHandle: "someone.bsky.social",
  authorDid: "did:plc:x",
  text: "@bot.bsky.social what's a good song?",
  root: { uri, cid: "c" },
  parent: { uri, cid: "c" },
});

describe("idle-poll cost", () => {
  // What an empty poll costs is what scales with cron frequency: a poll with no new
  // mentions does no AI work at all, so the KV writes are the whole marginal cost of
  // running more often. On the Workers Free plan the KV write cap is 1,000/day, so a
  // single stray write per poll is the difference between a 2-minute cron fitting
  // and blowing the daily budget on an idle bot.
  function makeEnv() {
    const writes: string[] = [];
    return {
      env: {
        STATE: {
          get: async (k: string) => (k === "bsky:notif_cursor" ? "CUR" : null),
          put: async (k: string) => {
            writes.push(k);
          },
        },
        DB: {
          prepare: () => ({
            bind() {
              return this;
            },
            all: async () => ({ results: [] }),
            first: async () => null,
            run: async () => ({}),
          }),
        },
        // One vector hit -> a single candidate, so the pick short-circuits and the
        // reply path runs end to end without needing the rerank/LLM stubs.
        AI: { run: async () => ({ data: [[0.1]] }) },
        LYRICS_INDEX: {
          query: async () => ({
            matches: [{ id: "L1", score: 0.9, metadata: { line: "a line", band: "B", song: "S" } }],
          }),
        },
        BLUESKY_HANDLE: "bot.bsky.social",
        MATCH_TOP_K: "25",
        RERANK_TOP_N: "4",
        SNIPPET_MAX_CHARS: "260",
        PASSAGE_MAX_LINES: "8",
        LINE_MAX_CHARS: "150",
      } as unknown as Env,
      writes,
    };
  }

  it("writes nothing to KV when the cursor has not moved", async () => {
    const { env, writes } = makeEnv();
    vi.spyOn(bluesky, "listMentions").mockResolvedValue({ mentions: [], cursor: "CUR" });

    const stats = await handleMentions(env);

    expect(stats).toEqual({ scanned: 0, answered: 0 });
    expect(writes).toEqual([]); // Bluesky returns a cursor every call; unchanged = no write
  });

  it("writes the cursor once when it does move", async () => {
    const { env, writes } = makeEnv();
    vi.spyOn(bluesky, "listMentions").mockResolvedValue({ mentions: [], cursor: "NEXT" });

    await handleMentions(env);

    expect(writes).toEqual(["bsky:notif_cursor"]);
  });
});
