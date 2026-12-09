import type { ToolDef } from "@flue/runtime";
import { Type } from "@flue/runtime";
import { deleteNote, listNotes, notebookContext, readNote, writeNote } from "../lib/notebook.js";

const PATH_HELP =
  "Folder plus a short slug: preferences/voice, needs/cut, memory/family. preferences = how they want things done, needs = an ongoing goal or constraint, memory = a fact to keep. Same path updates that note.";

export function createNotebookCapability(tenantId: string) {
  const saveNote: ToolDef = {
    name: "save_note",
    description:
      "Save a durable note that must outlast the chat: a preference (how they want you to behave, a lasting taste), a need (an ongoing goal or constraint), or a memory (a fact they want kept). Use it when they state one, or correct one. Not for meals, not for structured profile fields (allergies, age, kcal target — update_profile), and not for an inference (note_assumption). One note per call. The same path overwrites.",
    parameters: Type.Object({
      path: Type.String({ description: PATH_HELP }),
      title: Type.String({ description: "A few words, shown in the list. e.g. 'Reply in Turkish'." }),
      body: Type.String({ description: "The full note, in plain sentences. This is what you will follow later." }),
    }),
    execute: async (args) => {
      const result = await writeNote(tenantId, {
        path: String(args.path ?? ""),
        title: String(args.title ?? ""),
        body: String(args.body ?? ""),
      });
      if ("error" in result) return result.error;
      return `${result.created ? "Saved" : "Updated"} ${result.note.path} — ${result.note.title}.`;
    },
  };

  const readNoteTool: ToolDef = {
    name: "read_note",
    description: "Read one saved note in full. Use when the context only lists a memory's title, or before you rewrite a note.",
    parameters: Type.Object({
      path: Type.String({ description: "The note path from the context or from list_notes." }),
    }),
    execute: async (args) => {
      const note = await readNote(tenantId, args.path);
      if (!note) return `No note at that path.`;
      return `${note.path} — ${note.title}\n${note.body}`;
    },
  };

  const listNotesTool: ToolDef = {
    name: "list_notes",
    description: "List every saved note (path, title, and the body). Use when they ask what you remember, or the context says older memories were left out.",
    parameters: Type.Object({}),
    execute: async () => {
      const notes = await listNotes(tenantId);
      if (notes.length === 0) return "No saved notes.";
      return notes.map((n) => `- ${n.path} — ${n.title}: ${n.body.replace(/\s+/g, " ").trim()}`).join("\n");
    },
  };

  const forgetNote: ToolDef = {
    name: "forget_note",
    description: "Delete one saved note. Only when they ask you to forget that specific thing.",
    parameters: Type.Object({
      path: Type.String({ description: "The note path to delete." }),
    }),
    execute: async (args) => {
      const note = await deleteNote(tenantId, args.path);
      if (!note) return "No note at that path.";
      return `Forgot ${note.path} — ${note.title}.`;
    },
  };

  return {
    tools: [saveNote, readNoteTool, listNotesTool, forgetNote],
    contextLine: () => notebookContext(tenantId),
  };
}
