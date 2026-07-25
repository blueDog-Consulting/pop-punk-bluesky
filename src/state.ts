import type { Env } from "./env";
import { DOWNVOTED_LINE_IDS_SQL } from "./analytics";

// ---- KV-backed state ---------------------------------------------------------

const K_SESSION = "bsky:session";
const K_CURSOR = "bsky:notif_cursor";

/**
 * How long a dedupe flag lives. Shared by reply-dedupe and original-post
 * repeat-avoidance because they answer the same question: how long before this
 * item may resurface.
 */
const DEDUPE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

export interface StoredSession {
  accessJwt: string;
  refreshJwt: string;
  did: string;
  handle: string;
}

export async function loadSession(env: Env): Promise<StoredSession | null> {
  return env.STATE.get<StoredSession>(K_SESSION, "json");
}

export async function saveSession(env: Env, s: StoredSession): Promise<void> {
  await env.STATE.put(K_SESSION, JSON.stringify(s));
}

export async function clearSession(env: Env): Promise<void> {
  await env.STATE.delete(K_SESSION);
}

export async function getNotifCursor(env: Env): Promise<string | undefined> {
  return (await env.STATE.get(K_CURSOR)) ?? undefined;
}

export async function setNotifCursor(env: Env, cursor: string): Promise<void> {
  await env.STATE.put(K_CURSOR, cursor);
}

/** A namespaced set of expiring KV flags — one shape for both dedupe uses. */
function kvFlag(prefix: string) {
  const key = (id: string) => `${prefix}:${id}`;
  return {
    async has(env: Env, id: string): Promise<boolean> {
      return (await env.STATE.get(key(id))) !== null;
    },
    async set(env: Env, id: string): Promise<void> {
      await env.STATE.put(key(id), "1", { expirationTtl: DEDUPE_TTL_SECONDS });
    },
  };
}

const handledNotifications = kvFlag("handled");
const recentlyPostedLines = kvFlag("recent");

/** Dedupe replies: has this notification already been answered? */
export const isHandled = (env: Env, uri: string) => handledNotifications.has(env, uri);
export const markHandled = (env: Env, uri: string) => handledNotifications.set(env, uri);

/** Avoid repeating the same line in original posts too often. */
export const wasRecentlyPosted = (env: Env, lineId: string) => recentlyPostedLines.has(env, lineId);
export const markRecentlyPosted = (env: Env, lineId: string) =>
  recentlyPostedLines.set(env, lineId);

// ---- D1 helpers --------------------------------------------------------------

export interface LyricLineRow {
  id: string;
  song_id: number;
  band_name: string;
  song_title: string;
  line: string;
  char_len: number;
  embedded: number;
  pos: number | null;
  candidate: number;
}

/** Upsert and return the id in one round trip (see also analytics.startRun). */
export async function upsertBand(env: Env, name: string, mbid?: string): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO bands (name, mbid) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET mbid = COALESCE(excluded.mbid, bands.mbid)
     RETURNING id`,
  )
    .bind(name, mbid ?? null)
    .first<{ id: number }>();
  return row!.id;
}

export async function upsertSong(
  env: Env,
  bandId: number,
  title: string,
  source: string,
  fetchedAt: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO songs (band_id, title, source, fetched_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(band_id, title) DO UPDATE SET source = excluded.source, fetched_at = excluded.fetched_at
     RETURNING id`,
  )
    .bind(bandId, title, source, fetchedAt)
    .first<{ id: number }>();
  return row!.id;
}

/**
 * A prepared insert for one lyric line. Returns the statement rather than running
 * it so callers can hand many to `env.DB.batch()` in a single round trip.
 * `char_len` is derived here so call sites don't carry it.
 *
 * Conflicts update `pos`/`candidate` instead of doing nothing, so a rebuild
 * backfills ordering onto rows that predate it without disturbing `embedded` —
 * re-embedding a line whose text hasn't changed would be pure waste.
 */
export const LYRIC_LINE_INSERT_SQL = `INSERT INTO lyric_lines
     (id, song_id, band_name, song_title, line, char_len, embedded, pos, candidate)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(id) DO UPDATE SET pos = excluded.pos, candidate = excluded.candidate`;

export function lyricLineInsert(
  env: Env,
  row: Pick<LyricLineRow, "id" | "song_id" | "band_name" | "song_title" | "line"> & {
    pos: number;
    candidate: boolean;
  },
): D1PreparedStatement {
  return env.DB.prepare(LYRIC_LINE_INSERT_SQL).bind(
    row.id,
    row.song_id,
    row.band_name,
    row.song_title,
    row.line,
    row.line.length,
    row.pos,
    row.candidate ? 1 : 0,
  );
}

