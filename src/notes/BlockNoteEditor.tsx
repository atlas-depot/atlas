import { Button } from "@/components/ui/button";
import { typedTable } from "./typed-table";
import { TablePasteDialog } from "./TablePasteDialog";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { canImportGeneratedMarkdown } from "./generated-markdown";
import { convertLegacyMarkdown, findLegacySourceBlock } from "./legacy-markdown";
import { noteSchema as schema } from "./editor-schema";
import { noteSyntaxHighlighting } from "./code-theme";
import { createCodePasteHandler } from "./code-detection";
import { AtlasEditorControls, atlasShadcnComponents } from "./editor-controls";
import { parseInternalNoteHref } from "./note-metadata";
import {
  PendingEditsExtension,
  reviewShortcutHints,
  type PendingEditsState,
  type PendingProposal,
  type ReviewAction,
  type ReviewShortcuts,
} from "./pending-edits";
import { BlockNoteEditor as CoreEditor } from "@blocknote/core";
import { useCreateBlockNote, useEditorState } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/shadcn";
import { redoDepth, redoNoScroll, undoDepth, undoNoScroll } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import {
  blockNoteDocumentSchema,
  canonicalNoteContent,
  noteLinkSchema,
  type BlockNoteDocument,
  type NoteContent,
} from "../../shared/document";
import "@blocknote/shadcn/style.css";
import "./block-editor.css";

const editorTheme =
  import.meta.env.DEV || import.meta.env.VITE_NOTES_DEMO === "true" ? "light" : undefined;

const links = {
  isValidLink(href: string) {
    return noteLinkSchema.safeParse(href).success;
  },
};

// Legacy Markdown conversion needs only the schema, never a view. One editor, created on
// first use and never mounted, serves every note instead of one full editor per mount.
const createMarkdownParser = () => CoreEditor.create({ schema, links });
let markdownParser: ReturnType<typeof createMarkdownParser> | undefined;
const getMarkdownParser = () => (markdownParser ??= createMarkdownParser());

export type NoteEditorHistory = {
  undo: (() => void) | null;
  redo: (() => void) | null;
};

/** What the review bar needs from the pending changes in the open note. */
export type PendingNoteEdits = PendingEditsState & {
  shortcuts: ReviewShortcuts;
  /** Acts on the current change. */
  run: (action: ReviewAction) => void;
  acceptAll: () => void;
  rejectAll: () => void;
  /** Returns focus to the note when the review bar goes away under it. */
  focusEditor: () => void;
  /** Keeps the caret clear of a bar covering the bottom of the note by this many pixels. */
  setBottomInset: (pixels: number) => void;
};

/**
 * A proposal to show for review. `moved` is decided once, when the proposal reaches the note:
 * true when the open note is not the saved revision Atlas read.
 */
export type NoteEditReviewRequest = PendingProposal & { moved: boolean };

type EditorProps = {
  importGeneratedMarkdown?: boolean;
  initialContent: NoteContent;
  disabled: boolean;
  highlightedBlockId?: string;
  highlightedRange?: { startOffset: number; endOffset: number };
  onChange: (content: NoteContent) => void;
  onValidityChange: (valid: boolean) => void;
  onHistoryChange?: (history: NoteEditorHistory | null) => void;
  onOpenNoteLink?: (noteId: string) => void;
  /** The note this editor shows, when it is saved. Proposals for another note are refused. */
  noteId?: string;
  proposal?: NoteEditReviewRequest;
  onPendingEditsChange?: (edits: PendingNoteEdits | null) => void;
  /** Top-level blocks of the selection, for a change the user asks Atlas to make to them. */
  onAskAtlasToEdit?: (blockIds: string[]) => void;
};

export function BlockNoteEditor(props: EditorProps) {
  // Selection/reload remounts this component. Save responses and keystrokes do
  // not, preserving the undo history and edits made during an in-flight save.
  const [initial] = useState(props.initialContent);
  return typeof initial === "string" ? (
    <MarkdownNoteEditor {...props} initialContent={initial} source={initial} />
  ) : (
    <RichDocumentEditor {...props} initialContent={initial} document={initial} />
  );
}

