import assert from "node:assert/strict";
import test from "node:test";
import { formatNotebookContext, normalizeNotePath, validateNoteDraft, type NoteFile } from "../.flue/lib/notebook.js";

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
