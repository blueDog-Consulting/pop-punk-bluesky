import { describe, it, expect, vi } from "vitest";
import {
  bskyUrl,
  collectMentions,
  missingSecrets,
  REQUIRED_SECRETS,
  type NotificationPage,
} from "./bluesky";
import type { Env } from "./env";

describe("missingSecrets", () => {
  it("names the secrets that are absent", () => {
    expect(missingSecrets({} as Partial<Env>)).toEqual([
      "BLUESKY_HANDLE",
      "BLUESKY_APP_PASSWORD",
    ]);
    expect(missingSecrets({ BLUESKY_HANDLE: "a.bsky.social" } as Partial<Env>)).toEqual([
      "BLUESKY_APP_PASSWORD",
    ]);
  });

  it("treats an empty string as missing (a skipped `secret put` prompt)", () => {
    expect(
      missingSecrets({ BLUESKY_HANDLE: "", BLUESKY_APP_PASSWORD: "pw" } as Partial<Env>),
    ).toEqual(["BLUESKY_HANDLE"]);
  });

  it("is empty when both are set", () => {
    expect(
      missingSecrets({ BLUESKY_HANDLE: "a.bsky.social", BLUESKY_APP_PASSWORD: "pw" } as Partial<Env>),
    ).toEqual([]);
  });

  it("covers exactly the credentials login() needs", () => {
    expect([...REQUIRED_SECRETS]).toEqual(["BLUESKY_HANDLE", "BLUESKY_APP_PASSWORD"]);
  });
});

import { parseBskyUrl } from "./bluesky";

describe("parseBskyUrl", () => {
  it("parses a bsky.app URL with a handle", () => {
    expect(parseBskyUrl("https://bsky.app/profile/jerdog.dev/post/3k2aXyZ")).toEqual({
      actor: "jerdog.dev",
      rkey: "3k2aXyZ",
    });
  });

  it("parses a bsky.app URL with a DID", () => {
    expect(parseBskyUrl("https://bsky.app/profile/did:plc:abc123/post/3k2aXyZ")).toEqual({
      actor: "did:plc:abc123",
      rkey: "3k2aXyZ",
    });
  });

  it("parses an at:// URI", () => {
    expect(parseBskyUrl("at://did:plc:abc123/app.bsky.feed.post/3k2aXyZ")).toEqual({
      actor: "did:plc:abc123",
      rkey: "3k2aXyZ",
    });
  });

  it("tolerates surrounding whitespace, query strings and fragments", () => {
    expect(parseBskyUrl("  https://bsky.app/profile/a.bsky.social/post/3k2a?x=1#y  ")).toEqual({
      actor: "a.bsky.social",
      rkey: "3k2a",
    });
  });

  it("rejects non-post references and junk", () => {
    expect(parseBskyUrl("")).toBeNull();
    expect(parseBskyUrl("not a url")).toBeNull();
    expect(parseBskyUrl("https://bsky.app/profile/a.bsky.social")).toBeNull();
    expect(parseBskyUrl("https://example.com/profile/a/post/3k2a")).toBeNull();
    // A like record is not a post.
    expect(parseBskyUrl("at://did:plc:abc/app.bsky.feed.like/3k2a")).toBeNull();
  });
});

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

describe("collectMentions", () => {
  // Item i was indexed at time i, so a higher number is newer.
  const item = (i: number, reason = "mention"): NotificationPage["notifications"][number] => ({
    uri: `at://n${i}`,
    cid: `c${i}`,
    reason,
    author: { handle: "someone.bsky.social", did: "did:plc:x" },
    record: { text: `post ${i}` },
    indexedAt: new Date(i).toISOString(),
  });

  // Pages the way Bluesky does: newest first, and the cursor leads to OLDER items.
  const server = (items: NotificationPage["notifications"], pageSize: number) =>
    vi.fn(async (cursor?: string): Promise<NotificationPage> => {
      const older = items
        .filter((n) => !cursor || n.indexedAt < cursor)
        .sort((a, b) => b.indexedAt.localeCompare(a.indexedAt));
      const page = older.slice(0, pageSize);
      return {
        notifications: page,
        cursor: older.length > pageSize ? page.at(-1)!.indexedAt : undefined,
      };
    });
  const uris = (ms: Array<{ uri: string }>) => ms.map((m) => m.uri);

  it("still sees new mentions once the account has more than one page of history", async () => {
    // The regression: once history outgrew a page, the saved cursor pinned every
    // later poll to the old end of the list and new mentions were never read.
    const items = [1, 2, 3, 4, 5].map((i) => item(i));
    const fetchPage = server(items, 2);
    await collectMentions(fetchPage, 4);

    items.push(item(6));
    expect(uris(await collectMentions(fetchPage, 4))).toEqual(["at://n6", "at://n5", "at://n4"]);
  });

  it("stops at the age limit instead of walking the whole history", async () => {
    const fetchPage = server([1, 2, 3, 4, 5, 6].map((i) => item(i)), 2);
    expect(uris(await collectMentions(fetchPage, 5))).toEqual(["at://n6", "at://n5"]);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("pages past likes and follows to reach a mention behind them", async () => {
    const fetchPage = server([item(1), item(2, "like"), item(3, "follow"), item(4, "reply")], 2);
    expect(uris(await collectMentions(fetchPage, 0))).toEqual(["at://n4", "at://n1"]);
  });

  it("gives up after a bounded number of pages, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchPage = server(Array.from({ length: 20 }, (_, i) => item(i + 1)), 1);
    expect(await collectMentions(fetchPage, 0)).toHaveLength(5);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
