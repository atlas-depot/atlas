import { useLayoutEffect } from "react";

/** The active end is the line a reader just pointed at, even in a backwards selection. */
function readingLine(note: Element) {
  const selection = window.getSelection();
  if (!selection?.focusNode || !note.contains(selection.focusNode)) return null;
  const line = document.createRange();
  line.setStart(selection.focusNode, selection.focusOffset);
  line.collapse(true);
  return line;
}

/** Only compensate for space lost to the dock. An ordinary scroll stays under the reader's control. */
export function useDockReadingPosition(shell: HTMLElement | null, editorKey: number) {
  useLayoutEffect(() => {
    const viewport = shell?.querySelector<HTMLElement>(".workspace-content");
    const note = viewport?.querySelector(".note-detail");
    if (!shell || !viewport || !note) return;

    let height = viewport.clientHeight;
    let end = viewport.scrollHeight - height;
    let line: Range | null = null;
    let lineScroll = 0;
    // Moving focus to Ask replaces the browser selection before the dock opens.
    const remember = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".rich-note-editor")) return;
      line = readingLine(event.target);
      lineScroll = viewport.scrollTop;
    };

    const observer = new ResizeObserver(() => {
      const previousHeight = height;
      const previousEnd = end;
      height = viewport.clientHeight;
      end = viewport.scrollHeight - height;
      if (!height || height >= previousHeight || shell.dataset.chatView !== "dock") return;

      // Review and citation navigation own their scroll position.
      if (shell.hasAttribute("data-reviewing") || note.querySelector("[data-cited-block-id]"))
        return;
      if (previousEnd > 0 && viewport.scrollTop >= previousEnd - 2) {
        viewport.scrollTop = end;
        return;
      }
      if (note.querySelector(".rich-note-editor :focus")) line = readingLine(note);
      else if (lineScroll !== viewport.scrollTop) line = null;
      if (!line) return;

      const caret = line.getBoundingClientRect();
      const box = viewport.getBoundingClientRect();
      if (
        caret.height &&
        caret.bottom <= box.top + previousHeight &&
        caret.bottom > box.bottom - 8
      ) {
        viewport.scrollTop += Math.ceil(caret.bottom - box.bottom + 8);
        lineScroll = viewport.scrollTop;
      }
    });
    observer.observe(viewport);
    observer.observe(note);
    viewport.addEventListener("focusout", remember);
    return () => {
      observer.disconnect();
      viewport.removeEventListener("focusout", remember);
    };
  }, [shell, editorKey]);
}
