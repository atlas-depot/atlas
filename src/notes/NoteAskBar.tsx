import { useId, type ReactNode, type Ref } from "react";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { Button } from "@/components/ui/button";

/**
 * The note's bottom bar. A question opens Atlas chat and is sent there; on touch layouts
 * the bar also carries the actions the drawer would otherwise hide. With a selection scope the
 * text is a change request for the selected blocks, sent the same way: Atlas answers with a
 * proposal the user reviews in the note.
 *
 * The host owns the text and clears it once the question is sent, so a question that could not
 * be sent stays here for a retry.
 */
export function NoteAskBar({
  text,
  onTextChange,
  waiting = false,
  disabled,
  onAsk,
  leading,
  trailing,
  actions,
  inputRef,
  selectionCount = 0,
  onClearSelection,
}: {
  text: string;
  onTextChange: (text: string) => void;
  /** A question was submitted and waits to be sent: it can be read but not changed. */
  waiting?: boolean;
  /** Selected blocks the next request is limited to; 0 asks about the whole note. */
  selectionCount?: number;
  onClearSelection?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  disabled: boolean;
  onAsk: (text: string) => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  /** Quick actions shown above the bar: one press, nothing to type. */
  actions?: ReactNode;
}) {
  const inputId = useId();
  const question = text.trim();
  const scoped = selectionCount > 0;
  return (
    <div className="note-ask">
      {!scoped && actions ? (
        <div className="note-ask-quick" role="group" aria-label="Quick actions">
          {actions}
        </div>
      ) : null}
      <div className="note-ask-row">
        {/* A scoped request needs the width: the side actions return once it is sent or cleared. */}
        {scoped ? null : leading}
        <form
          className="note-ask-bar"
          aria-label="Ask about your notes"
          onSubmit={(event) => {
            event.preventDefault();
            if (!question || disabled || waiting) return;
            onAsk(question);
          }}
        >
          <label htmlFor={inputId} className="sr-only">
            {scoped ? "Tell Atlas what to change in the selection" : "Ask anything"}
          </label>
          {scoped && (
            <span className="note-ask-scope">
              {selectionCount === 1 ? "1 block" : `${selectionCount} blocks`}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Ask about the whole note instead"
                disabled={waiting}
                onClick={onClearSelection}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </span>
          )}
          <input
            ref={inputRef}
            id={inputId}
            value={text}
            placeholder={scoped ? "Describe the change" : "Ask anything"}
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key === "Escape" && scoped && !text) onClearSelection?.();
            }}
            disabled={disabled}
            // Read-only rather than disabled, so focus stays here while the question waits.
            readOnly={waiting}
            aria-busy={waiting || undefined}
            onChange={(event) => onTextChange(event.target.value)}
          />
          <Button
            type="submit"
            size="icon-sm"
            aria-label="Ask"
            disabled={disabled || waiting || !question}
          >
            <ArrowUpIcon weight="bold" aria-hidden="true" />
          </Button>
        </form>
        {scoped ? null : trailing}
      </div>
    </div>
  );
}
