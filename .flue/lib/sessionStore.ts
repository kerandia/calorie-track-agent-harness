import { Redis } from "@upstash/redis";
import type { SessionData, SessionStore } from "@flue/runtime";

// Persistent Flue session store backed by Upstash Redis.
//
// Why this exists: Flue's default Node session store is IN-MEMORY, so all
// conversation history is lost whenever the process restarts — which on Cloud
// Run happens on every deploy and on any instance recycle. That made the agent
// "forget" mid-conversation (e.g. losing a kcal value it had just established).
// Persisting sessions in Redis makes conversation memory survive restarts.

let _redis: Redis | null = null;
const redis = (): Redis => {
  if (!_redis) _redis = Redis.fromEnv();
  return _redis;
};

const TTL_S = 60 * 60 * 24 * 90; // expire abandoned sessions after 90 days
const key = (id: string): string => `flue:sess:${id}`;

export const redisSessionStore: SessionStore = {
  async save(id, data) {
    await redis().set(key(id), data, { ex: TTL_S });
  },
  async load(id) {
    return (await redis().get<SessionData>(key(id))) ?? null;
  },
  async delete(id) {
    await redis().del(key(id));
  },
};

/**
 * After a post-draft revision, the user sees the corrected reply but the
 * session still holds the finish-tool draft. Rewrite that last finish payload
 * so the next turn does not plan from the uncorrected text.
 */
export function replaceFinishReply(data: SessionData, from: string, to: string): boolean {
  const entries = Array.isArray(data.entries) ? data.entries : [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: string; message?: { role?: string; content?: unknown } };
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const content = entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const call = block as { type?: string; name?: string; arguments?: Record<string, unknown> };
      if (call.type !== "toolCall" || call.name !== "finish" || !call.arguments) continue;
      if (call.arguments.reply === from || typeof call.arguments.reply === "string") {
        call.arguments.reply = to;
        return true;
      }
    }
  }
  return false;
}

export async function rewriteSessionFinishReply(
  tenantId: string,
  from: string,
  to: string,
  store: SessionStore = redisSessionStore,
): Promise<boolean> {
  if (!from || from === to) return false;
  const id = chatSessionKey(tenantId);
  const data = await store.load(id);
  if (!data) return false;
  if (!replaceFinishReply(data, from, to)) return false;
  await store.save(id, data);
  return true;
}

/**
 * Flue's storage key for a tenant's chat session: agent instance = tenant
 * (app.ts posts to /agents/chat/<tenant>), harness "default", session name =
 * tenant. Mirrors createSessionStorageKey in @flue/runtime.
 */
export const chatSessionKey = (tenantId: string): string =>
  `agent-session:${JSON.stringify([tenantId, "default", tenantId])}`;

const CONTEXT_BLOCK_RE = /\[context\][\s\S]*?\[\/context\]\s*/g;

/**
 * What was actually said in one message. User prompts start with a
 * per-turn [context] block (date, profile, meals); that is dropped so the
 * user's own words survive the length cap. Sezar's replies live in the
 * `finish` tool call, not in text blocks.
 */
const messageText = (role: string, content: unknown): string => {
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: string; text?: unknown; name?: string; arguments?: { reply?: unknown } };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else if (b.type === "toolCall" && b.name === "finish" && typeof b.arguments?.reply === "string") {
        parts.push(b.arguments.reply);
      }
    }
  }
  const text = parts.join("\n");
  return role === "user" ? text.replace(CONTEXT_BLOCK_RE, "") : text;
};

/**
 * Last few user/assistant messages, for grounding a post-draft check.
 * With `skipLatestTurn`, the newest user message and everything after it
 * (the turn being checked, which the verifier already gets on its own) is left out.
 */
