import assert from "node:assert/strict";
import test from "node:test";
import { MAX_NOTES, deleteNote, formatNotebookContext, normalizeNotePath, readNote, validateNoteDraft, writeNote, type NoteFile } from "../.flue/lib/notebook.js";
import { MemoryKv } from "./memory-kv.js";

const note = (over: Partial<NoteFile> & Pick<NoteFile, "path" | "kind">): NoteFile => ({
  title: over.path,
  body: "body",
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  ...over,
});

test("note paths stay inside the three folders", () => {
  assert.equal(normalizeNotePath("Preferences/Voice.MD"), "preferences/voice");
  assert.equal(normalizeNotePath("needs/office-kitchen"), "needs/office-kitchen");
  assert.equal(normalizeNotePath("/memory/family"), "memory/family");
  assert.equal(normalizeNotePath("memory/../secrets"), null);
  assert.equal(normalizeNotePath("memory/a b"), null);
  assert.equal(normalizeNotePath("profile/name"), null);
  assert.equal(normalizeNotePath("memory/"), null);
  assert.equal(normalizeNotePath("notes"), null);
});

test("a note draft is a title plus a body, within the caps", () => {
  const ok = validateNoteDraft({ path: "preferences/voice", title: "  Reply in Turkish ", body: "Always." });
  assert.deepEqual(ok, { path: "preferences/voice", title: "Reply in Turkish", body: "Always." });
  assert.ok("error" in validateNoteDraft({ path: "preferences/voice", title: "", body: "x" }));
  assert.ok("error" in validateNoteDraft({ path: "preferences/voice", title: "t", body: "   " }));
  assert.ok("error" in validateNoteDraft({ path: "nope", title: "t", body: "x" }));
  assert.ok("error" in validateNoteDraft({ path: "memory/x", title: "t".repeat(81), body: "x" }));
  assert.ok("error" in validateNoteDraft({ path: "memory/x", title: "t", body: "x".repeat(4001) }));
});

test("preferences and needs are in the turn; memories are titles only", () => {
  const text = formatNotebookContext([
    note({ path: "memory/family", kind: "memory", title: "Mom", body: "Birthday is 3 June.", updated_at: "2026-12-02T00:00:00.000Z" }),
    note({ path: "preferences/voice", kind: "preferences", title: "Language", body: "Reply in Turkish." }),
    note({ path: "needs/cut", kind: "needs", title: "Cut", body: "Down to 75kg. No office kitchen." }),
    note({ path: "memory/old", kind: "memory", title: "Older", body: "should not be inlined", updated_at: "2026-12-01T00:00:00.000Z" }),
  ]);
  assert.ok(text);
  assert.match(text!, /preferences\/voice — Language: Reply in Turkish\./);
  assert.match(text!, /needs\/cut — Cut: Down to 75kg/);
  assert.match(text!, /memory\/family — Mom/);
  assert.doesNotMatch(text!, /Birthday is 3 June/);
  assert.doesNotMatch(text!, /should not be inlined/);
  // Newest memory is listed first.
  assert.ok(text!.indexOf("memory/family") < text!.indexOf("memory/old"));
});

test("an empty notebook adds nothing to the turn", () => {
  assert.equal(formatNotebookContext([]), undefined);
});

test("a note survives a read, an update doesn't take a second slot, and deletion gives the slot back", async () => {
  const db = new MemoryKv();
  const saved = await writeNote("u", { path: "memory/family", title: "Mom", body: "Birthday is 3 June." }, db);
  assert.ok("note" in saved);
  if (!("note" in saved)) return;
  assert.equal(saved.created, true);
  assert.equal((await readNote("u", "memory/family", db))?.body, "Birthday is 3 June.");
  assert.equal(await db.get("t:u:notes:count"), "1");

  const updated = await writeNote("u", { path: "memory/family", title: "Mom", body: "Birthday is 3 June. Call her." }, db);
  assert.ok("note" in updated && updated.created === false);
  assert.equal(await db.get("t:u:notes:count"), "1");

  assert.ok(await deleteNote("u", "memory/family", db));
  assert.equal(await readNote("u", "memory/family", db), null);
  assert.equal(await db.get("t:u:notes:count"), "0");
  assert.equal(await deleteNote("u", "memory/family", db), null);
});

test("the last notebook slot is taken once, and a failed write rolls the slot and the lock back", async () => {
  const db = new MemoryKv();
  await db.set("t:u:notes:count", String(MAX_NOTES - 1));
  const [a, b] = await Promise.all([
    writeNote("u", { path: "memory/one", title: "One", body: "a" }, db),
    writeNote("u", { path: "memory/two", title: "Two", body: "b" }, db),
  ]);
  const notes = [a, b].filter((r) => "note" in r);
  const errors = [a, b].filter((r) => "error" in r);
  assert.equal(notes.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(await db.get("t:u:notes:count"), String(MAX_NOTES));

  const broken = new MemoryKv();
  broken.failHset = 1;
  const failed = await writeNote("u", { path: "preferences/voice", title: "Language", body: "Turkish" }, broken);
  assert.ok("error" in failed);
  assert.equal(await broken.get("t:u:notes:count"), "0");
  assert.equal(await broken.get("t:u:notelock:preferences:voice"), null);
  assert.equal(await broken.hgetall("t:u:note:preferences:voice"), null);

  const locked = new MemoryKv();
  await locked.set("t:u:notelock:needs:cut", "1", { ex: 30 });
  const waiting = await writeNote("u", { path: "needs/cut", title: "Cut", body: "75kg" }, locked);
  assert.ok("error" in waiting);
  if ("error" in waiting) assert.match(waiting.error, /Try again/);
  assert.equal(await locked.get("t:u:notes:count"), null);
});
