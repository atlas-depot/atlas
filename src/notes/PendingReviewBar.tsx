import { Menu } from "@base-ui/react/menu";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretUpIcon } from "@phosphor-icons/react/dist/csr/CaretUp";
import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import { useEffect, useEffectEvent, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { PendingNoteEdits } from "./BlockNoteEditor";
import type { PendingChange, ReviewAction, StaleReason } from "./pending-edits";
import { reviewActionFor } from "./review-shortcuts";
import "./pending-review.css";

const kindLabel: Record<PendingChange["op"], string> = {
  replace: "Replace",
  insertAfter: "Insert",
  append: "Insert",
  delete: "Remove",
};

const staleCopy: Record<StaleReason, string> = {
  revision: "Out of date: the note changed after Atlas read it. Ask again for a new suggestion.",
  missing: "Out of date: the block it targets is gone.",
  edited: "Out of date: you edited this block after Atlas suggested it.",
  unreadable: "Atlas could not read this suggestion.",
  conflict: "Out of date: an accepted change already replaced this block.",
};
const tooLargeCopy =
  "Too large to accept: the note would go over 1,000 blocks or 100,000 characters. Make room first, or reject it.";

/**
 * One review bar for chat-proposed note changes, docked over the bottom of the note
 * column. It steps through the changes in document order; Accept and Reject act on the current
 * change and move on to the next one. The note itself shows only the diff.
 */
export function PendingReviewBar({ edits }: { edits: PendingNoteEdits }) {
  const bar = useRef<HTMLDivElement>(null);
  const reject = useRef<HTMLButtonElement>(null);
  const total = edits.changes.length;
  const index = Math.max(
    0,
    edits.changes.findIndex((change) => change.id === edits.currentId),
  );
  const current = edits.changes[index];
  const stale = current?.status === "stale";
  // Accept stays offered: once the user makes room, the same change can be accepted.
  const tooLarge = current !== undefined && edits.tooLarge.includes(current.id);
  const pending = edits.changes.filter((change) => change.status === "pending").length;
  const { shortcuts, setBottomInset } = edits;

  function run(action: ReviewAction, fromBar = true) {
    // The bar unmounts with the last change; keep focus in the note instead of losing it.
    const last = total === 1 && (action === "reject" || (action === "accept" && !stale));
    const focused = bar.current?.contains(document.activeElement) ?? false;
    edits.run(action);
    if (last && fromBar) edits.focusEditor();
    // Accept is not offered for a stale change, so it disappears when one becomes current:
    // focus moves to Reject rather than falling out of the bar.
    else if (focused)
      requestAnimationFrame(() => {
        if (bar.current && !bar.current.contains(document.activeElement)) reject.current?.focus();
      });
  }

  function runAll(action: "acceptAll" | "rejectAll") {
    const last = action === "rejectAll" || pending === total;
    edits[action]();
    if (last) requestAnimationFrame(edits.focusEditor);
  }

  // The note's own keymap handles the shortcuts in the note. Here they also work from the bar
  // and from fields that opt in (the chat composer). Capture runs before the field's own handler,
  // and only these exact combinations are taken: plain Enter and Shift+Enter keep their meaning.
  const onShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    const field =
      event.target instanceof Element ? event.target.closest("[data-review-shortcuts]") : null;
    const action = field ? reviewActionFor(event, shortcuts.apple) : null;
    // Chat over the note hides the bar: a review acts only on a note the user can see.
    if (!action || !bar.current?.checkVisibility()) return;
    event.preventDefault();
    event.stopPropagation();
    run(action, field === bar.current);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onShortcut(event);
    document.addEventListener("keydown", listener, true);
    return () => document.removeEventListener("keydown", listener, true);
  }, []);

  // A dock gives the review bar its own row. Otherwise the bar overlays the editor.
  // Measure their actual overlap, including when switching back from fullscreen chat.
  useEffect(() => {
    const element = bar.current;
    const column = element?.parentElement;
    if (!element || !column) return;
    const note = column.querySelector(".workspace-content");
    if (!note) return;
    const measure = () => {
      const overlap = note.getBoundingClientRect().bottom - element.getBoundingClientRect().top;
      const inset = overlap > 0 ? overlap + 12 : 0;
      setBottomInset(inset);
      column.style.setProperty("--atlas-review-inset", `${inset}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(note);
    return () => {
      observer.disconnect();
      setBottomInset(0);
      column.style.removeProperty("--atlas-review-inset");
    };
  }, [setBottomInset]);

  if (!current) return null;

  const hint = (action: ReviewAction) => (
    <kbd aria-hidden="true" className="atlas-review-key">
      {shortcuts[action].label}
    </kbd>
  );

  return (
    <Card
      ref={bar}
      size="sm"
      role="region"
      aria-label="Review suggested changes"
      className="atlas-review"
      data-review-shortcuts=""
    >
      <div className="atlas-review-status">
        <p className="atlas-review-position">
          Change {index + 1} of {total}
        </p>
        <p className="atlas-review-detail" data-stale={stale || undefined}>
          {stale && current.staleReason
            ? staleCopy[current.staleReason]
            : tooLarge
              ? tooLargeCopy
              : `${kindLabel[current.op]} · suggested by Atlas, not saved yet`}
        </p>
      </div>
      <div className="atlas-review-actions">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Previous change"
          aria-keyshortcuts={shortcuts.previous.ariaKeys}
          title={`Previous change (${shortcuts.previous.label})`}
          disabled={total < 2}
          onClick={() => run("previous")}
        >
          <CaretUpIcon aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Next change"
          aria-keyshortcuts={shortcuts.next.ariaKeys}
          title={`Next change (${shortcuts.next.label})`}
          disabled={total < 2}
          onClick={() => run("next")}
        >
          <CaretDownIcon aria-hidden="true" />
        </Button>
        <kbd aria-hidden="true" className="atlas-review-key atlas-review-step-key">
          {shortcuts.stepLabel}
        </kbd>
        <Button
          ref={reject}
          type="button"
          variant="destructive"
          size="sm"
          // The destructive red alone is 4.0:1 on its tint in light and 3.8:1 on hover in dark.
          // A quarter of the foreground darkens it in light and lightens it in dark.
          className="text-[color-mix(in_oklab,var(--destructive)_75%,var(--foreground))]"
          aria-label="Reject change"
          aria-keyshortcuts={shortcuts.reject.ariaKeys}
          onClick={() => run("reject")}
        >
          Reject
          {hint("reject")}
        </Button>
        {stale ? null : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            // The destructive variant's recipe with the success token.
            className="bg-success/10 text-success hover:bg-success/20 hover:text-success focus-visible:border-success/40 focus-visible:ring-success/20 dark:bg-success/20 dark:hover:bg-success/30 dark:focus-visible:ring-success/40"
            aria-label="Accept change"
            aria-keyshortcuts={shortcuts.accept.ariaKeys}
            onClick={() => run("accept")}
          >
            Accept
            {hint("accept")}
          </Button>
        )}
        <Menu.Root>
          <Menu.Trigger
            render={<Button type="button" variant="ghost" size="icon-sm" />}
            aria-label="More review actions"
            title="More review actions"
          >
            <DotsThreeIcon weight="bold" aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="top" align="end" sideOffset={6} className="z-50">
              <Menu.Popup className="note-actions-menu">
                <Menu.Item disabled={pending === 0} onClick={() => runAll("acceptAll")}>
                  Accept all ({pending})
                </Menu.Item>
                <Menu.Item data-destructive="" onClick={() => runAll("rejectAll")}>
                  Reject all ({total})
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </Card>
  );
}
