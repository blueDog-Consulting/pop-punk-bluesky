import { afterEach, describe, it, expect, vi } from "vitest";
import {
  bskyUrl,
  collectMentions,
  missingSecrets,
  REQUIRED_SECRETS,
  type NotificationPage,
  listMentions,
  reply,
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

describe("saved Bluesky session", () => {
  const DID = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
  const POST = `at://${DID}/app.bsky.feed.post/3n5gjex57zs25`;
  const CID = "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a";
  const didDoc = {
    id: DID,
    service: [
      { id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.test" },
    ],
  };
  const account = { did: DID, handle: "bot.test", didDoc, emailConfirmed: true, active: true };

  /** A fake Bluesky server plus an env whose KV already holds the "old" tokens. */
  function setup({ expired = false, revoked = false } = {}) {
    const calls: Array<{ host: string; method: string; auth: string | null; body: any }> = [];
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const method = url.pathname.replace("/xrpc/", "").split(".").pop()!;
      const auth = req.headers.get("authorization")?.replace("Bearer ", "") ?? null;
      const text = await req.text();
      calls.push({ host: url.host, method, auth, body: text ? JSON.parse(text) : null });

      if (method === "createSession")
        return json({ ...account, accessJwt: "login-access", refreshJwt: "login-refresh" });
      if (method === "refreshSession")
        return revoked
          ? json({ error: "ExpiredToken", message: "Token has been revoked" }, 400)
          : json({ ...account, accessJwt: "new-access", refreshJwt: "new-refresh" });
      if (expired && auth === "old-access")
        return json({ error: "ExpiredToken", message: "Token has expired" }, 400);
      if (method === "getSession") return json(account);
      if (method === "listNotifications") return json({ notifications: [] });
      if (method === "createRecord") return json({ uri: POST, cid: CID });
      return json({ error: "MethodNotImplemented" }, 501);
    });

    const saved = { accessJwt: "old-access", refreshJwt: "old-refresh", did: DID, handle: "bot.test" };
    const put = vi.fn(async (_key: string, _value: string) => {});
    const env = {
      BLUESKY_HANDLE: "bot.test",
      BLUESKY_APP_PASSWORD: "pw",
      DRY_RUN: "false",
      STATE: { get: async () => saved, put, delete: async () => {} },
    } as unknown as Env;
    return { env, put, methods: () => calls.map((c) => c.method), calls };
  }

  afterEach(() => vi.unstubAllGlobals());

  it("is reused by an idle poll with no token refresh and no KV write", async () => {
    const { env, put, methods, calls } = setup();
    await listMentions(env, 0);
    expect(methods()).toEqual(["getSession", "listNotifications"]);
    expect(calls[1]).toMatchObject({ host: "pds.test", auth: "old-access" });
    expect(put).not.toHaveBeenCalled();
  });

  it("is refreshed and saved once when the access token has expired", async () => {
    const { env, put, calls } = setup({ expired: true });
    await listMentions(env, 0);
    expect(calls.at(-1)).toMatchObject({ method: "listNotifications", auth: "new-access" });
    expect(put).toHaveBeenCalledTimes(1);
    expect(JSON.parse(put.mock.calls[0][1])).toMatchObject({
      accessJwt: "new-access",
      refreshJwt: "new-refresh",
    });
  });

  it("falls back to a fresh login when it can no longer be refreshed", async () => {
    const { env, methods, calls } = setup({ expired: true, revoked: true });
    await listMentions(env, 0);
    expect(methods()).toContain("createSession");
    expect(calls.at(-1)).toMatchObject({ method: "listNotifications", auth: "login-access" });
  });

  it("sends a reply under the right parent and root", async () => {
    const { env, calls } = setup();
    const ref = { root: { uri: POST, cid: CID }, parent: { uri: `${POST}2`, cid: CID } };
    expect(await reply(env, "hi #tag", ref)).toEqual({ uri: POST, cid: CID });
    expect(calls.at(-1)!.body).toMatchObject({
      repo: DID,
      collection: "app.bsky.feed.post",
      record: { $type: "app.bsky.feed.post", text: "hi #tag", reply: ref },
    });
  });
});
