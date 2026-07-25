import type { Env } from "./env";
import { matchTopK, rerankTopN, snippetMaxChars } from "./env";

// Runtime-tunable settings.
//
// `wrangler.jsonc` vars are baked in at deploy time, so they can't be changed from
// the dashboard. These helpers resolve KV overrides on top of those vars: the env
// var is the default, and anything saved via the dashboard wins until it's cleared.

const K_SETTINGS = "settings:overrides";

export interface Settings {
  matchTopK: number;
  rerankTopN: number;
  snippetMaxChars: number;
}

/** Which keys the dashboard is allowed to override, with sane guard rails. */
const BOUNDS: Record<keyof Settings, { min: number; max: number }> = {
  matchTopK: { min: 1, max: 100 },
  rerankTopN: { min: 1, max: 20 },
  snippetMaxChars: { min: 40, max: 280 },
};

export function defaults(env: Env): Settings {
  return {
    matchTopK: matchTopK(env),
    rerankTopN: rerankTopN(env),
    snippetMaxChars: snippetMaxChars(env),
  };
}

/** Clamp a value into its allowed range; returns null if not a usable number. */
export function clamp(key: keyof Settings, value: unknown): number | null {
  const n = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return null;
  const { min, max } = BOUNDS[key];
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Effective settings: env defaults with any stored overrides applied. */
export async function loadSettings(env: Env): Promise<Settings> {
  const base = defaults(env);
  let stored: Partial<Record<keyof Settings, unknown>> | null = null;
  try {
    stored = await env.STATE.get(K_SETTINGS, "json");
  } catch {
    stored = null; // never let a settings read break a run
  }
  if (!stored) return base;

  const out = { ...base };
  for (const key of Object.keys(BOUNDS) as Array<keyof Settings>) {
    if (stored[key] === undefined || stored[key] === null) continue;
    const v = clamp(key, stored[key]);
    if (v !== null) out[key] = v;
  }
  return out;
}

/** Merge and persist overrides. Only known, in-range keys are stored. */
export async function saveSettings(
  env: Env,
  patch: Partial<Record<keyof Settings, unknown>>,
): Promise<Settings> {
  const current = (await env.STATE.get<Record<string, number>>(K_SETTINGS, "json")) ?? {};
  const next: Record<string, number> = { ...current };

  for (const key of Object.keys(BOUNDS) as Array<keyof Settings>) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    // An empty value clears the override, falling back to the env default.
    if (raw === "" || raw === null) {
      delete next[key];
      continue;
    }
    const v = clamp(key, raw);
    if (v !== null) next[key] = v;
  }

  await env.STATE.put(K_SETTINGS, JSON.stringify(next));
  return loadSettings(env);
}

/** Which settings are currently overridden (for showing "modified" in the UI). */
export async function overriddenKeys(env: Env): Promise<Array<keyof Settings>> {
  const stored = (await env.STATE.get<Record<string, number>>(K_SETTINGS, "json")) ?? {};
  return (Object.keys(BOUNDS) as Array<keyof Settings>).filter((k) => stored[k] !== undefined);
}