/** Lines awaiting a vector. Context-only lines are never embedded or matched. */
export async function getUnembeddedLines(env: Env, limit: number): Promise<LyricLineRow[]> {
  const res = await env.DB.prepare(
    `SELECT * FROM lyric_lines WHERE embedded = 0 AND candidate = 1 LIMIT ?`,
  )
    .bind(limit)
    .all<LyricLineRow>();
  return res.results ?? [];
}

export interface PassageContext {
  /** Position of the matched line itself, or null if this row predates ordering. */
  matchPos: number | null;
  lines: Array<{ line: string; pos: number }>;
}

/**
 * The matched line plus its neighbours in the same song, for building a passage.
 *
 * One query, resolved by joining the table to itself on the match's id: the window
 * is a range scan over (song_id, pos). Downvoted lines are excluded here, at the
 * source, so a retired line can't reappear as someone else's context — the same
 * rule `getRandomLyricLines` applies, for the same reason.
 *
 * Returns `matchPos: null` for a line stored before positions existed; the caller
 * degrades to quoting that line alone.
 */
export const PASSAGE_CONTEXT_SQL = `SELECT n.line AS line, n.pos AS pos, m.pos AS match_pos
       FROM lyric_lines m
       JOIN lyric_lines n ON n.song_id = m.song_id
      WHERE m.id = ?
        AND m.pos IS NOT NULL
        AND n.pos BETWEEN m.pos - ? AND m.pos + ?
        AND n.id NOT IN (${DOWNVOTED_LINE_IDS_SQL})
      ORDER BY n.pos`;

export async function getPassageContext(
  env: Env,
  lineId: string,
  window: number,
): Promise<PassageContext> {
  const res = await env.DB.prepare(PASSAGE_CONTEXT_SQL)
    .bind(lineId, window, window)
    .all<{ line: string; pos: number; match_pos: number }>();

  const rows = res.results ?? [];
  return {
    matchPos: rows[0]?.match_pos ?? null,
    lines: rows.map((r) => ({ line: r.line, pos: r.pos })),
  };
}

/**
 * Flag lines as embedded. Uses json_each rather than an `IN (?,?,...)` list so the
 * batch size isn't capped by D1's 100-bound-parameter limit.
 */
export async function markLinesEmbedded(env: Env, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await env.DB.prepare(
    `UPDATE lyric_lines SET embedded = 1 WHERE id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(ids))
    .run();
}

/**
 * Random eligible lines for original posts.
 *
 * Eligibility is enforced here rather than by each caller: lines whose posts were
 * downvoted are excluded in SQL (predicate owned by analytics.ts), so any future
 * line consumer inherits the filter for free.
 *
 * Picks by range-scanning from a random point in the primary key instead of
 * `ORDER BY RANDOM()`, which would read and sort every row. Line ids are FNV-1a
 * hex, so they're uniformly distributed across the key space; the scan wraps when
 * it lands near the end.
 */
export async function getRandomLyricLines(env: Env, limit = 16): Promise<LyricLineRow[]> {
  const n = Math.max(1, limit);
  const sql = (cmp: string) =>
    `SELECT * FROM lyric_lines
     WHERE embedded = 1 AND candidate = 1 AND id ${cmp} ? AND id NOT IN (${DOWNVOTED_LINE_IDS_SQL})
     ORDER BY id LIMIT ?`;

  // Random 8-hex-digit cursor, matching the id prefix format.
  const cursor = Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, "0");

  const first = await env.DB.prepare(sql(">")).bind(cursor, n).all<LyricLineRow>();
  const rows = first.results ?? [];
  if (rows.length >= n) return rows;

  // Near the end of the key space — wrap around to pick up the remainder.
  const rest = await env.DB.prepare(sql("<=")).bind(cursor, n - rows.length).all<LyricLineRow>();
  return [...rows, ...(rest.results ?? [])];
}

/**
 * Size of the matchable corpus. Counts candidates only — context-only lines exist
 * to pad passages, so including them would inflate the number without the bot
 * having gained anything new to say.
 */
export async function countLyricLines(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM lyric_lines WHERE candidate = 1`,
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function isFetchCached(
  env: Env,
  cacheKey: string,
  ttlSeconds: number,
  now: number,
): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT fetched_at FROM fetch_cache WHERE cache_key = ?`)
    .bind(cacheKey)
    .first<{ fetched_at: number }>();
  return row != null && now - row.fetched_at < ttlSeconds;
}

export async function setFetchCached(
  env: Env,
  cacheKey: string,
  status: "hit" | "miss",
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO fetch_cache (cache_key, status, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET status = excluded.status, fetched_at = excluded.fetched_at`,
  )
    .bind(cacheKey, status, now)
    .run();
}
