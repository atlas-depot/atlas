import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import { canImportGeneratedMarkdown } from "./generated-markdown";
import { findMarkdownTableDelimiterWarnings } from "./markdown-table-diagnostics";
import { findMarkdownSourceBlock } from "./markdown-source-location";
import { noteSchema as schema } from "./editor-schema";
import { noteSyntaxHighlighting } from "./code-theme";
import { createCodePasteHandler } from "./code-detection";
import { AtlasEditorControls, atlasShadcnComponents } from "./editor-controls";
import { parseInternalNoteHref } from "./note-metadata";
import { BlockNoteEditor as CoreEditor } from "@blocknote/core";
import { useCreateBlockNote, useEditorState } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/shadcn";
import { redoDepth, redoNoScroll, undoDepth, undoNoScroll } from "@tiptap/pm/history";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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

type EditorMode = "loading" | "rich" | "source";

export type NoteEditorHistory = {
  undo: (() => void) | null;
  redo: (() => void) | null;
};

type EditorProps = {
  importGeneratedMarkdown?: boolean;
  initialContent: NoteContent;
  disabled: boolean;
  highlightedBlockId?: string;
  highlightedRange?: { startOffset: number; endOffset: number };
  onChange: (content: NoteContent) => void;
  onModeChange: (mode: EditorMode) => void;
  onValidityChange: (valid: boolean) => void;
  onHistoryChange?: (history: NoteEditorHistory | null) => void;
  onOpenNoteLink?: (noteId: string) => void;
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

function MarkdownNoteEditor(props: EditorProps & { source: string }) {
  const contentId = useId();
  const warningId = useId();
  const [source, setSource] = useState(props.source);
  // Keep typing responsive on large notes; the warning can settle one render later.
  const deferredSource = useDeferredValue(source);
  const tableWarnings = useMemo(
    () => findMarkdownTableDelimiterWarnings(deferredSource),
    [deferredSource],
  );
  const sourceRef = useRef<HTMLTextAreaElement>(null);
  const [converted] = useState(() => {
    try {
      const parser = getMarkdownParser();
      const blocks = parser.tryParseMarkdownToBlocks(props.source);
      const roundtrip = parser.blocksToMarkdownLossy(blocks);
      // User-authored legacy notes retain exact spelling. Generated drafts may
      // normalize Markdown syntax only when their complete supported AST survives.
      const preservesContent = props.importGeneratedMarkdown
        ? canImportGeneratedMarkdown(props.source, roundtrip)
        : roundtrip.replace(/\n+$/, "") === props.source.replace(/\n+$/, "");
      if (!preservesContent) return null;
      return blockNoteDocumentSchema.parse({ format: "blocknote", schemaVersion: 1, blocks });
    } catch {
      return null;
    }
  });
  const { onModeChange, onHistoryChange } = props;
  useEffect(() => {
    if (!converted) {
      onModeChange("source");
      onHistoryChange?.(null);
    }
  }, [converted, onModeChange, onHistoryChange]);
  const startOffset = props.highlightedRange?.startOffset;
  const endOffset = props.highlightedRange?.endOffset;
  useEffect(() => {
    const textarea = sourceRef.current;
    if (
      !textarea ||
      startOffset === undefined ||
      endOffset === undefined ||
      !Number.isInteger(startOffset) ||
      !Number.isInteger(endOffset) ||
      startOffset < 0 ||
      endOffset <= startOffset ||
      endOffset > textarea.value.length
    )
      return;
    textarea.setSelectionRange(startOffset, endOffset);
    textarea.focus({ preventScroll: true });
    // Measure the wrapped prefix with the textarea's own typography. Selection APIs
    // do not scroll a textarea, and counting newlines fails for wrapped mobile text.
    const mirror = document.createElement("textarea");
    const style = getComputedStyle(textarea);
    for (const property of [
      "font",
      "line-height",
      "letter-spacing",
      "padding",
      "border",
      "box-sizing",
      "white-space",
      "overflow-wrap",
      "tab-size",
    ]) {
      mirror.style.setProperty(property, style.getPropertyValue(property));
    }
    Object.assign(mirror.style, {
      position: "fixed",
      visibility: "hidden",
      width: `${textarea.clientWidth}px`,
      height: "0",
      minHeight: "0",
      fieldSizing: "fixed",
    });
    mirror.value = textarea.value.slice(0, startOffset);
    document.body.append(mirror);
    textarea.scrollTop = Math.max(0, mirror.scrollHeight - textarea.clientHeight / 3);
    mirror.remove();
    textarea.scrollIntoView({ block: "center" });
  }, [startOffset, endOffset]);
  const mappedBlockId = useMemo(() => {
    if (!converted || startOffset === undefined || endOffset === undefined) return undefined;
    return findMarkdownSourceBlock(
      props.source,
      converted.blocks,
      { startOffset, endOffset },
      (blocks) => getMarkdownParser().blocksToMarkdownLossy(blocks),
    );
  }, [converted, props.source, startOffset, endOffset]);
  if (converted)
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
          initialContent={props.importGeneratedMarkdown ? converted : props.initialContent}
          importedFromMarkdown={props.importGeneratedMarkdown}
          document={converted}
        />
      </>
    );
  const citedRangeAttr = props.highlightedRange
    ? `${props.highlightedRange.startOffset}-${props.highlightedRange.endOffset}`
    : undefined;
  return (
    <div className="space-y-2" data-cited-range={citedRangeAttr}>
      <Label htmlFor={contentId}>Markdown source</Label>
      <p className="text-sm text-muted-foreground">
        Source mode preserves this Markdown without conversion.
      </p>
      {tableWarnings.length > 0 && (
        <div
          id={warningId}
          role="note"
          data-test="markdown-table-warning"
          className="space-y-1 rounded-md border-y border-r border-l-4 border-amber-300 border-l-amber-500 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-700 dark:border-l-amber-400 dark:bg-amber-950/40 dark:text-amber-100"
        >
          {tableWarnings.map((warning, index) => (
            <div
              key={`${warning.headerCells}-${warning.delimiterCells}-${index}`}
              className="space-y-1"
            >
              <p>{warning.summary}</p>
              <p>
                {warning.suggestionLabel}{" "}
                <code className="rounded border border-amber-300 bg-amber-100 px-1 py-0.5 font-mono text-[0.95em] text-amber-950 dark:border-amber-700 dark:bg-amber-900/60 dark:text-amber-50">
                  {warning.suggestedRow}
                </code>
              </p>
            </div>
          ))}
        </div>
      )}
      <Textarea
        ref={sourceRef}
        id={contentId}
        value={source}
        maxLength={100_000}
        rows={6}
        className="note-source max-h-[60vh]"
        data-cited-range={citedRangeAttr}
        aria-describedby={tableWarnings.length > 0 ? warningId : undefined}
        readOnly={props.disabled}
        onChange={(event) => {
          setSource(event.target.value);
          props.onChange(event.target.value);
        }}
      />
    </div>
  );
}

function RichDocumentEditor({
  initialContent,
  document,
  disabled,
  highlightedBlockId,
  highlightedRange,
  onChange,
  onModeChange,
  onValidityChange,
  onHistoryChange,
  onOpenNoteLink,
  importedFromMarkdown = false,
}: EditorProps & { document: BlockNoteDocument; importedFromMarkdown?: boolean }) {
  const contentId = useId();
  const containerRef = useRef<HTMLElement | null>(null);
  // Initialize with the actual content: importing through replaceBlocks would
  // create an undo entry that could erase the note immediately after opening.
  const editor = useCreateBlockNote({
    schema,
    links,
    initialContent: document.blocks,
    extensions: [noteSyntaxHighlighting],
    pasteHandler: createCodePasteHandler(document.blocks),
    domAttributes: {
      editor: {
        id: contentId,
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Note content",
      },
    },
  });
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

  const lastDocument = useRef(JSON.stringify(editor.document));
  const initialDocument = useRef(canonicalNoteContent(document));
  useEffect(() => onModeChange("rich"), [onModeChange]);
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
        <AtlasEditorControls onOpenNoteLink={onOpenNoteLink} />
      </BlockNoteView>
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
