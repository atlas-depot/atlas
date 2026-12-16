import { Button } from "@/components/ui/button";
import type { NoteEditProposal } from "../../shared/note-edits";

const count = (value: number) => (value === 1 ? "1 change" : `${value} changes`);

/**
 * What became of the changes an answer proposed for a note. Atlas only proposes: nothing here
 * says the note was written, only what the user did with the suggestion in the note.
 */
export function NoteEditStatus({
  proposal,
  noteTitle,
  disabled,
  onReview,
}: {
  proposal: NoteEditProposal;
  noteTitle: string | null;
  disabled: boolean;
  onReview: () => void;
}) {
  const total = proposal.operations.length;
  const note = noteTitle === null ? "the note" : `"${noteTitle || "Untitled note"}"`;
  return (
    <div className="chat-note-edit" role="note" data-note-edit-state={proposal.state}>
      {proposal.state === "pending" ? (
        <>
          <p>
            {count(total)} suggested for {note}. Nothing is saved until you accept it there.
          </p>
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onReview}>
            Review in note
          </Button>
        </>
      ) : proposal.state === "applied" ? (
        <p>
          You accepted {proposal.accepted} of {count(total)} suggested for {note}.
        </p>
      ) : proposal.state === "dismissed" ? (
        <p>
          You rejected the {total === 1 ? "change" : "changes"} suggested for {note}.
        </p>
      ) : (
        <p>
          Out of date: {note} changed after Atlas read it, so{" "}
          {total === 1 ? "this change" : "these changes"} can no longer be applied. Ask again for a
          new suggestion.
        </p>
      )}
    </div>
  );
}
