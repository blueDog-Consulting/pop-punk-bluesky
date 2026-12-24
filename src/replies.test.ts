import { describe, it, expect, vi, afterEach } from "vitest";
import { isSafeToAnswer, cleanPostText, handleMentions, replyToPost } from "./replies";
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
          get: async () => null,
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

  it("writes nothing to KV on an idle poll", async () => {
    const { env, writes } = makeEnv();
    vi.spyOn(bluesky, "listMentions").mockResolvedValue([]);

    const stats = await handleMentions(env);

    expect(stats).toEqual({ scanned: 0, answered: 0, errored: 0 });
    expect(writes).toEqual([]);
  });
});

describe("mention isolation", () => {
  it("a throwing mention doesn't block the ones behind it", async () => {
    // A poisoned mention (model runaway, transient API failure) must cost only
    // itself — not every mention behind it in the batch, and not every poll after,
    // which is what happened while the loop let one throw abort the whole run.
    const mention = (uri: string) => ({
      uri,
      cid: "c",
      reason: "mention" as const,
      authorHandle: "someone.bsky.social",
      authorDid: "did:plc:x",
      text: "what's a good song?",
      root: { uri, cid: "c" },
      parent: { uri, cid: "c" },
    });

    const writes: string[] = [];
    const env = {
      STATE: {
        get: async () => null,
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
      // First embed call (for the first mention) fails; every call after succeeds
      // with a single vector hit, so the second mention's pick short-circuits.
      AI: {
        run: (() => {
          let calls = 0;
          return async () => {
            calls++;
            if (calls === 1) throw new Error("model error");
            return { data: [[0.1]] };
          };
        })(),
      },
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
    } as unknown as Env;

    vi.spyOn(bluesky, "listMentions").mockResolvedValue([mention("at://m1"), mention("at://m2")]);
    vi.spyOn(bluesky, "reply").mockResolvedValue({ uri: "at://reply", cid: "r" });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const stats = await handleMentions(env);

    expect(stats).toEqual({ scanned: 2, answered: 1, errored: 1 });
    // Both get marked handled — the failing one so it isn't retried on every
    // poll for the rest of the day.
    expect(writes).toContain("handled:at://m1");
    expect(writes).toContain("handled:at://m2");
  });
});

describe("which mentions a poll considers", () => {
  const from = (uri: string, authorDid: string) => ({
    uri,
    cid: "c",
    reason: "reply" as const,
    authorHandle: "someone.bsky.social",
    authorDid,
    text: "nice one",
    root: { uri, cid: "c" },
    parent: { uri, cid: "c" },
  });
  // Everything already handled, so the poll stops before any AI work.
  const env = {
    STATE: { get: async () => "1", put: async () => {} },
    DB: { prepare: () => ({ all: async () => ({ results: [] }) }) },
    BLUESKY_HANDLE: "bot.bsky.social",
  } as unknown as Env;

  it("looks back one day, well inside the 30-day life of a handled flag", async () => {
    const list = vi.spyOn(bluesky, "listMentions").mockResolvedValue([]);
    const before = Date.now();
    await handleMentions(env);
    const since = list.mock.calls[0]![1];
    expect(since).toBeGreaterThanOrEqual(before - 24 * 60 * 60 * 1000);
    expect(since).toBeLessThanOrEqual(Date.now() - 24 * 60 * 60 * 1000);
  });

  it("never answers the sibling bots, which would answer back forever", async () => {
    vi.spyOn(bluesky, "listMentions").mockResolvedValue([
      from("at://pop", "did:plc:5dpkeci4oeiihjhwvpamh3cq"),
      from("at://grunge", "did:plc:5p6iao2ysk75s2s4mci7hmbw"),
      from("at://jerbot", "did:plc:dqf6v66ln6vdvinelyajjzpb"),
      from("at://person", "did:plc:x"),
    ]);
    expect((await handleMentions(env)).scanned).toBe(1);
  });
});

describe("reply dedupe on the shared path", () => {
  const target = {
    uri: "at://already",
    cid: "c",
    reason: "mention" as const,
    authorHandle: "someone.bsky.social",
    authorDid: "did:plc:x",
    text: "what's a good song?",
    root: { uri: "at://already", cid: "c" },
    parent: { uri: "at://already", cid: "c" },
  };
  const settings = {
    matchTopK: 25,
    rerankTopN: 4,
    snippetMaxChars: 260,
    passageMaxLines: 8,
    lineMaxChars: 150,
  };
  // Enough to get past dedupe and reach the match, which finds nothing — these
  // tests are about the gate, not what happens after it.
  const envWith = (handled: string[], get = async (k: string) => (handled.includes(k) ? "1" : null)) =>
    ({
      STATE: { get },
      AI: { run: async () => ({ data: [[0.1]] }) },
      LYRICS_INDEX: { query: async () => ({ matches: [] }) },
      AI_EMBED_MODEL: "e",
    }) as unknown as Env;

  it("refuses a post the bot has already answered", async () => {
    // The manual route had no dedupe at all, so pasting a URL the poller already
    // answered — or pasting the same one twice — published a second public reply.
    const out = await replyToPost(
      envWith(["handled:at://already"]),
      target,
      settings,
      new Set(),
      "bot.bsky.social",
    );
    expect(out).toEqual({ replied: false, reason: "already-answered" });
  });

  it("re-answers when force is set, so a deliberate repeat is a decision", async () => {
    const out = await replyToPost(
      envWith(["handled:at://already"]),
      target,
      settings,
      new Set(),
      "bot.bsky.social",
      { force: true },
    );
    // Past the dedupe; stops at the match for lack of a corpus in this env.
    expect(out.reason).toBe("no-match");
  });

  it("skips the read when the poller has already checked in its batch", async () => {
    const get = vi.fn(async () => null);
    await replyToPost(
      envWith([], get),
      target,
      settings,
      new Set(),
      "bot.bsky.social",
      { alreadyChecked: true },
    );
    expect(get).not.toHaveBeenCalledWith("handled:at://already");
  });
});
