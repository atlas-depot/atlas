/** Test-only stand-in for the model's edit proposals. Never imported by production code. */
import type { NotePassage } from "../shared/passages.ts";

type Operation =
  | { op: "replace" | "insertAfter"; blockId: string; markdown: string }
  | { op: "append"; markdown: string }
  | { op: "delete"; blockId: string };

export const syntheticTable =
  "| Task | Owner |\n| --- | --- |\n| Venue | Deniz |\n| Slides | Mira |";

/**
 * A deterministic proposal for a request to change the open note, or nothing for a question.
 * The wording that triggers each branch is what a user would type, so browser tests read as
 * the real flow:
 * - "add a table": one table at the end of the note.
 * - "tidy this note": rewrite the first block, add a line after it and remove the last block.
 * - a message with selected blocks: rewrite exactly those blocks.
 */
export function syntheticNoteEdit(
  message: string,
  passages: readonly NotePassage[],
): { summary: string; operations: Operation[] } | undefined {
  const blocks = passages.flatMap(({ text, source }) =>
    source.kind === "block" && (source.part ?? 0) === 0 ? [{ id: source.blockId, text }] : [],
  );
  const selection = /Selected blocks: the user selected blocks (\[[^\]]*\])/.exec(message);
  if (selection) {
    const selected = new Set(JSON.parse(selection[1]!) as string[]);
    const operations = blocks
      .filter((block) => selected.has(block.id))
      .map((block) => ({
        op: "replace" as const,
        blockId: block.id,
        markdown: `Rewritten: ${block.text.replace(/\s+/g, " ").trim()}`,
      }));
    return operations.length
      ? { summary: "I suggest a rewrite of the selected text.", operations }
      : undefined;
  }
  if (/\badd a table\b/i.test(message))
    return {
      summary: "I suggest a table of tasks and owners at the end of the note.",
      operations: [{ op: "append", markdown: syntheticTable }],
    };
  const first = blocks[0];
  const last = blocks.at(-1);
  if (/\btidy this note\b/i.test(message) && first && last && first !== last)
    return {
      summary: "I suggest a shorter opening, an owner line and removing the last line.",
      operations: [
        { op: "replace", blockId: first.id, markdown: "Launch plan, tightened." },
        { op: "insertAfter", blockId: first.id, markdown: "- Owner: to confirm" },
        { op: "delete", blockId: last.id },
      ],
    };
  return undefined;
}
