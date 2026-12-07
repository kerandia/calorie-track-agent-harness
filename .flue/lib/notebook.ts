import { Redis } from "@upstash/redis";

// The user's notebook: durable files for memories, preferences and needs.
//
// Profile is the structured health card. Assumptions are inferences. The
// transcript is compacted. None of those keep "reply in Turkish", "cutting
// to 75kg, no office kitchen" or "mom's birthday is 3 June" once the chat
// scrolls past. These files do. They live in Redis under the tenant prefix,
// so export and account deletion already sweep them. The Box filesystem does
// not — it is deleted at the end of the turn.

let _redis: Redis | null = null;
const redis = (): Redis => {
  if (!_redis) _redis = Redis.fromEnv();
  return _redis;
};

export const NOTE_KINDS = ["memory", "preferences", "needs"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export type NoteFile = {
  path: string;
  kind: NoteKind;
  title: string;
  body: string;
  created_at: string;
  updated_at: string;
};

export const MAX_NOTES = 40;
export const MAX_NOTE_BODY = 4_000;
export const MAX_NOTE_TITLE = 80;

const noteKey = (tenantId: string, path: string): string =>
  `t:${tenantId}:note:${path.replace("/", ":")}`;
const notesIndex = (tenantId: string): string => `t:${tenantId}:notes`;

/** `preferences/voice`, `needs/cut`, `memory/family`. No extensions, no `..`. */
export function normalizeNotePath(raw: string): string | null {
  const path = raw
    .trim()
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/\.md$/i, "")
    .replace(/^\/+/, "");
  if (!/^(memory|preferences|needs)\/[a-z0-9][a-z0-9-]{0,40}$/.test(path)) return null;
  return path;
}

export function noteKind(path: string): NoteKind {
  return path.slice(0, path.indexOf("/")) as NoteKind;
}

export type NoteDraft = { path: string; title: string; body: string };

/** What save_note is allowed to write. Errors are sentences the model can relay. */
export function validateNoteDraft(raw: { path: string; title: string; body: string }): NoteDraft | { error: string } {
  const path = normalizeNotePath(raw.path);
  if (!path) {
    return {
      error:
        "Path must look like preferences/voice, needs/cut or memory/family — lowercase, one folder, no spaces.",
    };
  }
  const title = raw.title.replace(/\s+/g, " ").trim();
  const body = raw.body.trim();
  if (!title) return { error: "A note needs a short title." };
  if (title.length > MAX_NOTE_TITLE) return { error: `Title is too long (max ${MAX_NOTE_TITLE} characters).` };
  if (!body) return { error: "A note needs a body." };
  if (body.length > MAX_NOTE_BODY) return { error: `Note is too long (max ${MAX_NOTE_BODY} characters).` };
  return { path, title, body };
}

const toNote = (path: string, row: Record<string, string> | null): NoteFile | null => {
  if (!row || !row.body) return null;
  const kind = noteKind(path);
  return {
    path,
    kind,
    title: row.title || path,
    body: row.body,
    created_at: row.created_at || row.updated_at || "",
    updated_at: row.updated_at || row.created_at || "",
  };
};

export async function listNotes(tenantId: string, db: Redis = redis()): Promise<NoteFile[]> {
  const paths = (await db.zrange(notesIndex(tenantId), 0, -1, { rev: true })) as string[];
  if (paths.length === 0) return [];
  const pipe = db.pipeline();
  for (const path of paths) pipe.hgetall(noteKey(tenantId, path));
  const rows = await pipe.exec();
  return paths
    .map((path, i) => toNote(String(path), rows[i] as Record<string, string> | null))
    .filter((n): n is NoteFile => n !== null);
}

export async function readNote(tenantId: string, rawPath: string, db: Redis = redis()): Promise<NoteFile | null> {
  const path = normalizeNotePath(rawPath);
  if (!path) return null;
  const row = await db.hgetall<Record<string, string>>(noteKey(tenantId, path));
  return toNote(path, row);
}

export async function writeNote(
  tenantId: string,
  raw: { path: string; title: string; body: string },
  db: Redis = redis(),
): Promise<{ note: NoteFile; created: boolean } | { error: string }> {
  const draft = validateNoteDraft(raw);
  if ("error" in draft) return draft;
  const key = noteKey(tenantId, draft.path);
  const index = notesIndex(tenantId);
  const existing = await db.hgetall<Record<string, string>>(key);
  const created = !existing || Object.keys(existing).length === 0;
  if (created && (await db.zcard(index)) >= MAX_NOTES) {
    return { error: `The notebook is full (${MAX_NOTES} notes). Forget one before adding another.` };
  }
  const now = new Date().toISOString();
  const pipe = db.pipeline();
  pipe.hset(key, {
    title: draft.title,
    body: draft.body,
    kind: noteKind(draft.path),
    created_at: existing?.created_at || now,
    updated_at: now,
  });
  pipe.zadd(index, { score: Date.parse(now), member: draft.path });
  await pipe.exec();
  return {
    created,
    note: {
      path: draft.path,
      kind: noteKind(draft.path),
      title: draft.title,
      body: draft.body,
      created_at: existing?.created_at || now,
      updated_at: now,
    },
  };
}

export async function deleteNote(tenantId: string, rawPath: string, db: Redis = redis()): Promise<NoteFile | null> {
  const note = await readNote(tenantId, rawPath, db);
  if (!note) return null;
  const pipe = db.pipeline();
  pipe.del(noteKey(tenantId, note.path));
  pipe.zrem(notesIndex(tenantId), note.path);
  await pipe.exec();
  return note;
}

const PREVIEW = 240;
const MEMORY_INDEX = 8;

/**
 * Standing orders (preferences, needs) ride in every turn in short form.
 * Memories are an index — the model calls read_note for the body — so a
 * long notebook does not bloat the transcript that gets re-sent every turn.
 */
export function formatNotebookContext(notes: NoteFile[]): string | undefined {
  if (notes.length === 0) return undefined;
  const standing = notes
    .filter((n) => n.kind !== "memory")
    .sort((a, b) => a.path.localeCompare(b.path));
  const memories = notes
    .filter((n) => n.kind === "memory")
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  const lines = [
    "Saved notes (they outlast this chat — follow preferences and needs; don't announce that you read them):",
  ];
  for (const n of standing) {
    const preview = n.body.replace(/\s+/g, " ").trim().slice(0, PREVIEW);
    lines.push(`- ${n.path} — ${n.title}: ${preview}`);
  }
  const shown = memories.slice(0, MEMORY_INDEX);
  if (shown.length > 0) {
    lines.push("Memories (call read_note for the full text):");
    for (const n of shown) lines.push(`- ${n.path} — ${n.title}`);
  }
  const extra = memories.length - shown.length;
  if (extra > 0) lines.push(`${extra} older memories are not listed — call list_notes.`);
  return lines.join("\n");
}

export async function notebookContext(tenantId: string): Promise<string | undefined> {
  return formatNotebookContext(await listNotes(tenantId));
}
