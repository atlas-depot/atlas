import { useId, useState, type ReactNode, type Ref } from "react";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { Button } from "@/components/ui/button";

/**
 * The note's bottom bar. A question opens Atlas chat and is sent there; on touch layouts
 * the bar also carries the actions the drawer would otherwise hide. With a selection scope the
 * text is a change request for the selected blocks, sent the same way: Atlas answers with a
 * proposal the user reviews in the note.
 */
export function NoteAskBar({
  disabled,
  onAsk,
  leading,
  trailing,
  inputRef,
  selectionCount = 0,
  onClearSelection,
}: {
  /** Selected blocks the next request is limited to; 0 asks about the whole note. */
  selectionCount?: number;
  onClearSelection?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  disabled: boolean;
  onAsk: (text: string) => void;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const inputId = useId();
  const [text, setText] = useState("");
  const question = text.trim();
  const scoped = selectionCount > 0;
  return (
    <div className="note-ask">
      {/* A scoped request needs the width: the side actions return once it is sent or cleared. */}
      {scoped ? null : leading}
      <form
        className="note-ask-bar"
        aria-label="Ask about your notes"
        onSubmit={(event) => {
          event.preventDefault();
          if (!question || disabled) return;
          onAsk(question);
          setText("");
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
          // Note review shortcuts also work from here while a review is open.
          data-review-shortcuts=""
          onKeyDown={(event) => {
            if (event.key === "Escape" && scoped && !text) onClearSelection?.();
          }}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="icon-sm" aria-label="Ask" disabled={disabled || !question}>
          <ArrowUpIcon weight="bold" aria-hidden="true" />
        </Button>
      </form>
      {scoped ? null : trailing}
    </div>
  );
}
