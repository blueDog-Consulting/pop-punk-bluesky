import type { Env } from "./env";

// Recording and querying of runs, posts, and feedback for the dashboard.

export type PostKind = "reply" | "original";

export interface RecordPostInput {
  uri?: string | null;
  cid?: string | null;
  kind: PostKind;
  text: string;
  lineId?: string | null;
  bandName?: string | null;
  songTitle?: string | null;
  vectorScore?: number | null;
  rerankScore?: number | null;
  pickReason?: string | null;
  textModel?: string | null;
  replyToUri?: string | null;
  replyToHandle?: string | null;
  replyToText?: string | null;
  dryRun: boolean;
  createdAt: number;
}

export interface PostRow {
  id: number;
  uri: string | null;
  cid: string | null;
  kind: PostKind;
  text: string;
  line_id: string | null;
  band_name: string | null;
  song_title: string | null;
  vector_score: number | null;
  rerank_score: number | null;
  pick_reason: string | null;
  text_model: string | null;
  reply_to_uri: string | null;
  reply_to_handle: string | null;
  reply_to_text: string | null;
  dry_run: number;
  created_at: number;
  vote: number;
  voted_at: number | null;
}

export interface RunRow {
  id: number;
  kind: string;
  trigger: string;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  ok: number | null;
  stats: string | null;
  error: string | null;
}

// ---- writes ------------------------------------------------------------------

export async function recordPost(env: Env, p: RecordPostInput): Promise<void> {
  // ON CONFLICT keeps re-delivery of the same post from creating duplicates.
  await env.DB.prepare(
    `INSERT INTO posts (
       uri, cid, kind, text, line_id, band_name, song_title,
       vector_score, rerank_score, pick_reason, text_model,
       reply_to_uri, reply_to_handle, reply_to_text, dry_run, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(uri) DO NOTHING`,
  )
    .bind(
      p.uri ?? null,
      p.cid ?? null,
      p.kind,
      p.text,
      p.lineId ?? null,
      p.bandName ?? null,
      p.songTitle ?? null,
      p.vectorScore ?? null,
      p.rerankScore ?? null,
      p.pickReason ?? null,
      p.textModel ?? null,
      p.replyToUri ?? null,
      p.replyToHandle ?? null,
      p.replyToText ?? null,
      p.dryRun ? 1 : 0,
      p.createdAt,
    )
    .run();
}

/** Open a run record and return its id (or null if the write failed). */
export async function startRun(
  env: Env,
  kind: string,
  trigger: "cron" | "manual",
  startedAt: number,
): Promise<number | null> {
  try {
    const res = await env.DB.prepare(
      `INSERT INTO runs (kind, trigger, started_at) VALUES (?, ?, ?) RETURNING id`,
    )
      .bind(kind, trigger, startedAt)
      .first<{ id: number }>();
    return res?.id ?? null;
  } catch {
    return null; // analytics must never break the actual work
  }
}

export async function finishRun(
  env: Env,
  id: number | null,
  finishedAt: number,
  ok: boolean,
  stats?: unknown,
  error?: string,
): Promise<void> {
  if (id == null) return;
  try {
    await env.DB.prepare(
      `UPDATE runs
         SET finished_at = ?, duration_ms = (? - started_at) * 1000, ok = ?, stats = ?, error = ?
       WHERE id = ?`,
    )
      .bind(
        finishedAt,
        finishedAt,
        ok ? 1 : 0,
        stats === undefined ? null : JSON.stringify(stats),
        error ?? null,
        id,
      )
      .run();
  } catch {
    // ignore
  }
}

