import { z } from "zod";
import { evidenceId, type NoteEditFocus } from "../../server/conversation-answer.ts";
import { projectNotePassages } from "../../server/passages.ts";
import type { NoteContent } from "../../shared/document.ts";
import type { NotePassage, NotePassageProjection } from "../../shared/passages.ts";

/** The model supplies nothing: which note is open is a fact of the turn, held by Atlas. */
export const openNoteInputSchema = z.strictObject({});

/** UTF-8 budget for the blocks of one read, half of a turn's retrieval budget. */
export const OPEN_NOTE_BYTES = 24_000;

/** Said to the model in place of block IDs, so it does not pass a passage id off as one. */
export const UNANCHORED_EDITING =
  "This note has no block IDs, so replace, delete and insertAfter cannot be used on it. " +
  "A passage id is a citation id, never a blockId. To change this note, propose the whole " +
  "addition as one append (end of the note) or one insertAtStart, each at most once.";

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

const stoppedAtLimit = (projection: NotePassageProjection) =>
  projection.status === "partial" && projection.issues.some(({ code }) => code === "passage_limit");

const sameBlock = (left: NotePassage["source"], right: NotePassage["source"]) =>
  left.kind === "block" && right.kind === "block" && left.blockId === right.blockId;

/**
 * The passages of blocks that were projected whole. A projection stopped by its passage limit
 * can end inside a block, and an edit must never name a block that was read only in part.
 */
function wholeBlocks(projection: NotePassageProjection): NotePassage[] {
  const last = projection.passages.at(-1);
  if (!last || !stoppedAtLimit(projection)) return projection.passages;
  return projection.passages.filter(({ source }) => !sameBlock(source, last.source));
}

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
  let projected = wholeBlocks(projection);
  // The projector stops at its passage limit in document order. Selected blocks past that point
  // are projected on their own, so a long note never hides the user's selection.
  const unread = [...selected].filter(
    (blockId) =>
      !projected.some(({ source }) => source.kind === "block" && source.blockId === blockId),
  );
  if (unread.length > 0 && stoppedAtLimit(projection) && typeof note.content !== "string") {
    const wanted = new Set(unread);
    const blocks = note.content.blocks.filter((block) => wanted.has(block.id));
    projected = [
      ...wholeBlocks(projectNotePassages({ ...note, content: { ...note.content, blocks } })),
      ...projected,
    ];
  }
  // Selected blocks lead, so a long note never crowds the user's selection out of the budget.
  // The sort is stable, so the parts of one block stay together and in order.
  const ordered = [...projected].sort(
    (left, right) =>
      Number(right.source.kind === "block" && selected.has(right.source.blockId)) -
      Number(left.source.kind === "block" && selected.has(left.source.blockId)),
  );
  // Search and citations need the original plain text. Tell the editor model
  // separately when those pipe-separated lines actually represent a table.
  const tables = new Set(
    typeof note.content === "string"
      ? []
      : note.content.blocks.filter((block) => block.type === "table").map((block) => block.id),
  );
  const passages: {
    id: string;
    text: string;
    editing?: string;
    source: NotePassage["source"];
  }[] = [];

  let bytes = 0;
  let truncated = projection.status === "partial";
  // Whole blocks only: a block is cut at the budget with all of its parts or not at all.
  for (let start = 0; start < ordered.length;) {
    let end = start + 1;
    while (end < ordered.length && sameBlock(ordered[end]!.source, ordered[start]!.source)) end++;
    const group = ordered.slice(start, end).map(({ text, source }) => ({
      id: evidenceId(source),
      text,
      source,
      ...(source.kind === "block" && tables.has(source.blockId)
        ? {
            editing:
              "Table block. For cell edits return the entire GFM table, including the separator row under the header. Preserve row order and all other cells.",
          }
        : {}),
    }));
    const size = group.reduce(
      (total, passage) => total + Buffer.byteLength(JSON.stringify(passage)),
      0,
    );
    if (bytes + size > OPEN_NOTE_BYTES) {
      truncated = true;
      break;
    }
    bytes += size;
    passages.push(...group);
    start = end;
  }
  const output = {
    status: "read" as const,
    note: { noteId: note.noteId, version: note.version },
    passages,
    // Blocks that are missing here cannot be named by an edit.
    truncated,
    ...(typeof note.content === "string" ? { editing: UNANCHORED_EDITING } : {}),
  };
  // Lineage is saved before the model sees the note, edited later or not.
  if (!(await record(sessionId, [{ noteId: note.noteId, version: note.version }], output)))
    throw new Error("The open note is unavailable or exceeded the context budget.");
  return output;
}
