import { useId, useState, type ReactNode, type Ref } from "react";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { Button } from "@/components/ui/button";

/**
 * The note's bottom bar. A question opens Atlas chat and is sent there; on touch layouts
 * the bar also carries the actions the drawer would otherwise hide.
 */
export function NoteAskBar({
  disabled,
  onAsk,
  leading,
  trailing,
  inputRef,
}: {
  inputRef?: Ref<HTMLInputElement>;
  disabled: boolean;
  onAsk: (text: string) => void;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const inputId = useId();
  const [text, setText] = useState("");
  const question = text.trim();
  return (
    <div className="note-ask">
      {leading}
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
          Ask anything
        </label>
        <input
          ref={inputRef}
          id={inputId}
          value={text}
          placeholder="Ask anything"
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" size="icon-sm" aria-label="Ask" disabled={disabled || !question}>
          <ArrowUpIcon weight="bold" aria-hidden="true" />
        </Button>
      </form>
      {trailing}
    </div>
  );
}