/**
 * Legacy Markdown always opens in the rich editor. The stored string stays unchanged until
 * an edit is saved; constructs the editor cannot represent remain as literal text.
 */
function MarkdownNoteEditor(props: EditorProps & { source: string }) {
  const [converted] = useState(() => {
    const parser = getMarkdownParser();
    const conversion = convertLegacyMarkdown(props.source, (markdown) =>
      parser.tryParseMarkdownToBlocks(markdown),
    );
    const parsed = blockNoteDocumentSchema.safeParse({
      format: "blocknote",
      schemaVersion: 1,
      blocks: conversion.blocks,
    });
    // A note beyond the document bounds still opens with all of its text. Editing it then
    // reports the existing validation error instead of saving an invalid document.
    const document = parsed.success
      ? parsed.data
      : ({
          format: "blocknote",
          schemaVersion: 1,
          blocks: conversion.blocks,
        } as unknown as BlockNoteDocument);
    // Generated drafts convert on open only when their complete supported syntax tree
    // survives. Any other draft keeps its Markdown string until an edit, like a note.
    const importable =
      props.importGeneratedMarkdown === true &&
      parsed.success &&
      canImportGeneratedMarkdown(props.source, parser.blocksToMarkdownLossy(parsed.data.blocks));
    return { conversion, document, importable };
  });
  const startOffset = props.highlightedRange?.startOffset;
  const endOffset = props.highlightedRange?.endOffset;
  const mappedBlockId = useMemo(
    () =>
      startOffset === undefined || endOffset === undefined
        ? undefined
        : findLegacySourceBlock(converted.conversion, props.source, { startOffset, endOffset }),
    [converted, props.source, startOffset, endOffset],
  );
  return (
    <>
      {props.highlightedRange && !mappedBlockId ? (
        <p role="note">
          This passage cannot be highlighted in the current view. Its retrieved excerpt is shown
          above.
        </p>
      ) : null}
      <RichDocumentEditor
        {...props}
        highlightedBlockId={mappedBlockId ?? props.highlightedBlockId}
        initialContent={converted.importable ? converted.document : props.initialContent}
        importedFromMarkdown={converted.importable}
        document={converted.document}
      />
    </>
  );
}

