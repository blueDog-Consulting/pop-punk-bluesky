import { AtpAgent, RichText } from "@atproto/api";
import type { Env } from "./env";
import { isDryRun } from "./env";
import { loadSession, saveSession, clearSession, type StoredSession } from "./state";

const SERVICE = "https://bsky.social";

/**
 * Build an authenticated AtpAgent, reusing a cached session from KV when possible
 * and transparently refreshing / re-logging in when tokens are stale.
 */
export async function getAgent(env: Env): Promise<AtpAgent> {
  const agent = new AtpAgent({
    service: SERVICE,
    // Persist any token rotation the agent performs during use.
    persistSession: (_evt, sess) => {
      if (sess) {
        void saveSession(env, {
          accessJwt: sess.accessJwt,
          refreshJwt: sess.refreshJwt,
          did: sess.did,
          handle: sess.handle,
        });
      }
    },
  });

  const cached = await loadSession(env);
  if (cached) {
    try {
      await agent.resumeSession({
        accessJwt: cached.accessJwt,
        refreshJwt: cached.refreshJwt,
        did: cached.did,
        handle: cached.handle,
        active: true,
      });
      return agent;
    } catch {
      // Cached tokens no longer valid — drop and log in fresh below.
      await clearSession(env);
    }
  }

  await agent.login({
    identifier: env.BLUESKY_HANDLE,
    password: env.BLUESKY_APP_PASSWORD,
  });
  const s = agent.session;
  if (s) {
    const stored: StoredSession = {
      accessJwt: s.accessJwt,
      refreshJwt: s.refreshJwt,
      did: s.did,
      handle: s.handle,
    };
    await saveSession(env, stored);
  }
  return agent;
}

export interface StrongRef {
  uri: string;
  cid: string;
  // AT Protocol's com.atproto.repo.strongRef carries an open index signature.
  [k: string]: unknown;
}

export interface ReplyRef {
  root: StrongRef;
  parent: StrongRef;
  [k: string]: unknown;
}

/** Build the post record with detected richtext facets (links, mentions, tags). */
async function buildPostRecord(agent: AtpAgent, text: string, reply?: ReplyRef) {
  const rt = new RichText({ text });
  await rt.detectFacets(agent);
  return {
    $type: "app.bsky.feed.post",
    text: rt.text,
    facets: rt.facets,
    createdAt: new Date().toISOString(),
    ...(reply ? { reply } : {}),
  };
}

/** Create a top-level post. In DRY_RUN, logs and returns null. */
export async function post(env: Env, text: string): Promise<StrongRef | null> {
  const agent = await getAgent(env);
  const record = await buildPostRecord(agent, text);
  if (isDryRun(env)) {
    console.log("[DRY_RUN] would post:", JSON.stringify({ text }));
    return null;
  }
  const res = await agent.post(record);
  return { uri: res.uri, cid: res.cid };
}

/** Reply to a post. In DRY_RUN, logs and returns null. */
export async function reply(env: Env, text: string, replyRef: ReplyRef): Promise<StrongRef | null> {
  const agent = await getAgent(env);
  const record = await buildPostRecord(agent, text, replyRef);
  if (isDryRun(env)) {
    console.log("[DRY_RUN] would reply:", JSON.stringify({ text, parent: replyRef.parent.uri }));
    return null;
  }
  const res = await agent.post(record);
  return { uri: res.uri, cid: res.cid };
}

export interface MentionNotification {
  uri: string;
  cid: string;
  reason: string; // 'mention' | 'reply' | ...
  authorHandle: string;
  authorDid: string;
  text: string;
  // The thread root; for a reply-notification we thread under the mentioning post.
  root: StrongRef;
  parent: StrongRef;
}

/**
 * List notifications since the given cursor and return only actionable
 * mention/reply items (with their text and reply refs resolved).
 */
export async function listMentions(
  env: Env,
  cursor?: string,
): Promise<{ mentions: MentionNotification[]; cursor?: string }> {
  const agent = await getAgent(env);
  const res = await agent.listNotifications({ limit: 50, cursor });
  const mentions: MentionNotification[] = [];

  for (const n of res.data.notifications) {
    if (n.reason !== "mention" && n.reason !== "reply") continue;
    const record = n.record as {
      text?: string;
      reply?: { root?: StrongRef; parent?: StrongRef };
    };
    const self: StrongRef = { uri: n.uri, cid: n.cid };
    const root = record.reply?.root ?? self;
    mentions.push({
      uri: n.uri,
      cid: n.cid,
      reason: n.reason,
      authorHandle: n.author.handle,
      authorDid: n.author.did,
      text: record.text ?? "",
      root,
      parent: self,
    });
  }

  return { mentions, cursor: res.data.cursor };
}