/** Record a 👍 (1), 👎 (-1) or clear (0). Returns true if a row was updated. */
export async function setVote(env: Env, postId: number, vote: number, now: number): Promise<boolean> {
  if (![-1, 0, 1].includes(vote)) throw new Error("vote must be -1, 0 or 1");
  const res = await env.DB.prepare(
    `UPDATE posts SET vote = ?, voted_at = ? WHERE id = ?`,
  )
    .bind(vote, vote === 0 ? null : now, postId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// ---- reads -------------------------------------------------------------------

export interface Summary {
  totalPosts: number;
  replies: number;
  originals: number;
  dryRuns: number;
  upvotes: number;
  downvotes: number;
  unrated: number;
  avgRerank: number | null;
  lastPostAt: number | null;
  corpusLines: number;
  runs24h: number;
  failures24h: number;
}

export async function getSummary(env: Env, now: number): Promise<Summary> {
  const since = now - 86_400;
  const p = await env.DB.prepare(
    `SELECT
       COUNT(*)                                        AS total,
       SUM(CASE WHEN kind = 'reply' THEN 1 ELSE 0 END) AS replies,
       SUM(CASE WHEN kind = 'original' THEN 1 ELSE 0 END) AS originals,
       SUM(dry_run)                                    AS dry_runs,
       SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END)       AS up,
       SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END)      AS down,
       SUM(CASE WHEN vote = 0 THEN 1 ELSE 0 END)       AS unrated,
       AVG(rerank_score)                               AS avg_rerank,
       MAX(created_at)                                 AS last_at
     FROM posts`,
  ).first<Record<string, number | null>>();

  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failed
     FROM runs WHERE started_at >= ?`,
  )
    .bind(since)
    .first<{ n: number; failed: number | null }>();

  const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM lyric_lines`).first<{ n: number }>();

  return {
    totalPosts: p?.total ?? 0,
    replies: p?.replies ?? 0,
    originals: p?.originals ?? 0,
    dryRuns: p?.dry_runs ?? 0,
    upvotes: p?.up ?? 0,
    downvotes: p?.down ?? 0,
    unrated: p?.unrated ?? 0,
    avgRerank: p?.avg_rerank ?? null,
    lastPostAt: p?.last_at ?? null,
    corpusLines: c?.n ?? 0,
    runs24h: r?.n ?? 0,
    failures24h: r?.failed ?? 0,
  };
}

export interface PostFilter {
  kind?: PostKind;
  vote?: number;
  search?: string;
  limit?: number;
  offset?: number;
}

/** Build the shared WHERE clause so listing and counting can't drift apart. */
function postsWhere(f: PostFilter): { clause: string; binds: unknown[] } {
  const where: string[] = [];
  const binds: unknown[] = [];

  if (f.kind) {
    where.push("kind = ?");
    binds.push(f.kind);
  }
  if (f.vote !== undefined) {
    where.push("vote = ?");
    binds.push(f.vote);
  }
  if (f.search) {
    where.push("(text LIKE ? OR band_name LIKE ? OR song_title LIKE ? OR reply_to_handle LIKE ?)");
    const like = `%${f.search}%`;
    binds.push(like, like, like, like);
  }

  return { clause: where.length ? `WHERE ${where.join(" AND ")}` : "", binds };
}

export async function listPosts(env: Env, f: PostFilter = {}): Promise<PostRow[]> {
  const { clause, binds } = postsWhere(f);
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);

  const res = await env.DB.prepare(
    `SELECT * FROM posts ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  )
    .bind(...binds, limit, offset)
    .all<PostRow>();
  return res.results ?? [];
}

/** Total rows matching the same filter, for pagination. */
export async function countPosts(env: Env, f: PostFilter = {}): Promise<number> {
  const { clause, binds } = postsWhere(f);
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM posts ${clause}`)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function listRuns(env: Env, limit = 20): Promise<RunRow[]> {
  const res = await env.DB.prepare(
    `SELECT * FROM runs ORDER BY started_at DESC, id DESC LIMIT ?`,
  )
    .bind(Math.min(Math.max(limit, 1), 100))
    .all<RunRow>();
  return res.results ?? [];
}

/**
 * Lyric lines that produced a downvoted post. Matching excludes these so a 👎
 * actually changes future behaviour instead of just being recorded.
 */
export async function getDownvotedLineIds(env: Env): Promise<Set<string>> {
  try {
    const res = await env.DB.prepare(
      `SELECT DISTINCT line_id FROM posts WHERE vote = -1 AND line_id IS NOT NULL`,
    ).all<{ line_id: string }>();
    return new Set((res.results ?? []).map((r) => r.line_id));
  } catch {
    return new Set();
  }
}

/** Per-band vote tallies — which bands land and which don't. */
export async function bandLeaderboard(
  env: Env,
  limit = 10,
): Promise<Array<{ band: string; posts: number; up: number; down: number }>> {
  const res = await env.DB.prepare(
    `SELECT band_name AS band,
            COUNT(*) AS posts,
            SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) AS up,
            SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS down
     FROM posts WHERE band_name IS NOT NULL
     GROUP BY band_name
     ORDER BY (SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) - SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END)) DESC,
              COUNT(*) DESC
     LIMIT ?`,
  )
    .bind(limit)
    .all<{ band: string; posts: number; up: number; down: number }>();
  return res.results ?? [];
}

// ---- helpers -----------------------------------------------------------------

/**
 * Convert an at:// post URI into a bsky.app permalink so the dashboard can link
 * straight to the live post. Returns null for dry-run rows (no URI yet).
 *   at://did:plc:abc/app.bsky.feed.post/3k2a -> https://bsky.app/profile/did:plc:abc/post/3k2a
 */
export function bskyUrl(uri: string | null | undefined): string | null {
  if (!uri) return null;
  const m = uri.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/(.+)$/);
  if (!m) return null;
  return `https://bsky.app/profile/${m[1]}/post/${m[2]}`;
}
