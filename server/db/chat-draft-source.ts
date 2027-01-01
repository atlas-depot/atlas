import { desc, eq } from "drizzle-orm";
import {
  conversationMessages,
  conversationTurnInputs,
  conversationTurns,
} from "./conversation-schema.ts";
import { noteTagRevision } from "./notes.ts";
import type { openDatabase } from "./connection.ts";

type Database = ReturnType<typeof openDatabase>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/**
 * The note a chat draft was written from: the one open when the turn's newest input was sent,
 * at the newest revision the turn read. A draft written without reading that note has no source.
 */
export async function draftSource(
  tx: Transaction,
  turnId: string | null,
  dependencies?: typeof conversationTurns.$inferSelect.sourceDependencies,
) {
  const none = { sourceNoteId: null, sourceRevision: null };
  if (!turnId) return none;
  const [newest] = await tx
    .select({ focusNoteId: conversationMessages.focusNoteId })
    .from(conversationTurnInputs)
    .innerJoin(conversationMessages, eq(conversationMessages.id, conversationTurnInputs.messageId))
    .where(eq(conversationTurnInputs.turnId, turnId))
    .orderBy(desc(conversationTurnInputs.ordinal))
    .limit(1);
  const [turn] = dependencies
    ? [{ read: dependencies }]
    : await tx
        .select({ read: conversationTurns.sourceDependencies })
        .from(conversationTurns)
        .where(eq(conversationTurns.id, turnId));
  const focus = newest?.focusNoteId;
  if (!focus || !turn) return none;
  const revisions = turn.read.flatMap((dependency) => {
    const revision = noteTagRevision(focus, dependency.version);
    return dependency.noteId === focus.toLowerCase() && revision !== null ? [revision] : [];
  });
  return revisions.length ? { sourceNoteId: focus, sourceRevision: Math.max(...revisions) } : none;
}