export function conversationExcerpt(
  data: SessionData | null | undefined,
  maxChars = 3_000,
  skipLatestTurn = false,
): string {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const lines: { role: string; text: string }[] = [];
  for (const entry of entries) {
    const e = entry as { type?: string; message?: { role?: string; content?: unknown } };
    if (e.type !== "message") continue;
    const role = e.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = messageText(role, e.message?.content).trim();
    if (!text) continue;
    lines.push({ role, text });
  }
  if (skipLatestTurn) {
    let lastUser = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.role === "user") {
        lastUser = i;
        break;
      }
    }
    if (lastUser >= 0) lines.length = lastUser;
  }
  return lines
    .slice(-8)
    .map((l) => `${l.role}: ${l.text.slice(0, 800)}`)
    .join("\n")
    .slice(-maxChars);
}

/** Turns before the one just answered. Call after `session.prompt` has saved it. */
export async function recentConversation(
  tenantId: string,
  store: SessionStore = redisSessionStore,
): Promise<string> {
  try {
    return conversationExcerpt(await store.load(chatSessionKey(tenantId)), 3_000, true);
  } catch {
    return "";
  }
}

/**
 * Characters per token for the estimate below. On a real transcript DeepSeek
 * counted ~3.1 characters per token (chars/4 under-counted by a fifth);
 * estimating high only means compacting a little early.
 */
const CHARS_PER_TOKEN = 3;

type Entry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: { content?: unknown };
  summary?: string;
  firstKeptEntryId?: string;
};

/** Long base64 payloads (image blocks) are not what the model is billed for as text. */
const withoutBlobs = (k: string, v: unknown): unknown =>
  k === "data" && typeof v === "string" && v.length > 1_000 ? "" : v;

/**
 * Estimated tokens of the transcript the model is sent next turn: the latest
 * compaction's summary plus every message from the point it kept, on the
 * branch that ends at the session's leaf.
 */
export function activeContextTokens(data: SessionData | null | undefined): number {
  const d = data as unknown as { entries?: Entry[]; leafId?: string | null } | null | undefined;
  const entries = Array.isArray(d?.entries) ? d.entries : [];
  if (entries.length === 0) return 0;

  const byId = new Map(entries.map((e) => [e.id, e]));
  const branch: Entry[] = [];
  const seen = new Set<Entry>();
  for (let e = d?.leafId ? byId.get(d.leafId) : undefined; e && !seen.has(e); e = e.parentId ? byId.get(e.parentId) : undefined) {
    seen.add(e);
    branch.push(e);
  }
  const path = branch.length > 0 ? branch.reverse() : entries;

  let start = 0;
  let chars = 0;
  for (let i = path.length - 1; i >= 0; i--) {
    const e = path[i]!;
    if (e.type !== "compaction") continue;
    chars += e.summary?.length ?? 0;
    const kept = path.findIndex((x) => x.id === e.firstKeptEntryId);
    start = kept >= 0 ? kept : i + 1;
    break;
  }
  for (const e of path.slice(start)) {
    if (e.type === "message") chars += JSON.stringify(e.message?.content ?? "", withoutBlobs).length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * One turn's view of the session store. `peek` reads a transcript before the
 * harness exists (to pick a model that can hold it) and hands that same copy
 * to Flue's first load, so it costs no second read. Every load and save
 * records the transcript's estimated size.
 */
export function turnSessionStore(base: SessionStore = redisSessionStore) {
  const peeked = new Map<string, SessionData | null>();
  const sizes = new Map<string, number>();
  const store: SessionStore = {
    async load(id) {
      let data: SessionData | null;
      if (peeked.has(id)) {
        data = peeked.get(id) ?? null;
        peeked.delete(id);
      } else {
        data = await base.load(id);
      }
      sizes.set(id, activeContextTokens(data));
      return data;
    },
    async save(id, data) {
      sizes.set(id, activeContextTokens(data));
      await base.save(id, data);
    },
    async delete(id) {
      sizes.delete(id);
      await base.delete(id);
    },
  };
  return {
    store,
    /** Estimated tokens of a stored transcript, read now. */
    async peek(id: string): Promise<number> {
      const data = await base.load(id);
      peeked.set(id, data);
      const tokens = activeContextTokens(data);
      sizes.set(id, tokens);
      return tokens;
    },
    /** Largest transcript this turn has loaded or saved, in estimated tokens. */
    largest(): number {
      return Math.max(0, ...sizes.values());
    },
  };
}
