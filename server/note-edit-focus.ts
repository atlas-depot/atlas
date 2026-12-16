import type { NoteEditFocus } from "./conversation-answer.ts";

/**
 * The note a turn may propose changes to: the one open when its newest input was sent, with
 * that input's selection. An input sent without an open note ends any earlier focus.
 */
export function noteEditFocus(
  inputs: readonly { focusNoteId: string | null; selectionBlockIds: string[] | null }[],
): NoteEditFocus | null {
  const newest = inputs.at(-1);
  return newest?.focusNoteId
    ? { noteId: newest.focusNoteId, blockIds: newest.selectionBlockIds }
    : null;
}
