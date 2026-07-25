/// <reference types="@cloudflare/workers-types" />

// Bindings and vars available to the Worker. Mirrors wrangler.jsonc.
export interface Env {
  // Bindings
  AI: Ai;
  LYRICS_INDEX: VectorizeIndex;
  DB: D1Database;
  STATE: KVNamespace;

  // Vars
  DRY_RUN: string;
  AI_TEXT_MODEL: string;
  AI_EMBED_MODEL: string;
  AI_RERANK_MODEL: string;
  MATCH_TOP_K: string;
  RERANK_TOP_N: string;
  SNIPPET_MAX_CHARS: string;

  // Secrets
  BLUESKY_HANDLE: string;
  BLUESKY_APP_PASSWORD: string;
  MANUAL_TRIGGER_KEY: string;
}

export const isDryRun = (env: Env): boolean => env.DRY_RUN !== "false";
export const snippetMaxChars = (env: Env): number =>
  Number.parseInt(env.SNIPPET_MAX_CHARS || "150", 10);
export const matchTopK = (env: Env): number =>
  Number.parseInt(env.MATCH_TOP_K || "25", 10);
export const rerankTopN = (env: Env): number =>
  Number.parseInt(env.RERANK_TOP_N || "4", 10);
