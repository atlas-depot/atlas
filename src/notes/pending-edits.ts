import { createExtension, createStore, getNodeById, isAppleOS, type Block } from "@blocknote/core";
import { blockNoteDocumentSchema } from "../../shared/document";
import { noteEditChangeId, noteEditTarget, type NoteEditOperation } from "../../shared/note-edits";
import { closeHistory, isHistoryTransaction, undoDepth } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { parseTableEdit } from "./table-edit";
import { reviewShortcuts, type ReviewAction, type ReviewShortcuts } from "./review-shortcuts";

export type { ReviewAction, ReviewShortcuts };

/**
 * Chat-proposed note edits reviewed as an in-place diff.
 *
 * A proposal lives only in this plugin's state and in ProseMirror decorations. Neither is part
 * of `editor.document`, so nothing pending can reach onChange or autosave. The note shows only
 * the diff: the original block struck through on a red tint, the proposed text on a green tint.
 * One review bar outside the note steps through the changes. Accept and Reject are each one
 * transaction and one undo step, and undoing either brings the suggestion back as pending. An
 * accepted block is an ordinary user block: accepting the text is authoring, so it carries no AI
 * marker.
 */
export type PendingProposal = {
  /** Identity of the proposal, the assistant message that carries it. */
  key: string;
  noteId: string;
  operations: readonly NoteEditOperation[];
};

type ProposalOp = NoteEditOperation;
export type StaleReason = "revision" | "missing" | "edited" | "unreadable" | "conflict";
type Outcome = "accepted" | "rejected";

/** What the host and the review bar see. */
export type PendingChange = {
  /** Stable within one proposal: `${op}:${blockId}`, `start` or `append:end`. */
  id: string;
  op: ProposalOp["op"];
  blockId: string | null;
  status: "pending" | "stale";
  staleReason: StaleReason | null;
};

export type PendingEditsState = {
  /** The proposal under review, or the last one reviewed in this editor. */
  proposalKey: string | null;
  noteId: string | null;
  /** Changes of that proposal accepted and rejected so far. Undo takes them back. */
  accepted: number;
  rejected: number;
  /** In document order, which is the review order. */
  changes: PendingChange[];
  /** The change the review bar and the shortcuts act on. */
  currentId: string | null;
  /**
   * Changes whose Accept was refused because the note could not save the result, such as one
   * more block than a note may hold. They stay pending; the next edit clears this.
   */
  tooLarge: string[];
  /** The latest review outcome, for a polite live region. */
  announcement: string;
};

type Entry = PendingChange & {
  blocks: Block[];
  previewHTML: string;
  /** The target block when the proposal arrived; any difference makes replace/delete stale. */
  snapshot: ProseMirrorNode | null;
  /** Revision or parse failures never recover, unlike a block that is edited and restored. */
  sticky: boolean;
};

type Snapshot = {
  entries: Entry[];
  currentId: string | null;
  /** How each resolved change ended, so undo also takes the outcome back. */
  outcomes: Record<string, Outcome>;
};

/**
 * A review action as an undo history event. `depth` is the history's undo depth once the event
 * exists, so an undo that removes the event at that depth restores `before`, and a redo that
 * brings it back restores `after`.
 */
type Recorded = { depth: number; before: Snapshot; after: Snapshot };

type PluginState = Snapshot & {
  decorations: DecorationSet;
  done: Recorded[];
  undone: Recorded[];
  /** Set when an undo or redo just brought review state back, for the announcement. */
  restored: "undo" | "redo" | null;
  tooLarge: string[];
};

type Meta =
  | { type: "propose"; entries: Entry[] }
  | { type: "select"; id: string }
  | { type: "resolve"; ids: string[]; outcome: Outcome; reanchor?: Map<string, string> }
  | { type: "refuse"; ids: string[] }
  | { type: "history"; undo: boolean; depth: number }
  | { type: "forget" };

/** Thrown inside an Accept transaction to drop it whole: nothing is dispatched. */
const unsavable = new Error("The accepted note would not save.");

