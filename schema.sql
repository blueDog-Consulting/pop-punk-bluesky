-- D1 schema for the pop-punk lyrics Bluesky bot.
-- Stores band/song metadata, short candidate lyric lines (for internal matching only),
-- and a fetch cache so we don't re-hit lyrics APIs. Only short snippets are ever posted.

CREATE TABLE IF NOT EXISTS bands (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  mbid          TEXT,                         -- optional MusicBrainz artist id
  active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS songs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  band_id       INTEGER NOT NULL REFERENCES bands(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  source        TEXT,                         -- 'lrclib' | 'lyrics.ovh' | ...
  fetched_at    INTEGER,                      -- unix seconds
  UNIQUE (band_id, title)
);

-- One short candidate line per row. Kept internal; used to build the Vectorize index.
CREATE TABLE IF NOT EXISTS lyric_lines (
  id            TEXT PRIMARY KEY,             -- stable hash id, also the Vectorize vector id
  song_id       INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  band_name     TEXT NOT NULL,
  song_title    TEXT NOT NULL,
  line          TEXT NOT NULL,                -- a single short line (<= SNIPPET_MAX_CHARS)
  char_len      INTEGER NOT NULL,
  embedded      INTEGER NOT NULL DEFAULT 0    -- 1 once upserted into Vectorize
);

CREATE INDEX IF NOT EXISTS idx_lyric_lines_song ON lyric_lines(song_id);
CREATE INDEX IF NOT EXISTS idx_lyric_lines_embedded ON lyric_lines(embedded);

-- Cache of raw API responses keyed by "source:artist:title" so refreshes are cheap
-- and rate-limit friendly. Cleared/expired by fetched_at.
CREATE TABLE IF NOT EXISTS fetch_cache (
  cache_key     TEXT PRIMARY KEY,
  status        TEXT NOT NULL,                -- 'hit' | 'miss'
  fetched_at    INTEGER NOT NULL
);
