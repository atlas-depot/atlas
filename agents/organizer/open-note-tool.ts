import { z } from "zod";
import { evidenceId, type NoteEditFocus } from "../../server/conversation-answer.ts";
import { projectNotePassages } from "../../server/passages.ts";
import type { NoteContent } from "../../shared/document.ts";

/** The model supplies nothing: which note is open is a fact of the turn, held by Atlas. */
export const openNoteInputSchema = z.strictObject({});

/** UTF-8 budget for the blocks of one read, half of a turn's retrieval budget. */
export const OPEN_NOTE_BYTES = 24_000;

type Dependencies = {
  /** Owner and focus note of the running attempt bound to this runtime session. */
  focusOfSession: (
    sessionId: string,
  ) => Promise<{ ownerId: string; focus: NoteEditFocus | null } | undefined>;
  /** The owner's current note with its ETag, or nothing when it is gone. */
  readNote: (
    ownerId: string,
    noteId: string,
  ) => Promise<{ noteId: string; version: string; content: NoteContent } | undefined>;
  /** Records the note as lineage of the attempt. False refuses the output. */
  record: (
    sessionId: string,
    sources: { noteId: string; version: string }[],
    output: unknown,
  ) => Promise<boolean>;
};

/**
 * Returns the blocks of the note open beside chat, with their IDs, at one saved version. The
 * note comes from the session Atlas bound before any model input was sent, so no prompt or note
 * text can point this read at another note or another account. Reading grants nothing: a
 * proposed edit is still checked against this read and needs the user's approval per block.
 */
export async function readOpenNote(
  sessionId: string,
  { focusOfSession, readNote, record }: Dependencies,
) {
  const session = await focusOfSession(sessionId);
  if (!session) throw new Error("The open note is not available for this session.");
  const note = session.focus ? await readNote(session.ownerId, session.focus.noteId) : undefined;
  if (!session.focus || !note) return { status: "unavailable" as const, reason: "no_open_note" };
  const projection = projectNotePassages(note);
  const selected = new Set(session.focus.blockIds ?? []);
  // Selected blocks lead, so a long note never crowds the user's selection out of the budget.
  const ordered = [...projection.passages].sort(
    (left, right) =>
      Number(right.source.kind === "block" && selected.has(right.source.blockId)) -
      Number(left.source.kind === "block" && selected.has(left.source.blockId)),
  );
  const passages: { id: string; text: string; source: (typeof ordered)[number]["source"] }[] = [];
  let bytes = 0;
  let truncated = projection.status === "partial";
  for (const { text, source } of ordered) {
    const passage = { id: evidenceId(source), text, source };
    bytes += Buffer.byteLength(JSON.stringify(passage));
    if (bytes > OPEN_NOTE_BYTES) {
      truncated = true;
      break;
    }
    passages.push(passage);
  }
  const output = {
    status: "read" as const,
    note: { noteId: note.noteId, version: note.version },
    passages,
    // Blocks that are missing here cannot be named by an edit.
    truncated,
  };
  // Lineage is saved before the model sees the note, edited later or not.
  if (!(await record(sessionId, [{ noteId: note.noteId, version: note.version }], output)))
    throw new Error("The open note is unavailable or exceeded the context budget.");
  return output;
}