const pendingEditsKey = new PluginKey<PluginState>("atlasPendingEdits");

const descriptionId = (entry: Entry) => `atlas-pending-${entry.id.replace(/[^\w-]/g, "-")}`;
const kindWord: Record<PendingChange["op"], string> = {
  replace: "replace",
  insertAfter: "insert",
  append: "insert",
  delete: "remove",
};

/** Shortcut labels and keymap names for this platform. */
export function reviewShortcutHints(): ReviewShortcuts {
  return reviewShortcuts(isAppleOS());
}

function scrollParent(element: HTMLElement) {
  const view = element.ownerDocument.defaultView;
  for (let node = element.parentElement; node && view; node = node.parentElement) {
    const { overflowY } = view.getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight)
      return node;
  }
  return null;
}

function findBlock(doc: ProseMirrorNode, id: string) {
  const found = getNodeById(id, doc);
  return found ? { node: found.node, pos: found.posBeforeNode } : null;
}

/**
 * Where text added at the end of the note goes: before a trailing empty paragraph, which most
 * notes end with, so accepting never leaves a blank line above the new text.
 */
function endOfNote(doc: ProseMirrorNode) {
  const group = doc.firstChild;
  const last = group?.lastChild;
  if (!group || !last) return { pos: 1, before: null as string | null };
  const end = 1 + group.content.size;
  const content = last.firstChild;
  const empty =
    group.childCount > 1 &&
    last.childCount === 1 &&
    content?.type.name === "paragraph" &&
    content.content.size === 0;
  return empty
    ? { pos: end - last.nodeSize, before: last.attrs.id as string }
    : { pos: end, before: null };
}

function refresh(entry: Entry, doc: ProseMirrorNode): Entry {
  if (entry.sticky) return entry;
  let staleReason: StaleReason | null = null;
  if (entry.blockId !== null) {
    const target = findBlock(doc, entry.blockId);
    if (!target) staleReason = "missing";
    else if (
      (entry.op === "replace" || entry.op === "delete") &&
      entry.snapshot &&
      !target.node.eq(entry.snapshot)
    )
      staleReason = "edited";
  }
  const status = staleReason ? "stale" : "pending";
  return status === entry.status && staleReason === entry.staleReason
    ? entry
    : { ...entry, status, staleReason };
}

/** After a change resolves, review continues with the next one, wrapping to the first. */
function nextCurrent(before: Entry[], after: Entry[], currentId: string | null) {
  if (after.length === 0) return null;
  if (after.some((entry) => entry.id === currentId)) return currentId;
  const remaining = new Set(after.map((entry) => entry.id));
  const from = before.findIndex((entry) => entry.id === currentId);
  const following = before.slice(from + 1).find((entry) => remaining.has(entry.id));
  return (following ?? after[0]).id;
}