function RichDocumentEditor({
  initialContent,
  document,
  disabled,
  highlightedBlockId,
  highlightedRange,
  onChange,
  onValidityChange,
  onHistoryChange,
  onOpenNoteLink,
  noteId,
  proposal,
  onPendingEditsChange,
  onAskAtlasToEdit,
  importedFromMarkdown = false,
}: EditorProps & { document: BlockNoteDocument; importedFromMarkdown?: boolean }) {
  const contentId = useId();
  const [paste, setPaste] = useState<string | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const [reviewAnnouncement, setReviewAnnouncement] = useState("");
  // Initialize with the actual content: importing through replaceBlocks would
  // create an undo entry that could erase the note immediately after opening.
  const editor = useCreateBlockNote({
    schema,
    links,
    initialContent: document.blocks,
    extensions: [noteSyntaxHighlighting, PendingEditsExtension()],
    pasteHandler: createCodePasteHandler(document.blocks, setPaste),
    domAttributes: {
      editor: {
        id: contentId,
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Note content",
      },
    },
  });
  const [table, setTable] = useState(() => typedTable(editor.document));
  const { canUndo, canRedo } = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const state = current.prosemirrorState;
      return { canUndo: undoDepth(state) > 0, canRedo: redoDepth(state) > 0 };
    },
  });

  useEffect(() => {
    if (!onHistoryChange) return;
    const applyHistory = (command: typeof undoNoScroll) => {
      const view = editor.prosemirrorView;
      if (view && !view.isDestroyed && editor.isEditable) command(view.state, view.dispatch);
    };
    onHistoryChange({
      undo: !disabled && canUndo ? () => applyHistory(undoNoScroll) : null,
      redo: !disabled && canRedo ? () => applyHistory(redoNoScroll) : null,
    });
  }, [editor, disabled, canUndo, canRedo, onHistoryChange]);
  useEffect(() => () => onHistoryChange?.(null), [onHistoryChange]);

  useEffect(() => {
    const pendingEdits = editor.getExtension(PendingEditsExtension);
    if (!pendingEdits || !onPendingEditsChange) return;
    const shortcuts = reviewShortcutHints();
    const publish = () => {
      setReviewAnnouncement(pendingEdits.store.state.announcement);
      onPendingEditsChange({
        ...pendingEdits.store.state,
        shortcuts,
        run: (action) => void pendingEdits.run(action),
        acceptAll: pendingEdits.acceptAll,
        rejectAll: pendingEdits.rejectAll,
        focusEditor: () => editor.focus(),
        setBottomInset: pendingEdits.setBottomInset,
      });
    };
    const unsubscribe = pendingEdits.store.subscribe(publish);
    return () => {
      unsubscribe();
      onPendingEditsChange(null);
    };
  }, [editor, onPendingEditsChange]);
  // Each proposal enters the note once. Later renders, saves and chat refreshes leave the
  // review as the user has it.
  const proposedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!proposal || !noteId || proposedKey.current === proposal.key) return;
    proposedKey.current = proposal.key;
    editor.getExtension(PendingEditsExtension)?.propose(proposal, {
      noteId,
      moved: proposal.moved,
    });
  }, [editor, proposal, noteId]);

  const lastDocument = useRef(JSON.stringify(editor.document));
  const initialDocument = useRef(canonicalNoteContent(document));
  const publishedImport = useRef(false);
  useEffect(() => {
    if (importedFromMarkdown && !publishedImport.current) {
      publishedImport.current = true;
      onChange(document);
    }
  }, [document, importedFromMarkdown, onChange]);
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const clearMarks = () => {
      for (const previous of root.querySelectorAll("[data-cited-block='true']")) {
        previous.removeAttribute("data-cited-block");
        previous.removeAttribute("tabindex");
      }
    };
    clearMarks();
    if (!highlightedBlockId) return;
    const selector = `[data-node-type="blockContainer"][data-id="${CSS.escape(highlightedBlockId)}"]`;
    let scrolled = false;
    const applyMark = () => {
      const matched = root.querySelector<HTMLElement>(selector);
      if (!matched) return;
      if (matched.getAttribute("data-cited-block") !== "true") {
        matched.setAttribute("data-cited-block", "true");
      }
      if (!scrolled && typeof matched.scrollIntoView === "function") {
        scrolled = true;
        matched.tabIndex = -1;
        matched.focus({ preventScroll: true });
        matched.scrollIntoView({ block: "nearest" });
      }
    };
    applyMark();
    const observer = new MutationObserver(() => applyMark());
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      clearMarks();
    };
  }, [highlightedBlockId, document]);
  const citedRangeAttr = highlightedRange
    ? `${highlightedRange.startOffset}-${highlightedRange.endOffset}`
    : undefined;
  return (
    <section
      ref={containerRef}
      className="rich-note-editor"
      aria-label="Note editor"
      data-cited-block-id={highlightedBlockId}
      data-cited-range={citedRangeAttr}
      onKeyDownCapture={(event) => {
        // A click or End can move the DOM caret one event before selectionchange
        // reaches ProseMirror. Structural commands must use the visible caret.
        if (
          disabled ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          (!event.key.startsWith("Arrow") &&
            !["Enter", "Backspace", "Delete", "Tab", "Home", "End"].includes(event.key))
        )
          return;
        const view = editor.prosemirrorView;
        if (!view || view.isDestroyed || view.composing || !view.hasFocus()) return;
        const { selection, doc } = view.state;
        const caret = view.dom.ownerDocument.getSelection();
        if (
          !(selection instanceof TextSelection) ||
          !caret?.isCollapsed ||
          !caret.focusNode ||
          !view.dom.contains(caret.focusNode)
        )
          return;
        const pos = view.posAtDOM(caret.focusNode, caret.focusOffset);
        if (
          pos < 0 ||
          (selection.empty && selection.head === pos) ||
          !doc.resolve(pos).parent.inlineContent
        )
          return;
        view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, pos)));
      }}
      onClick={(event) => {
        if (!onOpenNoteLink) return;
        const anchor = (event.target as Element | null)?.closest("a[href]");
        if (!anchor) return;
        const href = anchor.getAttribute("href");
        if (!href) return;
        const linkedNoteId = parseInternalNoteHref(href, window.location.origin);
        if (!linkedNoteId) return;
        if (event.detail !== 0 && (event.button !== 0 || event.shiftKey || event.altKey)) {
          return;
        }
        // A plain click places the caret in the editable link text. Open on keyboard or Ctrl/Cmd.
        if (event.detail !== 0 && !event.metaKey && !event.ctrlKey) return;
        event.preventDefault();
        onOpenNoteLink(linkedNoteId);
      }}
    >
      <BlockNoteView
        editor={editor}
        shadCNComponents={atlasShadcnComponents}
        formattingToolbar={false}
        sideMenu={false}
        slashMenu={false}
        linkToolbar={false}
        emojiPicker={false}
        tableHandles={false}
        filePanel={false}
        theme={editorTheme}
        editable={!disabled}
        onChange={() => {
          const serialized = JSON.stringify(editor.document);
          if (serialized === lastDocument.current) return;
          lastDocument.current = serialized;
          setTable(typedTable(editor.document));
          const parsed = blockNoteDocumentSchema.safeParse({
            format: "blocknote",
            schemaVersion: 1,
            blocks: editor.document,
          });
          // Invalid/oversized edits remain visible. Do not submit the previous
          // valid value as though it were the current document.
          onValidityChange(parsed.success);
          if (parsed.success) {
            onChange(
              typeof initialContent === "string" &&
                canonicalNoteContent(parsed.data) === initialDocument.current
                ? initialContent
                : parsed.data,
            );
          }
        }}
      >
        <AtlasEditorControls onOpenNoteLink={onOpenNoteLink} onAskAtlasToEdit={onAskAtlasToEdit} />
      </BlockNoteView>
      {table && !disabled && !proposal && (
        <div className="typed-table-action flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span role="status">{table.warning ?? "Markdown table detected."}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              const current = typedTable(editor.document);
              if (
                !editor.isEditable ||
                !current ||
                JSON.stringify(current) !== JSON.stringify(table)
              )
                return;
              editor.replaceBlocks(current.ids, [
                {
                  type: "table",
                  content: { type: "tableContent", headerRows: 1, rows: current.rows },
                },
              ]);
            }}
          >
            {table.warning ? "Fix and convert" : "Convert to table"}
          </Button>
        </div>
      )}
      {paste !== null && (
        <TablePasteDialog
          source={paste}
          disabled={disabled}
          onCancel={() => setPaste(null)}
          onInsert={(markdown) => {
            if (disabled || !editor.isEditable) return;
            editor.pasteMarkdown(markdown);
            setPaste(null);
          }}
        />
      )}
      <p className="sr-only" aria-live="polite" data-test="pending-edits-announcement">
        {reviewAnnouncement}
      </p>
    </section>
  );
}

export function BlockNoteReader({ content }: { content: BlockNoteDocument }) {
  const editor = useCreateBlockNote(
    { schema, links, initialContent: content.blocks, extensions: [noteSyntaxHighlighting] },
    [content],
  );
  return (
    <section className="rich-note-editor" aria-label="Saved note content">
      <BlockNoteView editor={editor} theme={editorTheme} editable={false} />
    </section>
  );
}
