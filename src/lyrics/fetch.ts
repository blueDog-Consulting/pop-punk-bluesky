import type { Env } from "./../env";
import { isFetchCached, setFetchCached } from "./../state";

// Fetch lyrics for a known (artist, title) from ToS-permissible lyrics APIs and
// return only SHORT candidate lines. We never store or expose full lyrics — the
// corpus keeps single short lines purely to power contextual matching, and only
// short attributed snippets are ever posted.

/**
 * Shared User-Agent for every upstream call. MusicBrainz enforces a UA policy and
 * will throttle a generic agent; keeping this private forces all callers through
 * `getJson`, so it can only ever be defined once.
 */
const USER_AGENT = "pop-punk-bluesky/0.1 (+https://github.com/jerdog/pop-punk-bluesky)";

// Refetch a given (source, artist, title) at most this often.
const FETCH_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

/** GET a JSON document, returning null for any non-OK or unparseable response. */
export async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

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
  const body = await getJson<{ plainLyrics?: string | null }>(url);
  return body?.plainLyrics ?? null;
}

async function fetchFromLyricsOvh(artist: string, title: string): Promise<string | null> {
  const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`;
  const body = await getJson<{ lyrics?: string }>(url);
  return body?.lyrics ?? null;
}

const SOURCES: Record<FetchResult["source"], (a: string, t: string) => Promise<string | null>> = {
  lrclib: fetchFromLrclib,
  "lyrics.ovh": fetchFromLyricsOvh,
};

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
  for (const [name, fn] of Object.entries(SOURCES) as Array<
    [FetchResult["source"], (a: string, t: string) => Promise<string | null>]
  >) {
    const key = cacheKey(name, artist, title);
    if (await isFetchCached(env, key, FETCH_TTL_SECONDS, now)) continue; // recently attempted

    // getJson never throws, so the attempt and its cache stamp are a flat pair.
    const raw = await fn(artist, title);
    await setFetchCached(env, key, raw ? "hit" : "miss", now);

    if (raw) {
      const lines = extractLines(raw, maxChars);
      if (lines.length > 0) return { source: name, lines };
    }
  }
  return null;
}
