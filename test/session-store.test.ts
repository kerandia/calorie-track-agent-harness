import assert from "node:assert/strict";
import test from "node:test";
import type { SessionData, SessionStore } from "@flue/runtime";
import { activeContextTokens, chatSessionKey, turnSessionStore } from "../.flue/lib/sessionStore.js";

// Shapes as Flue persists them (field names copied from a stored session).
const msg = (id: string, parentId: string | null, role: string, text: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: "2026-12-15T00:00:00.000Z",
  source: "prompt",
  message: { role, content: [{ type: "text", text }], timestamp: 0 },
});
const session = (entries: unknown[], leafId: string | null): SessionData =>
  ({ version: 3, entries, leafId, metadata: {}, createdAt: "", updatedAt: "" }) as unknown as SessionData;
const chars = (text: string) => JSON.stringify([{ type: "text", text }]).length;
const tokens = (n: number) => Math.ceil(n / 3);

test("the chat session key matches Flue's createSessionStorageKey(instance, harness, session)", () => {
  // app.ts posts to /agents/chat/<tenant>; chat.ts uses the default harness
  // and harness.session(<tenant>). If Flue changes this format, peeks miss
  // (they read nothing) and compaction falls back to Flue's own trigger.
  assert.equal(chatSessionKey("tg:42"), 'agent-session:["tg:42","default","tg:42"]');
});

test("a transcript is measured from the latest compaction's kept point, on the live branch", () => {
  const big = "x".repeat(9_000);
  const small = "y".repeat(300);
  const entries = [
    msg("a", null, "user", big),
    msg("b", "a", "assistant", big),
    msg("c", "b", "user", small),
    { type: "compaction", id: "k", parentId: "c", timestamp: "", summary: "s".repeat(600), firstKeptEntryId: "c", tokensBefore: 0 },
    msg("d", "k", "assistant", small),
    msg("e", "d", "user", small),
    // An abandoned branch off "d" (Flue drops a failed leaf this way).
    msg("z", "d", "assistant", big),
  ];
  assert.equal(activeContextTokens(session(entries, "e")), tokens(600 + chars(small) * 3));

  // No compaction yet: everything on the branch counts.
  assert.equal(
    activeContextTokens(session(entries.slice(0, 3), "c")),
    tokens(chars(big) * 2 + chars(small)),
  );
  assert.equal(activeContextTokens(null), 0);
  assert.equal(activeContextTokens(session([], null)), 0);
});

test("image bytes in a message aren't counted as transcript text", () => {
  const withImage = {
    ...msg("a", null, "user", "what is this?"),
    message: {
      role: "user",
      content: [{ type: "text", text: "what is this?" }, { type: "image", mimeType: "image/jpeg", data: "A".repeat(500_000) }],
    },
  };
  assert.ok(activeContextTokens(session([withImage], "a")) < 100);
});

test("a peeked transcript is handed to Flue's first load without a second read, and saves update the size", async () => {
  const stored = new Map<string, SessionData>();
  let reads = 0;
  const base: SessionStore = {
    async load(id) {
      reads++;
      return stored.get(id) ?? null;
    },
    async save(id, data) {
      stored.set(id, data);
    },
    async delete(id) {
      stored.delete(id);
    },
  };
  const key = chatSessionKey("tg:7");
  const long = session([msg("a", null, "user", "w".repeat(30_000))], "a");
  stored.set(key, long);

  const turn = turnSessionStore(base);
  assert.equal(await turn.peek(key), tokens(chars("w".repeat(30_000))));
  assert.equal(reads, 1);
  assert.equal(await turn.store.load(key), long, "first load is the peeked copy");
  assert.equal(reads, 1);
  await turn.store.load(key);
  assert.equal(reads, 2, "later loads read the store again");

  assert.equal(turn.largest(), tokens(chars("w".repeat(30_000))));
  await turn.store.save(key, session([msg("s", null, "user", "short")], "s"));
  assert.equal(turn.largest(), tokens(chars("short")), "a compaction's save shrinks the measured size");
});
