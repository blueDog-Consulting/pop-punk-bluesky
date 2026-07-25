import { describe, it, expect, vi } from "vitest";
import { bskyUrl, getDownvotedLineIds, listPosts, setVote } from "./analytics";
import type { Env } from "./env";

describe("bskyUrl", () => {
  it("converts an at:// post uri to a bsky.app permalink", () => {
    expect(bskyUrl("at://did:plc:abc123/app.bsky.feed.post/3k2aXyZ")).toBe(
      "https://bsky.app/profile/did:plc:abc123/post/3k2aXyZ",
    );
  });

  it("returns null for dry-run rows and unusable input", () => {
    expect(bskyUrl(null)).toBeNull();
    expect(bskyUrl(undefined)).toBeNull();
    expect(bskyUrl("")).toBeNull();
    expect(bskyUrl("https://example.com/not-an-at-uri")).toBeNull();
    expect(bskyUrl("at://did:plc:abc/app.bsky.feed.like/3k2a")).toBeNull();
  });
});

// Minimal D1 stub that records the SQL and bindings it was given.
function dbStub(result: unknown, meta: { changes?: number } = {}) {
  const calls: Array<{ sql: string; binds: unknown[] }> = [];
  const DB = {
    prepare(sql: string) {
      const entry = { sql, binds: [] as unknown[] };
      calls.push(entry);
      const stmt = {
        bind(...binds: unknown[]) {
          entry.binds = binds;
          return stmt;
        },
        all: async () => ({ results: result }),
        first: async () => (Array.isArray(result) ? result[0] : result),
        run: async () => ({ meta }),
      };
      return stmt;
    },
  };
  return { env: { DB } as unknown as Env, calls };
}

describe("setVote", () => {
  it("stores the vote and timestamp", async () => {
    const { env, calls } = dbStub(null, { changes: 1 });
    expect(await setVote(env, 42, 1, 1_700_000_000)).toBe(true);
    expect(calls[0].binds).toEqual([1, 1_700_000_000, 42]);
  });

  it("clears voted_at when the vote is reset to 0", async () => {
    const { env, calls } = dbStub(null, { changes: 1 });
    await setVote(env, 42, 0, 1_700_000_000);
    expect(calls[0].binds).toEqual([0, null, 42]);
  });

  it("reports false when no row matched", async () => {
    const { env } = dbStub(null, { changes: 0 });
    expect(await setVote(env, 999, -1, 1)).toBe(false);
  });

  it("rejects an invalid vote value", async () => {
    const { env } = dbStub(null);
    await expect(setVote(env, 1, 5, 1)).rejects.toThrow(/-1, 0 or 1/);
  });
});

describe("getDownvotedLineIds", () => {
  it("returns a set of line ids", async () => {
    const { env } = dbStub([{ line_id: "a" }, { line_id: "b" }]);
    const s = await getDownvotedLineIds(env);
    expect(s.has("a")).toBe(true);
    expect(s.has("b")).toBe(true);
    expect(s.size).toBe(2);
  });

  it("returns an empty set when the query fails (never blocks matching)", async () => {
    const env = {
      DB: {
        prepare() {
          throw new Error("no such table");
        },
      },
    } as unknown as Env;
    expect((await getDownvotedLineIds(env)).size).toBe(0);
  });
});

describe("listPosts", () => {
  it("builds filters and clamps the limit", async () => {
    const { env, calls } = dbStub([]);
    await listPosts(env, { kind: "reply", vote: -1, search: "summer", limit: 9999 });
    expect(calls[0].sql).toContain("kind = ?");
    expect(calls[0].sql).toContain("vote = ?");
    expect(calls[0].sql).toContain("LIKE ?");
    // kind, vote, 4x search LIKE, then limit (clamped to 200) + offset
    expect(calls[0].binds).toEqual(["reply", -1, "%summer%", "%summer%", "%summer%", "%summer%", 200, 0]);
  });

  it("omits the WHERE clause when unfiltered", async () => {
    const { env, calls } = dbStub([]);
    await listPosts(env);
    expect(calls[0].sql).not.toContain("WHERE");
    expect(calls[0].binds).toEqual([50, 0]);
  });
});

describe("vote-driven exclusion", () => {
  it("downvoted line ids are what matching filters on", async () => {
    // Guards the contract between analytics and match.ts.
    const { env } = dbStub([{ line_id: "panned-line" }]);
    const excluded = await getDownvotedLineIds(env);
    const vectorMatches = [{ id: "panned-line" }, { id: "good-line" }];
    const kept = vectorMatches.filter((m) => !excluded.has(m.id));
    expect(kept.map((k) => k.id)).toEqual(["good-line"]);
  });
});

// Silence unused-import lint concerns in strict mode.
void vi;
