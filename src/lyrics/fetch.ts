import type { Env } from "./../env";
import { isFetchCached, setFetchCached } from "./../state";

// Fetch lyrics for a known (artist, title) from ToS-permissible lyrics APIs and
// return only SHORT candidate lines. We never store or expose full lyrics — the
// corpus keeps single short lines purely to power contextual matching, and only
// short attributed snippets are ever posted.

const USER_AGENT =
  "pop-punk-bluesky/0.1 (+https://github.com/jerdog/pop-punk-bluesky)";

// Refetch a given (source, artist, title) at most this often.
const FETCH_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

export interface FetchResult {
  source: "lrclib" | "lyrics.ovh";
  lines: string[]; // short, de-duplicated candidate lines
}

const cacheKey = (source: string, artist: string, title: string) =>
  `${source}:${artist.toLowerCase()}:${title.toLowerCase()}`;

/**
 * Split a raw lyrics blob into short candidate lines suitable as standalone
 * quotes: trimmed, deduped, non-empty, within the length cap, and filtered of
 * obvious section markers like "[Chorus]".
 */
export function extractLines(raw: string, maxChars: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[\[(](chorus|verse|bridge|intro|outro|pre-chorus|hook|refrain)/i.test(line)) continue;
    if (line.length < 12 || line.length > maxChars) continue; // too short to be interesting / too long to quote
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

async function fetchFromLrclib(artist: string, title: string): Promise<string | null> {
  const url =
    "https://lrclib.net/api/get?" +
    new URLSearchParams({ artist_name: artist, track_name: title }).toString();
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) return null;
  const body = (await res.json()) as { plainLyrics?: string | null; syncedLyrics?: string | null };
  return body.plainLyrics ?? null;
}

async function fetchFromLyricsOvh(artist: string, title: string): Promise<string | null> {
  const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) return null;
  const body = (await res.json()) as { lyrics?: string };
  return body.lyrics ?? null;
}

/**
 * Fetch short candidate lines for one song. Tries LRCLIB first, then lyrics.ovh.
 * Uses a D1-backed cache to avoid re-hitting the APIs. `now` is unix seconds.
 *
 * `maxChars` is required so callers pass the resolved (dashboard-tunable) value —
 * defaulting to the raw env var here would silently bypass the KV override.
 */
export async function fetchLines(
  env: Env,
  artist: string,
  title: string,
  now: number,
  maxChars: number,
): Promise<FetchResult | null> {
  const sources: Array<{ name: FetchResult["source"]; fn: () => Promise<string | null> }> = [
    { name: "lrclib", fn: () => fetchFromLrclib(artist, title) },
    { name: "lyrics.ovh", fn: () => fetchFromLyricsOvh(artist, title) },
  ];

  for (const src of sources) {
    const key = cacheKey(src.name, artist, title);
    if (await isFetchCached(env, key, FETCH_TTL_SECONDS, now)) continue; // recently attempted
    try {
      const raw = await src.fn();
      await setFetchCached(env, key, raw ? "hit" : "miss", now);
      if (raw) {
        const lines = extractLines(raw, maxChars);
        if (lines.length > 0) return { source: src.name, lines };
      }
    } catch {
      await setFetchCached(env, key, "miss", now);
    }
  }
  return null;
}
