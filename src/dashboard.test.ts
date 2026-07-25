import { describe, it, expect } from "vitest";
import { esc, timeAgo, renderDashboard } from "./dashboard";
import type { PostRow, RunRow, Summary } from "./analytics";
import type { Env } from "./env";

describe("esc", () => {
  it("escapes HTML-significant characters", () => {
    expect(esc('<script>alert("x")</script>')).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;",
    );
    expect(esc("a & b")).toBe("a &amp; b");
    expect(esc("it's")).toBe("it&#39;s");
  });

  it("renders null/undefined as empty", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
  });
});

describe("timeAgo", () => {
  const now = 1_000_000;
  it("formats relative times", () => {
    expect(timeAgo(now - 5, now)).toBe("5s ago");
    expect(timeAgo(now - 120, now)).toBe("2m ago");
    expect(timeAgo(now - 7200, now)).toBe("2h ago");
    expect(timeAgo(now - 172_800, now)).toBe("2d ago");
  });
  it("handles missing timestamps", () => {
    expect(timeAgo(null, now)).toBe("—");
  });
});

const summary: Summary = {
  totalPosts: 3,
  replies: 2,
  originals: 1,
  dryRuns: 1,
  upvotes: 2,
  downvotes: 1,
  unrated: 0,
  avgRerank: 0.812,
  lastPostAt: 999_000,
  corpusLines: 12_640,
  runs24h: 5,
  failures24h: 1,
};

function post(over: Partial<PostRow> = {}): PostRow {
  return {
    id: 1,
    uri: "at://did:plc:abc/app.bsky.feed.post/3k2a",
    cid: "cid1",
    kind: "reply",
    text: "a synthetic line\n— Example Band, “Sample Song”",
    line_id: "line-1",
    band_name: "Example Band",
    song_title: "Sample Song",
    vector_score: 0.78,
    rerank_score: 0.95,
    pick_reason: "matches the mood",
    text_model: "@cf/google/gemma-4-26b-a4b-it",
    reply_to_uri: "at://did:plc:xyz/app.bsky.feed.post/9zz",
    reply_to_handle: "someone.bsky.social",
    reply_to_text: "what's a good summer song?",
    dry_run: 0,
    created_at: 999_000,
    vote: 0,
    voted_at: null,
    ...over,
  };
}

const run: RunRow = {
  id: 1,
  kind: "poll",
  trigger: "cron",
  started_at: 998_000,
  finished_at: 998_002,
  duration_ms: 2000,
  ok: 1,
  stats: '{"scanned":3,"answered":2}',
  error: null,
};

const env = {
  AI_TEXT_MODEL: "@cf/google/gemma-4-26b-a4b-it",
  DRY_RUN: "false",
} as unknown as Env;

function render(over: Partial<Parameters<typeof renderDashboard>[0]> = {}) {
  return renderDashboard({
    summary,
    posts: [post()],
    runs: [run],
    settings: { matchTopK: 25, rerankTopN: 4, snippetMaxChars: 150 },
    overridden: ["rerankTopN"],
    bands: [{ band: "Example Band", posts: 3, up: 2, down: 1 }],
    filter: {},
    now: 1_000_000,
    env,
    ...over,
  });
}

describe("renderDashboard", () => {
  it("renders summary metrics", () => {
    const html = render();
    expect(html).toContain("12,640");        // corpus lines
    expect(html).toContain("0.812");         // avg rerank
    expect(html).toContain("67%");           // approval: 2 up / 3 rated
  });

  it("shows the live/dry-run badge from env", () => {
    expect(render()).toContain(">LIVE<");
    const dry = renderDashboard({
      summary, posts: [], runs: [], bands: [], filter: {}, now: 1_000_000,
      settings: { matchTopK: 25, rerankTopN: 4, snippetMaxChars: 150 },
      overridden: [],
      env: { ...env, DRY_RUN: "true" } as unknown as Env,
    });
    expect(dry).toContain(">DRY RUN<");
  });

  it("links posts to bsky.app and the parent thread", () => {
    const html = render();
    expect(html).toContain("https://bsky.app/profile/did:plc:abc/post/3k2a");
    expect(html).toContain("https://bsky.app/profile/did:plc:xyz/post/9zz");
  });

  it("marks the current vote state on the buttons", () => {
    const up = render({ posts: [post({ vote: 1 })] });
    expect(up).toMatch(/data-vote="1"\s+class="on-up"/);
    expect(up).not.toMatch(/data-vote="-1"\s+class="on-down"/);

    const down = render({ posts: [post({ vote: -1 })] });
    expect(down).toMatch(/data-vote="-1"\s+class="on-down"/);
    expect(down).not.toMatch(/data-vote="1"\s+class="on-up"/);

    // Unrated: both buttons render with an empty class.
    const unrated = render({ posts: [post({ vote: 0 })] });
    expect(unrated).toMatch(/data-vote="1"\s+class=""/);
    expect(unrated).toMatch(/data-vote="-1"\s+class=""/);
  });

  it("flags overridden tuning values", () => {
    expect(render()).toContain("(modified)");
  });

  it("renders current tuning values into the form", () => {
    const html = render();
    expect(html).toContain('id="rerankTopN" name="rerankTopN" type="number" value="4"');
    expect(html).toContain('id="matchTopK" name="matchTopK" type="number" value="25"');
  });

  it("escapes untrusted post content", () => {
    const html = render({
      posts: [post({ reply_to_text: '<img src=x onerror=alert(1)>', reply_to_handle: "a<b" })],
    });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain("a&lt;b");
  });

  it("shows empty states", () => {
    const html = render({ posts: [], runs: [] });
    expect(html).toContain("No posts yet");
    expect(html).toContain("No runs recorded yet");
  });

  it("marks dry-run rows", () => {
    expect(render({ posts: [post({ dry_run: 1, uri: null })] })).toContain(">dry<");
  });
});
