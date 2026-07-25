import { describe, it, expect } from "vitest";
import { missingSecrets, REQUIRED_SECRETS } from "./bluesky";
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
