import type { Env } from "./env";

// ---- KV-backed state ---------------------------------------------------------

const K_SESSION = "bsky:session";
const K_CURSOR = "bsky:notif_cursor";
const handledKey = (uri: string) => `handled:${uri}`;
const recentLineKey = (id: string) => `recent:${id}`;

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

// Dedupe replies: has this notification already been answered?
export async function isHandled(env: Env, uri: string): Promise<boolean> {
  return (await env.STATE.get(handledKey(uri))) !== null;
}

export async function markHandled(env: Env, uri: string): Promise<void> {
  // Keep for 30 days; notifications older than that won't resurface.
  await env.STATE.put(handledKey(uri), "1", { expirationTtl: 60 * 60 * 24 * 30 });
}

// Avoid repeating the same line in original posts too often.
export async function wasRecentlyPosted(env: Env, lineId: string): Promise<boolean> {
  return (await env.STATE.get(recentLineKey(lineId))) !== null;
}

export async function markRecentlyPosted(env: Env, lineId: string): Promise<void> {
  await env.STATE.put(recentLineKey(lineId), "1", { expirationTtl: 60 * 60 * 24 * 30 });
}

// ---- D1 helpers --------------------------------------------------------------

export interface LyricLineRow {
  id: string;
  song_id: number;
  band_name: string;
  song_title: string;
  line: string;
  char_len: number;
  embedded: number;
}

export async function upsertBand(env: Env, name: string, mbid?: string): Promise<number> {
  await env.DB.prepare(
    `INSERT INTO bands (name, mbid) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET mbid = COALESCE(excluded.mbid, bands.mbid)`,
  )
    .bind(name, mbid ?? null)
    .run();
  const row = await env.DB.prepare(`SELECT id FROM bands WHERE name = ?`)
    .bind(name)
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
  await env.DB.prepare(
    `INSERT INTO songs (band_id, title, source, fetched_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(band_id, title) DO UPDATE SET source = excluded.source, fetched_at = excluded.fetched_at`,
  )
    .bind(bandId, title, source, fetchedAt)
    .run();
  const row = await env.DB.prepare(`SELECT id FROM songs WHERE band_id = ? AND title = ?`)
    .bind(bandId, title)
    .first<{ id: number }>();
  return row!.id;
}

export async function insertLyricLine(env: Env, row: Omit<LyricLineRow, "embedded">): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO lyric_lines (id, song_id, band_name, song_title, line, char_len, embedded)
     VALUES (?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(id) DO NOTHING`,
  )
    .bind(row.id, row.song_id, row.band_name, row.song_title, row.line, row.char_len)
    .run();
}

export async function getUnembeddedLines(env: Env, limit: number): Promise<LyricLineRow[]> {
  const res = await env.DB.prepare(
    `SELECT id, song_id, band_name, song_title, line, char_len, embedded
     FROM lyric_lines WHERE embedded = 0 LIMIT ?`,
  )
    .bind(limit)
    .all<LyricLineRow>();
  return res.results ?? [];
}

export async function markLinesEmbedded(env: Env, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  await env.DB.prepare(`UPDATE lyric_lines SET embedded = 1 WHERE id IN (${placeholders})`)
    .bind(...ids)
    .run();
}

export async function getLyricLineById(env: Env, id: string): Promise<LyricLineRow | null> {
  return env.DB.prepare(
    `SELECT id, song_id, band_name, song_title, line, char_len, embedded FROM lyric_lines WHERE id = ?`,
  )
    .bind(id)
    .first<LyricLineRow>();
}

/**
 * Random eligible lines for original posts, best-effort shuffled by D1.
 *
 * Eligibility is enforced here rather than by each caller: lines whose posts were
 * downvoted are excluded in SQL, so any future line consumer inherits the filter
 * for free. Returns a batch because the scan+sort dominates the cost — fetching
 * several candidates costs about the same as one and lets the caller retry
 * in-memory instead of re-querying.
 */
export async function getRandomLyricLines(env: Env, limit = 16): Promise<LyricLineRow[]> {
  const res = await env.DB.prepare(
    `SELECT id, song_id, band_name, song_title, line, char_len, embedded
     FROM lyric_lines
     WHERE embedded = 1
       AND id NOT IN (SELECT line_id FROM posts WHERE vote = -1 AND line_id IS NOT NULL)
     ORDER BY RANDOM() LIMIT ?`,
  )
    .bind(Math.max(1, limit))
    .all<LyricLineRow>();
  return res.results ?? [];
}

export async function countLyricLines(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM lyric_lines`).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function isFetchCached(env: Env, cacheKey: string, ttlSeconds: number, now: number): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT fetched_at FROM fetch_cache WHERE cache_key = ?`)
    .bind(cacheKey)
    .first<{ fetched_at: number }>();
  return row != null && now - row.fetched_at < ttlSeconds;
}

export async function setFetchCached(env: Env, cacheKey: string, status: "hit" | "miss", now: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO fetch_cache (cache_key, status, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET status = excluded.status, fetched_at = excluded.fetched_at`,
  )
    .bind(cacheKey, status, now)
    .run();
}