export const PendingEditsExtension = createExtension(({ editor }) => {
  const store = createStore<PendingEditsState>({
    proposalKey: null,
    noteId: null,
    accepted: 0,
    rejected: 0,
    changes: [],
    currentId: null,
    tooLarge: [],
    announcement: "",
  });
  let noteId: string | null = null;
  let proposalKey: string | null = null;
  let announcement = "";

  const descriptionWidget = (entry: Entry) => () => {
    // Describes the struck block for screen readers; the strike itself is visual only.
    const description = document.createElement("span");
    description.className = "sr-only";
    description.id = descriptionId(entry);
    description.textContent =
      entry.op === "delete"
        ? "Struck through: Atlas suggests removing this block. Not saved yet."
        : "Struck through: Atlas suggests replacing this block with the text below. Not saved yet.";
    return description;
  };

  const previewWidget = (entry: Entry, index: number, total: number, current: boolean) => () => {
    const root = document.createElement("div");
    root.className = current
      ? "atlas-pending-proposal atlas-pending-current"
      : "atlas-pending-proposal";
    root.dataset.pendingChange = entry.id;
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", `Suggested text, change ${index + 1} of ${total}`);
    // BlockNote's own serializer escapes text; the schema has no media or raw HTML blocks.
    const template = document.createElement("template");
    template.innerHTML = entry.previewHTML;
    // A preview is read, not used: its links do nothing until the text is accepted.
    for (const link of template.content.querySelectorAll("a")) link.removeAttribute("href");
    root.append(template.content);
    return root;
  };

  function buildDecorations(doc: ProseMirrorNode, entries: Entry[], currentId: string | null) {
    const decorations: Decoration[] = [];
    // A negative side keeps widgets above BlockNote's trailing-block widget (side 1).
    const widgetSpec = (key: string, side: number) => ({
      key,
      side,
      ignoreSelection: true,
      stopEvent: () => true,
    });
    entries.forEach((entry, index) => {
      const current = entry.id === currentId;
      const target = entry.blockId === null ? null : findBlock(doc, entry.blockId);
      if (entry.blockId !== null && !target) return; // The review bar explains a missing target.
      // The proposal is part of the key: a newer proposal for the same block must redraw its
      // preview, never reuse the text of the one it replaced.
      const key = `${proposalKey}:${entry.id}:${entry.status}:${current}:${index}:${entries.length}`;
      if (entry.status === "stale") {
        // No diff for a change that cannot apply; mark where it pointed while it is current.
        if (current && target)
          decorations.push(
            Decoration.node(target.pos, target.pos + target.node.nodeSize, {
              class: "atlas-pending-current atlas-pending-stale",
              "data-pending-change": entry.id,
            }),
          );
        return;
      }
      const end = target
        ? target.pos + target.node.nodeSize
        : entry.op === "append"
          ? endOfNote(doc).pos
          : 1;
      if (target && (entry.op === "replace" || entry.op === "delete")) {
        decorations.push(
          Decoration.node(target.pos, end, {
            class: current
              ? "atlas-pending-original atlas-pending-current"
              : "atlas-pending-original",
            "data-pending-change": entry.id,
            "data-pending-op": entry.op,
            "aria-describedby": descriptionId(entry),
          }),
          Decoration.widget(end, descriptionWidget(entry), widgetSpec(`${entry.id}:sr`, -2)),
        );
      }
      if (entry.op !== "delete")
        decorations.push(
          Decoration.widget(
            end,
            previewWidget(entry, index, entries.length, current),
            widgetSpec(key, -1),
          ),
        );
    });
    return DecorationSet.create(doc, decorations);
  }

  // How much of the bottom of the note's scroll area the review bar covers.
  let bottomInset = 0;

  const initial: PluginState = {
    entries: [],
    currentId: null,
    outcomes: {},
    decorations: DecorationSet.empty,
    done: [],
    undone: [],
    restored: null,
    tooLarge: [],
  };

  const plugin = new Plugin<PluginState>({
    key: pendingEditsKey,
    state: {
      init: () => initial,
      apply(tr, value, oldState, newState) {
        const meta = tr.getMeta(pendingEditsKey) as Meta | undefined;
        if (!meta && !tr.docChanged) return value.restored ? { ...value, restored: null } : value;
        let { entries, currentId, outcomes, done, undone } = value;
        let restored: PluginState["restored"] = null;
        // A new edit drops the redo branch, here as in the undo history.
        if (tr.docChanged && !isHistoryTransaction(tr) && tr.getMeta("addToHistory") !== false)
          undone = [];
        if (meta?.type === "propose") {
          entries = meta.entries;
          currentId = entries[0]?.id ?? null;
          outcomes = {};
          done = [];
          undone = [];
        }
        if (meta?.type === "select" && entries.some((entry) => entry.id === meta.id))
          currentId = meta.id;
        if (meta?.type === "resolve") {
          const before = { entries, currentId, outcomes };
          const resolved = new Set(meta.ids);
          let remaining = entries.filter((entry) => !resolved.has(entry.id));
          if (meta.reanchor)
            remaining = remaining.map((entry) => {
              const anchor = entry.blockId && meta.reanchor?.get(entry.blockId);
              if (!anchor) return entry;
              // Text placed after a replaced block follows the replacement. Another edit of
              // the replaced block can no longer apply.
              return entry.op === "insertAfter"
                ? { ...entry, blockId: anchor }
                : { ...entry, status: "stale", staleReason: "conflict", sticky: true };
            });
          currentId = nextCurrent(entries, remaining, currentId);
          entries = remaining;
          outcomes = { ...outcomes };
          for (const id of meta.ids) outcomes[id] = meta.outcome;
          // Every resolution closes history and carries a step, so it is exactly one new event.
          done = [
            ...done,
            { depth: undoDepth(oldState) + 1, before, after: { entries, currentId, outcomes } },
          ];
        }
        if (meta?.type === "forget") {
          done = [];
          undone = [];
        }
        if (meta?.type === "history") {
          const record = meta.undo ? done.at(-1) : undone.at(-1);
          if (meta.undo && record && record.depth > meta.depth) {
            done = done.slice(0, -1);
            undone = [...undone, record];
            ({ entries, currentId, outcomes } = record.before);
            restored = "undo";
          } else if (!meta.undo && record && record.depth === meta.depth) {
            undone = undone.slice(0, -1);
            done = [...done, record];
            ({ entries, currentId, outcomes } = record.after);
            restored = "redo";
          }
        }
        entries = entries.map((entry) => refresh(entry, newState.doc));
        // A refusal holds until the note or the review changes; stepping through keeps it.
        const tooLarge =
          meta?.type === "refuse"
            ? meta.ids
            : meta?.type === "select" && !tr.docChanged
              ? value.tooLarge
              : [];
        return {
          entries,
          currentId,
          outcomes,
          decorations: buildDecorations(newState.doc, entries, currentId),
          done,
          undone,
          restored,
          tooLarge,
        };
      },
    },
    // Undo and redo only move the document. When one crosses a review action, put the review
    // state from that moment back too.
    appendTransaction(transactions, oldState, newState) {
      const state = pendingEditsKey.getState(newState);
      if (!state || (state.done.length === 0 && state.undone.length === 0)) return null;
      const before = undoDepth(oldState);
      const after = undoDepth(newState);
      let meta: Meta | null = null;
      if (transactions.some(isHistoryTransaction)) {
        if (after !== before) meta = { type: "history", undo: after < before, depth: after };
      } else if (after < before) {
        // Past its depth limit the history drops its oldest events, so the depths recorded here
        // no longer line up. Undo then restores only the text.
        meta = { type: "forget" };
      }
      return meta && newState.tr.setMeta(pendingEditsKey, meta).setMeta("addToHistory", false);
    },
    props: {
      decorations: (state) => pendingEditsKey.getState(state)?.decorations,
      // BlockNote gives the view its own scroll margin, which a plugin cannot raise. While the
      // review bar covers the bottom of the note, scroll the caret clear of it here instead.
      handleScrollToSelection(view) {
        if (bottomInset <= 0) return false;
        const scroller = scrollParent(view.dom);
        if (!scroller) return false;
        const caret = view.coordsAtPos(view.state.selection.head);
        const limit = scroller.getBoundingClientRect().bottom - bottomInset;
        if (caret.bottom <= limit) return false;
        scroller.scrollTop += caret.bottom - limit;
        return true;
      },
    },
    view: () => ({
      update(view, previous) {
        const next = pendingEditsKey.getState(view.state);
        if (!next || next === pendingEditsKey.getState(previous)) return;
        if (next.restored)
          announcement = `${next.restored === "undo" ? "Suggestion restored." : "Redone."} ${position()}`;
        publish(next);
      },
    }),
  });

  function publish(state: PluginState) {
    const outcomes = Object.values(state.outcomes);
    store.setState({
      proposalKey,
      noteId,
      accepted: outcomes.filter((outcome) => outcome === "accepted").length,
      rejected: outcomes.filter((outcome) => outcome === "rejected").length,
      changes: state.entries.map(({ id, op, blockId, status, staleReason }) => ({
        id,
        op,
        blockId,
        status,
        staleReason,
      })),
      currentId: state.currentId,
      tooLarge: state.tooLarge,
      announcement,
    });
  }

  function currentState(): PluginState | undefined {
    return pendingEditsKey.getState(editor.prosemirrorState);
  }

  function currentEntry() {
    const state = currentState();
    return state?.entries.find((entry) => entry.id === state.currentId) ?? null;
  }

  /** "Change 2 of 3, insert", read after a step or a resolution. */
  function position() {
    const state = currentState();
    const entries = state?.entries ?? [];
    const index = entries.findIndex((entry) => entry.id === state?.currentId);
    const entry = entries[index];
    if (!entry) return "No changes left.";
    const stale = entry.status === "stale" ? ", out of date" : "";
    return `Change ${index + 1} of ${entries.length}, ${kindWord[entry.op]}${stale}.`;
  }

  function announce(text: string) {
    announcement = text;
    const state = currentState();
    if (state) publish(state);
  }

  /** Bring the current change into view; scroll margins in CSS keep it clear of the dock. */
  function reveal() {
    const id = currentState()?.currentId;
    const dom = editor.prosemirrorView?.dom;
    if (!id || !dom) return;
    const parts = dom.querySelectorAll(`[data-pending-change="${CSS.escape(id)}"]`);
    parts[parts.length - 1]?.scrollIntoView({ block: "nearest" });
    parts[0]?.scrollIntoView({ block: "nearest" });
  }

  /**
   * Replace any open proposal. `moved` says the open note is not the saved revision the proposal
   * was written against: its changes are then shown as out of date and can only be rejected.
   * Otherwise each change is checked against the note as it is now.
   */
  function propose(proposal: PendingProposal, context: { noteId: string; moved: boolean }) {
    noteId = proposal.noteId;
    proposalKey = proposal.key;
    announcement = "";
    const doc = editor.prosemirrorState.doc;
    const revisionMoved =
      context.moved || proposal.noteId.toLowerCase() !== context.noteId.toLowerCase();
    const seen = new Set<string>();
    const entries: Array<{ entry: Entry; order: number }> = [];
    for (const op of proposal.operations) {
      const id = noteEditChangeId(op);
      const blockId = noteEditTarget(op);
      if (seen.has(id)) continue; // One change per target and operation.
      seen.add(id);
      const target = blockId === null ? null : findBlock(doc, blockId);
      let blocks: Block[] = [];
      let previewHTML = "";
      let unreadable = false;
      if (op.op !== "delete") {
        try {
          const parse = (value: string) => editor.tryParseMarkdownToBlocks(value) as Block[];
          const original =
            op.op === "replace" ? (editor.getBlock(op.blockId) as Block | undefined) : undefined;
          blocks =
            original?.type === "table"
              ? parseTableEdit(original, op.markdown, parse)
              : parse(op.markdown);
          // Text that could not be saved as note content is never offered for acceptance.
          if (
            !blockNoteDocumentSchema.safeParse({ format: "blocknote", schemaVersion: 1, blocks })
              .success
          )
            blocks = [];
          // A replacement keeps the target's nested blocks unless it brings its own, and the
          // preview shows the kept blocks too: it is exactly what Accept saves.
          const [first, ...rest] = blocks;
          if (op.op === "replace" && first && first.children.length === 0 && target)
            blocks = [
              { ...first, children: (editor.getBlock(op.blockId)?.children ?? []) as Block[] },
              ...rest,
            ];
          previewHTML = blocks.length ? editor.blocksToHTMLLossy(blocks) : "";
        } catch {
          blocks = [];
        }
        unreadable = blocks.length === 0;
      }
      const sticky = revisionMoved || unreadable;
      const entry: Entry = {
        id,
        op: op.op,
        blockId,
        status: sticky ? "stale" : "pending",
        staleReason: revisionMoved ? "revision" : unreadable ? "unreadable" : null,
        blocks,
        previewHTML,
        snapshot: op.op === "replace" || op.op === "delete" ? (target?.node ?? null) : null,
        sticky,
      };
      // Review and apply in document order. Text inserted after a block follows that block's
      // replacement and precedes its removal, so accepting in order, or all at once, keeps both.
      const order =
        (target?.pos ?? (op.op === "insertAfter" && blockId === null ? 0 : doc.content.size)) * 3;
      entries.push({
        entry: refresh(entry, doc),
        order:
          order + (op.op === "insertAfter" ? 1 : op.op === "delete" || op.op === "append" ? 2 : 0),
      });
    }
    entries.sort((a, b) => a.order - b.order);
    editor.transact((tr) =>
      tr.setMeta(pendingEditsKey, { type: "propose", entries: entries.map(({ entry }) => entry) }),
    );
  }

  /**
   * Apply pending changes in one transaction, so a single undo reverts all of them. A result the
   * note could not save, such as more blocks than a note may hold, is dropped whole: the changes
   * stay pending and the refusal is shown instead.
   */
  function apply(ids: string[]) {
    const state = currentState();
    if (!state || !editor.isEditable) return [];
    const wanted = new Set(ids);
    const entries = state.entries.filter(
      (entry) => wanted.has(entry.id) && entry.status === "pending",
    );
    if (entries.length === 0) return [];
    // Within one call, a replaced block's later insertAfter follows the replacement.
    const reanchor = new Map<string, string>();
    const applied: string[] = [];
    try {
      transactAccept(entries, reanchor, applied);
    } catch (error) {
      if (error !== unsavable) throw error;
      editor.transact((tr) =>
        tr.setMeta(pendingEditsKey, { type: "refuse", ids: entries.map((entry) => entry.id) }),
      );
      announce("Not accepted: the note would be too large to save.");
      return [];
    }
    sealHistory();
    return applied;
  }

  /** Throws `unsavable`, which drops the transaction, when the result would not save. */
  function transactAccept(entries: Entry[], reanchor: Map<string, string>, applied: string[]) {
    editor.transact((tr) => {
      closeHistory(tr);
      for (const entry of entries) {
        const anchor = entry.blockId && (reanchor.get(entry.blockId) ?? entry.blockId);
        if (entry.op === "replace" && anchor) {
          if (!findBlock(tr.doc, anchor)) continue;
          // The first new block takes over the target's id, so citations anchored to it survive.
          // replaceBlocks walks the pre-change document and deletes by position, so the reused
          // id never collides with the block it replaces.
          // The proposal already holds the nested blocks to save: the target's own when the
          // suggestion brings none, otherwise the suggestion's, which rewrite them.
          const [first, ...rest] = entry.blocks;
          const { insertedBlocks } = editor.replaceBlocks(
            [anchor],
            [{ ...first, id: anchor }, ...rest],
          );
          const last = insertedBlocks[insertedBlocks.length - 1];
          if (last) reanchor.set(anchor, last.id);
        } else if (entry.op === "insertAfter") {
          if (anchor) {
            if (!findBlock(tr.doc, anchor)) continue;
            editor.insertBlocks(entry.blocks, anchor, "after");
          } else editor.insertBlocks(entry.blocks, editor.document[0].id, "before");
        } else if (entry.op === "append") {
          const { before } = endOfNote(tr.doc);
          const last = editor.document.at(-1);
          if (before) editor.insertBlocks(entry.blocks, before, "before");
          else if (last) editor.insertBlocks(entry.blocks, last.id, "after");
          else continue;
        } else if (entry.op === "delete" && anchor) {
          if (!findBlock(tr.doc, anchor)) continue;
          editor.removeBlocks([anchor]);
        }
        applied.push(entry.id);
      }
      if (applied.length === 0) return;
      // The same check the editor applies before a note can save; inside the transaction the
      // document is the accepted result.
      if (
        !blockNoteDocumentSchema.safeParse({
          format: "blocknote",
          schemaVersion: 1,
          blocks: editor.document,
        }).success
      )
        throw unsavable;
      tr.setMeta(pendingEditsKey, {
        type: "resolve",
        ids: applied,
        outcome: "accepted",
        reanchor,
      });
    });
  }

  /** Typing straight after an action starts a new undo step instead of joining the action's. */
  function sealHistory() {
    editor.transact((tr) => closeHistory(tr));
  }

  /**
   * Drop changes without touching the text, as its own undo event. A same-value attribute step
   * changes nothing a save can see, but gives the history something to undo.
   */
  function dismiss(ids: string[]) {
    const entries = currentState()?.entries ?? [];
    const blockIds = ids.map((id) => entries.find((entry) => entry.id === id)?.blockId);
    editor.transact((tr) => {
      const anchor = blockIds
        .map((blockId) => (blockId ? findBlock(tr.doc, blockId) : null))
        .find(Boolean);
      let pos = anchor?.pos ?? null;
      if (pos === null)
        tr.doc.descendants((node, nodePos) => {
          if (pos !== null) return false;
          if (typeof node.attrs.id === "string") pos = nodePos;
          return pos === null;
        });
      closeHistory(tr);
      if (pos !== null) tr.setNodeAttribute(pos, "id", tr.doc.nodeAt(pos)?.attrs.id);
      tr.setMeta(pendingEditsKey, { type: "resolve", ids, outcome: "rejected" });
    });
    sealHistory();
  }

  function select(id: string) {
    editor.transact((tr) => tr.setMeta(pendingEditsKey, { type: "select", id }));
    announce(position());
    reveal();
  }

  /** Move to the previous or next change, wrapping at either end. */
  function step(delta: 1 | -1) {
    const state = currentState();
    const entries = state?.entries ?? [];
    if (entries.length === 0) return false;
    const index = Math.max(
      0,
      entries.findIndex((entry) => entry.id === state?.currentId),
    );
    select(entries[(index + delta + entries.length) % entries.length].id);
    return true;
  }

  /** Accept the current change; review moves on to the next one. */
  function accept() {
    const entry = currentEntry();
    if (!entry) return false;
    if (entry.status !== "pending") {
      announce("This change is out of date and cannot be accepted. Reject it instead.");
      return true;
    }
    if (apply([entry.id]).length === 0) return true;
    announce(`Accepted. ${position()}`);
    reveal();
    return true;
  }

  /** Reject the current change; review moves on to the next one. */
  function reject() {
    const entry = currentEntry();
    if (!entry) return false;
    dismiss([entry.id]);
    announce(`Rejected. ${position()}`);
    reveal();
    return true;
  }

  function acceptAll() {
    const applied = apply(currentState()?.entries.map((entry) => entry.id) ?? []);
    if (applied.length === 0) return;
    const count = applied.length === 1 ? "1 change" : `${applied.length} changes`;
    announce(`Accepted ${count}. ${position()}`);
  }

  function rejectAll() {
    const ids = currentState()?.entries.map((entry) => entry.id) ?? [];
    if (ids.length === 0) return;
    dismiss(ids);
    announce(`Rejected all changes. ${position()}`);
  }

  /** Keep the caret this many pixels above the bottom of the scroll area; 0 restores the default. */
  function setBottomInset(pixels: number) {
    bottomInset = Math.max(0, Math.ceil(pixels));
    // A proposal can arrive below the fold or while a full chat hides the editor.
    if (editor.prosemirrorView?.dom.checkVisibility()) reveal();
  }

  function run(action: ReviewAction) {
    if (action === "previous") return step(-1);
    if (action === "next") return step(1);
    return action === "accept" ? accept() : reject();
  }

  const keys = reviewShortcutHints();
  return {
    key: "atlasPendingEdits",
    store,
    prosemirrorPlugins: [plugin],
    // Each returns false without a change, so the keys keep their default meaning elsewhere.
    keyboardShortcuts: {
      [keys.previous.keymap]: () => run("previous"),
      [keys.next.keymap]: () => run("next"),
      [keys.accept.keymap]: () => run("accept"),
      [keys.reject.keymap]: () => run("reject"),
    },
    propose,
    run,
    acceptAll,
    rejectAll,
    setBottomInset,
  } as const;
});
