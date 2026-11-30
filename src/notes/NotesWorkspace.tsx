import {
  type ReactNode,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Menu } from "@base-ui/react/menu";
import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import { Button } from "@/components/ui/button";
import { NotePencilIcon } from "@phosphor-icons/react/dist/csr/NotePencil";
import { ChatCircleIcon } from "@phosphor-icons/react/dist/csr/ChatCircle";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  noteContentSchema,
  type CreateNote,
  type NoteSummary,
  type OrganizerOriginal,
} from "../../shared/notes";
import type { DraftGeneration } from "../../shared/organize";
import { SignInLink } from "@/auth/SignInLink";
import { MarkdownPreview } from "./MarkdownPreview";
import { NoteContentView } from "./NoteContentView";
import { markNoteSelection } from "./note-text-drag";
import { ChatWorkspace } from "./ChatWorkspace";
import type { ConversationClient } from "./conversation-store";
import { NoteSearchWorkspace } from "./NoteSearchWorkspace";
import type { NoteSearchClient } from "./note-search-store";
import { OpenedSourcePanel } from "./OpenedSourcePanel";
import { OrganizeWorkspace } from "./OrganizeWorkspace";
import type { OrganizeClient } from "./organize-store";
import { toSummary, type NoteSnapshot, type NotesStore } from "./notes-store";
import {
  classifyFailure,
  hasUnsavedChanges,
  sameContent,
  emptyNoteDocument,
  statusMessage,
  type RequestFailure,
} from "./editor-state";
import {
  buildInternalNoteHref,
  formatNoteAuthorship,
  formatNoteTimestamp,
  getNoteAuthorship,
  parseInternalNoteHref,
  resolveNoteSources,
} from "./note-metadata";
import {
  resolveDeletedSource,
  resolveSourceInNote,
  resolveUnavailableSource,
  type SourceTarget,
} from "./source-location";

type Draft = CreateNote;
type Selection =
  | { kind: "new" }
  | { kind: "read"; id: string; sourceTarget?: SourceTarget; linkedSource?: boolean }
  | { kind: "replace"; snapshot: NoteSnapshot };
type ReadFailure = {
  id: string;
  compare: boolean;
  kind: RequestFailure;
  sourceTarget?: SourceTarget;
  linkedSource?: boolean;
};
type CopyLinkNotice = { noteId: string; message: string };
type SaveState = "idle" | "saving" | RequestFailure;
const BlockNoteEditor = lazy(() =>
  import("./BlockNoteEditor").then((module) => ({ default: module.BlockNoteEditor })),
);

const desktopQuery = "(min-width: 1024px)";

function subscribeDesktop(onChange: () => void) {
  const query = window.matchMedia(desktopQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function isDesktop() {
  return window.matchMedia(desktopQuery).matches;
}

function replaceNotePath(noteId?: string) {
  if (typeof window === "undefined") return;
  const path = noteId ? buildInternalNoteHref(noteId) : "/";
  if (window.location.pathname !== path) {
    window.history.replaceState(null, "", path);
  }
}

const NoteList = memo(function NoteList({
  notes,
  selectedId,
  disabled,
  blocked,
  onSelect,
}: {
  notes: NoteSummary[];
  selectedId?: string;
  disabled: boolean;
  blocked: boolean;
  onSelect: (noteId: string) => void;
}) {
  return (
    <nav aria-label="Notes" className="workspace-note-list">
      <h2>Your notes</h2>
      {notes.length === 0 ? (
        <p>
          {blocked
            ? "Restore access to load your notes."
            : "No notes yet. Create a new note to get started."}
        </p>
      ) : (
        <ul>
          {notes.map((note) => (
            // A grid item stretches, so the button keeps its full column width.
            <li key={note.id} className="note-list-item grid">
              <Button
                variant={selectedId === note.id ? "secondary" : "ghost"}
                aria-current={selectedId === note.id ? "true" : undefined}
                disabled={disabled}
                className="note-list-button"
                onClick={() => onSelect(note.id)}
              >
                {note.title || "Untitled note"}
              </Button>
              <div className="note-list-meta">
                <span data-authorship={getNoteAuthorship(note)}>{formatNoteAuthorship(note)}</span>
                <span aria-hidden="true">·</span>
                <time dateTime={note.updatedAt}>{formatNoteTimestamp(note.updatedAt)}</time>
              </div>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
});

export function NotesWorkspace({
  store,
  account,
  organizer,
  search,
  conversations,
  example = false,
  requestsEnabled = true,
}: {
  store: NotesStore;
  account?: ReactNode;
  organizer?: OrganizeClient;
  search?: NoteSearchClient;
  conversations?: ConversationClient;
  example?: boolean;
  requestsEnabled?: boolean;
}) {
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | RequestFailure>("loading");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [editorMode, setEditorMode] = useState<"loading" | "rich" | "source">("loading");
  const [editorValid, setEditorValid] = useState(true);
  const [saved, setSaved] = useState<NoteSnapshot | null>(null);
  const [pendingCreation, setPendingCreation] = useState<{ key: string; input: CreateNote } | null>(
    null,
  );
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [readFailure, setReadFailure] = useState<ReadFailure | null>(null);
  const [comparison, setComparison] = useState<NoteSnapshot | null>(null);
  const [pending, setPending] = useState<Selection | null>(null);
  const [savingSnapshot, setSavingSnapshot] = useState<Draft | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [writesForbidden, setWritesForbidden] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailure, setDeleteFailure] = useState<RequestFailure | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [activeSourceTarget, setActiveSourceTarget] = useState<SourceTarget | null>(null);
  const [unavailableSourceTarget, setUnavailableSourceTarget] = useState<SourceTarget | null>(null);
  const [unavailableLinkNotice, setUnavailableLinkNotice] = useState<string | null>(null);
  const [copyLinkNotice, setCopyLinkNotice] = useState<CopyLinkNotice | null>(null);
  const [originalInspectOpen, setOriginalInspectOpen] = useState(false);
  const [originalInspect, setOriginalInspect] = useState<{
    noteId: string;
    original?: OrganizerOriginal;
    generation?: DraftGeneration;
  } | null>(null);
  const [originalLoading, setOriginalLoading] = useState(false);
  const [originalError, setOriginalError] = useState<string | null>(null);
  const [searchResetToken, setSearchResetToken] = useState(0);
  const desktop = useSyncExternalStore(subscribeDesktop, isDesktop);
  const [chatVisibility, setChatOpen] = useState<boolean | null>(null);
  const chatOpen = chatVisibility ?? desktop;
  const chatLauncherRef = useRef<HTMLButtonElement>(null);
  const [chatPresentation, setChatPresentation] = useState<"sidebar" | "fullscreen">("sidebar");
  const canShowChat =
    !example &&
    conversations &&
    (loadState === "ready" || loadState === "unauthenticated" || draft !== null);
  const presentation = desktop ? chatPresentation : "fullscreen";

  function closeChat() {
    setChatOpen(false);
    requestAnimationFrame(() => chatLauncherRef.current?.focus());
  }

  function preferNotesOnNarrowScreen(event: { target: EventTarget | null }) {
    if (
      desktop &&
      chatVisibility === true &&
      event.target instanceof Element &&
      event.target.closest(".workspace-content, .workspace-sidebar, .workspace-header")
    ) {
      setChatOpen(null);
    }
  }

  const workspaceRef = useRef<HTMLElement>(null);
  const busyRef = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const newNoteRef = useRef<HTMLButtonElement>(null);
  const signInRef = useRef<HTMLAnchorElement>(null);
  const compareRef = useRef<HTMLButtonElement>(null);
  const deleteRefreshRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const noteActionsRef = useRef<HTMLButtonElement>(null);
  const unavailableLinkRef = useRef<HTMLElement>(null);
  const pendingSummaryReads = useRef(new Map<string, Promise<NoteSummary | null>>());
  const privateCacheEpoch = useRef(0);
  const originalRequestId = useRef(0);
  const savedNoteIdRef = useRef<string | null>(null);
  useEffect(() => {
    savedNoteIdRef.current = saved?.note.id ?? null;
  }, [saved?.note.id]);
  const dirty = useMemo(
    () => !editorValid || hasUnsavedChanges(draft, saved?.note ?? null),
    [draft, saved, editorValid],
  );
  const valid = useMemo(() => {
    if (!editorValid || draft === null) return false;
    // A block document enters the draft only after blockNoteDocumentSchema accepted it: the
    // server note, emptyNoteDocument, or the rich editor, which reports validity for every
    // changed document and publishes only valid ones. Its reported validity is enough here.
    if (typeof draft.content !== "string")
      return noteContentSchema.shape.title.safeParse(draft.title).success;
    return noteContentSchema.safeParse({ title: draft.title, content: draft.content }).success;
  }, [draft, editorValid]);
  const busy =
    !requestsEnabled || saveState === "saving" || openingId !== null || refreshing || deleting;
  const loadFailureKind =
    loadState === "unauthenticated" || loadState === "unavailable" ? loadState : null;
  const recoveryKind =
    loadFailureKind ??
    readFailure?.kind ??
    deleteFailure ??
    (saveState !== "idle" && saveState !== "saving"
      ? saveState
      : loadState !== "loading" && loadState !== "ready"
        ? loadState
        : null);
  const blocked =
    !requestsEnabled || recoveryKind === "unauthenticated" || recoveryKind === "unavailable";

  const writeBlocked = blocked || writesForbidden || loadState === "forbidden";
  const deleteBlocked =
    loadState !== "ready" ||
    saveState === "conflict" ||
    saveState === "missing" ||
    deleteFailure === "conflict" ||
    deleteFailure === "failed";

  const resolvedSource = useMemo(() => {
    if (unavailableSourceTarget) {
      return unavailableSourceTarget.deleted
        ? resolveDeletedSource(unavailableSourceTarget)
        : resolveUnavailableSource(unavailableSourceTarget);
    }
    if (!activeSourceTarget) return null;
    if (activeSourceTarget.deleted) return resolveDeletedSource(activeSourceTarget);
    if (!saved || saved.note.id !== activeSourceTarget.source.noteId) return null;
    return resolveSourceInNote(activeSourceTarget, saved);
  }, [activeSourceTarget, unavailableSourceTarget, saved]);

  const clearPrivateCache = useCallback(() => {
    privateCacheEpoch.current += 1;
    pendingSummaryReads.current.clear();
    setNotes([]);
    setSaved(null);
    setComparison(null);
    setActiveSourceTarget(null);
    setUnavailableSourceTarget(null);
    setUnavailableLinkNotice(null);
    setCopyLinkNotice(null);
    originalRequestId.current += 1;
    setOriginalInspectOpen(false);
    setOriginalInspect(null);
    setOriginalLoading(false);
    setOriginalError(null);
    setSearchResetToken((value) => value + 1);
  }, []);

  const handleSearchUnauthenticated = useCallback(() => {
    setLoadState("unauthenticated");
    clearPrivateCache();
  }, [clearPrivateCache]);

  /** The request state every selection change clears. Paths that keep a part say so. */
  const resetSelectionState = useCallback(
    ({ creation = true, deletion = true }: { creation?: boolean; deletion?: boolean } = {}) => {
      setSaveState("idle");
      setReadFailure(null);
      setComparison(null);
      setUnavailableLinkNotice(null);
      setCopyLinkNotice(null);
      originalRequestId.current += 1;
      setOriginalInspectOpen(false);
      setOriginalInspect(null);
      setOriginalLoading(false);
      setOriginalError(null);
      if (creation) setPendingCreation(null);
      if (deletion) {
        setDeleteFailure(null);
        setDeleteNotice(null);
        setDeleteOpen(false);
      }
    },
    [],
  );

  const applySnapshot = useCallback(
    (snapshot: NoteSnapshot) => {
      setEditorKey((key) => key + 1);
      setEditorMode("loading");
      setEditorValid(true);
      setDraft({
        title: snapshot.note.title,
        content: snapshot.note.content,
        createdAt: snapshot.note.createdAt,
      });
      setNotes((current) => {
        const summary = toSummary(snapshot.note);
        return current.some((note) => note.id === summary.id)
          ? current.map((note) => (note.id === summary.id ? summary : note))
          : [summary, ...current];
      });
      setSaved(snapshot);
      replaceNotePath(snapshot.note.id);
      resetSelectionState();
    },
    [resetSelectionState],
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      let list: NoteSummary[];
      try {
        list = await store.list();
      } catch (error) {
        if (active) {
          const kind = classifyFailure(error);
          setLoadState(kind);
          if (kind === "unauthenticated") clearPrivateCache();
        }
        return;
      }
      if (!active) return;
      setNotes(list);
      setLoadState("ready");
      const requestedId =
        typeof window === "undefined" ? null : parseInternalNoteHref(window.location.pathname);
      const id = requestedId ?? list[0]?.id;
      if (!id) return;
      busyRef.current = true;
      setOpeningId(id);
      try {
        const snapshot = await store.read(id);
        if (active) applySnapshot(snapshot);
      } catch (error) {
        if (active) {
          const kind = classifyFailure(error);
          if (kind === "unauthenticated") clearPrivateCache();
          if (kind === "missing") {
            setNotes((current) =>
              current.some((note) => note.id === id)
                ? current.filter((note) => note.id !== id)
                : current,
            );
            if (requestedId) {
              setUnavailableLinkNotice(
                "This source note is unavailable. It may have been deleted or belongs to another account.",
              );
              return;
            }
          }
          setReadFailure({ id, compare: false, kind, linkedSource: Boolean(requestedId) });
        }
      } finally {
        if (active) {
          busyRef.current = false;
          setOpeningId(null);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [store, loadAttempt, applySnapshot, clearPrivateCache]);

  useEffect(() => {
    if (!dirty && saveState !== "saving" && pendingCreation === null) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, saveState, pendingCreation]);

  useEffect(() => {
    const target =
      deleteNotice !== null
        ? newNoteRef.current
        : deleteFailure === "conflict"
          ? compareRef.current
          : deleteFailure === "missing"
            ? titleRef.current
            : deleteFailure === "unauthenticated"
              ? signInRef.current
              : deleteFailure === "failed"
                ? deleteRefreshRef.current
                : deleteFailure === "forbidden" || deleteFailure === "unavailable"
                  ? titleRef.current
                  : null;
    if (!target) return;
    const frame = requestAnimationFrame(() => target.focus());
    return () => cancelAnimationFrame(frame);
  }, [deleteFailure, deleteNotice]);

  useEffect(() => {
    if (!unavailableLinkNotice) return;
    const frame = requestAnimationFrame(() => unavailableLinkRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [unavailableLinkNotice]);

  async function openNote(
    id: string,
    compare = false,
    sourceTarget?: SourceTarget,
    linkedSource = false,
  ) {
    if (!requestsEnabled || busyRef.current) return;
    busyRef.current = true;
    setOpeningId(id);
    setReadFailure(null);
    setDeleteNotice(null);
    setUnavailableLinkNotice(null);
    setCopyLinkNotice(null);
    if (sourceTarget) {
      setActiveSourceTarget(null);
      setUnavailableSourceTarget(null);
    }
    try {
      const snapshot = await store.read(id);
      if (compare) setComparison(snapshot);
      else {
        setUnavailableSourceTarget(null);
        setActiveSourceTarget(sourceTarget ?? null);
        applySnapshot(snapshot);
        if (!sourceTarget) requestAnimationFrame(() => titleRef.current?.focus());
      }
    } catch (error) {
      const kind = classifyFailure(error);
      if (kind === "unauthenticated") clearPrivateCache();
      if (kind === "missing") {
        setNotes((current) => current.filter((note) => note.id !== id));
        if (linkedSource) {
          setUnavailableLinkNotice(
            "This source note is unavailable. It may have been deleted or belongs to another account.",
          );
          return;
        }
        setReadFailure({ id, compare, kind, sourceTarget, linkedSource });
        if (sourceTarget) {
          setActiveSourceTarget(null);
          setUnavailableSourceTarget(sourceTarget);
        }
        return;
      }
      setReadFailure({ id, compare, kind, sourceTarget, linkedSource });
    } finally {
      busyRef.current = false;
      setOpeningId(null);
    }
  }

  const save = useCallback(async (): Promise<NoteSnapshot | undefined> => {
    if (
      !draft ||
      !valid ||
      busyRef.current ||
      writeBlocked ||
      deleteFailure !== null ||
      saveState === "creation-conflict" ||
      saveState === "conflict" ||
      saveState === "missing"
    )
      return;
    if (saved && !dirty) return saved;
    const snapshot = { ...draft };
    busyRef.current = true;
    setSaveState("saving");
    setSavingSnapshot(snapshot);
    setReadFailure(null);
    setDeleteNotice(null);
    let savedId = saved?.note.id;
    try {
      let result: NoteSnapshot;
      if (saved) {
        result = await store.update(
          saved.note.id,
          { title: snapshot.title, content: snapshot.content },
          saved.etag,
        );
      } else {
        const creation = pendingCreation ?? { key: crypto.randomUUID(), input: snapshot };
        setPendingCreation(creation);
        result = await store.create(creation.input, creation.key);
        // Keep the recovered identity even if saving the newer edits subsequently fails.
        savedId = result.note.id;
        setSaved(result);
        setNotes((current) => [
          toSummary(result.note),
          ...current.filter((note) => note.id !== result.note.id),
        ]);
        setPendingCreation(null);
        if (!sameContent(snapshot, creation.input)) {
          result = await store.update(
            result.note.id,
            { title: snapshot.title, content: snapshot.content },
            result.etag,
          );
        }
      }
      setNotes((current) => [
        toSummary(result.note),
        ...current.filter((note) => note.id !== result.note.id),
      ]);
      setSaved(result);
      replaceNotePath(result.note.id);
      // Advance the identity/ETag, but acknowledge only the submitted text, not newer edits.
      setDraft((current) => (current ? { ...current, createdAt: result.note.createdAt } : current));
      setSaveState("idle");
      setDeleteFailure(null);
      setDeleteNotice(null);
      return result;
    } catch (error) {
      const kind = classifyFailure(error);
      setSaveState(kind);
      if (kind === "forbidden") setWritesForbidden(true);
      if (kind === "missing" && savedId)
        setNotes((current) => current.filter((note) => note.id !== savedId));
      if (kind === "unauthenticated") clearPrivateCache();
    } finally {
      busyRef.current = false;
      setSavingSnapshot(null);
    }
  }, [
    draft,
    pendingCreation,
    dirty,
    valid,
    saved,
    saveState,
    store,
    writeBlocked,
    deleteFailure,
    clearPrivateCache,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      if (
        !pending &&
        !deleteOpen &&
        !workspaceRef.current?.querySelector(".ai-draft-panel") &&
        !(event.target instanceof Element && event.target.closest(".chat-workspace"))
      )
        void save();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [save, pending, deleteOpen]);

  function select(selection: Selection) {
    if (!requestsEnabled) return;
    setPending(null);
    if (selection.kind === "read") {
      void openNote(selection.id, false, selection.sourceTarget, selection.linkedSource ?? false);
      return;
    }
    setUnavailableSourceTarget(null);
    setUnavailableLinkNotice(null);
    if (selection.kind === "replace") {
      applySnapshot(selection.snapshot);
    } else {
      replaceNotePath();
      setActiveSourceTarget(null);
      setEditorKey((key) => key + 1);
      setEditorMode("loading");
      setEditorValid(true);
      setDraft({ title: "", content: emptyNoteDocument(), createdAt: new Date().toISOString() });
      setSaved(null);
      resetSelectionState();
    }
    requestAnimationFrame(() => titleRef.current?.focus());
  }

  function requestSelection(selection: Selection) {
    if (
      busyRef.current ||
      blocked ||
      (selection.kind === "read" &&
        selection.id === saved?.note.id &&
        selection.sourceTarget === undefined)
    )
      return;
    if (dirty || pendingCreation !== null) setPending(selection);
    else select(selection);
  }

  const selectNoteRef = useRef<(noteId: string) => void>(() => {});
  const selectNote = useCallback((noteId: string) => selectNoteRef.current(noteId), []);
  useEffect(() => {
    selectNoteRef.current = (noteId) => requestSelection({ kind: "read", id: noteId });
  });

  function requestOpenLinkedNote(targetId: string) {
    if (!requestsEnabled || busyRef.current || blocked) return;
    const normalizedId = targetId.toLowerCase();
    const owned = notes.find((note) => note.id.toLowerCase() === normalizedId);
    if (owned) {
      if (owned.id === saved?.note.id) {
        setUnavailableLinkNotice(null);
        requestAnimationFrame(() => titleRef.current?.focus());
        return;
      }
      requestSelection({ kind: "read", id: owned.id, linkedSource: true });
      return;
    }
    if (dirty || pendingCreation !== null) {
      requestSelection({ kind: "read", id: normalizedId, linkedSource: true });
      return;
    }
    void openNote(normalizedId, false, undefined, true);
  }

  function requestOpenSource(target: SourceTarget) {
    if (!requestsEnabled || busyRef.current || blocked) return;
    if (target.deleted) {
      setActiveSourceTarget(null);
      setUnavailableSourceTarget(target);
      return;
    }
    requestSelection({
      kind: "read",
      id: target.source.noteId,
      sourceTarget: target,
    });
  }

  const loadNoteSummary = useCallback(
    async (noteId: string): Promise<NoteSummary | null> => {
      if (!requestsEnabled) return null;
      const pending = pendingSummaryReads.current.get(noteId);
      if (pending) return pending;

      const epoch = privateCacheEpoch.current;
      const request = (async () => {
        try {
          const snapshot = await store.read(noteId);
          if (epoch !== privateCacheEpoch.current) return null;
          const summary = toSummary(snapshot.note);
          setNotes((current) =>
            current.some((note) => note.id === summary.id)
              ? current.map((note) => (note.id === summary.id ? summary : note))
              : [summary, ...current],
          );
          return summary;
        } catch (error) {
          if (epoch !== privateCacheEpoch.current) return null;
          const kind = classifyFailure(error);
          if (kind === "unauthenticated") handleSearchUnauthenticated();
          if (kind === "missing") {
            setNotes((current) =>
              current.some((note) => note.id === noteId)
                ? current.filter((note) => note.id !== noteId)
                : current,
            );
          }
          return null;
        } finally {
          if (epoch === privateCacheEpoch.current) {
            pendingSummaryReads.current.delete(noteId);
          }
        }
      })();

      pendingSummaryReads.current.set(noteId, request);
      return request;
    },
    [handleSearchUnauthenticated, requestsEnabled, store],
  );

  async function refreshNotes() {
    if (!requestsEnabled || busyRef.current) return;
    busyRef.current = true;
    setRefreshing(true);
    try {
      const list = await store.list();
      setNotes(list);
      setLoadState("ready");
      setDeleteNotice(null);
      const deleteWasUnconfirmed = deleteFailure === "failed";
      if (saved && !list.some((note) => note.id === saved.note.id)) {
        setSaveState("missing");
        setDeleteFailure(null);
        requestAnimationFrame(() => titleRef.current?.focus());
      } else if (deleteWasUnconfirmed) {
        setDeleteFailure(null);
        requestAnimationFrame(() => noteActionsRef.current?.focus());
      }
    } catch (error) {
      const kind = classifyFailure(error);
      setLoadState(kind);
      if (kind === "unauthenticated") clearPrivateCache();
    } finally {
      busyRef.current = false;
      setRefreshing(false);
    }
  }

  function keepAsNew() {
    if (!draft) return;
    setSaved(null);
    replaceNotePath();
    setActiveSourceTarget(null);
    setUnavailableSourceTarget(null);
    resetSelectionState();
    setDraft({ ...draft, createdAt: new Date().toISOString() });
    requestAnimationFrame(() => titleRef.current?.focus());
  }

  function removeSelection(remaining: NoteSummary[], removedId: string) {
    setNotes(remaining);
    setDraft(null);
    setSaved(null);
    if (activeSourceTarget?.source.noteId === removedId) {
      setActiveSourceTarget(null);
    }
    // deleteNote already cleared the delete fields; the empty state below sets its notice.
    resetSelectionState({ deletion: false });
    const removedIndex = notes.findIndex((note) => note.id === removedId);
    const next = remaining[removedIndex] ?? remaining[removedIndex - 1] ?? null;
    if (next) return next.id;
    replaceNotePath();
    setDeleteNotice("Note deleted. No notes left.");
    return null;
  }

  async function deleteNote() {
    if (!saved || busyRef.current || writeBlocked || deleteBlocked) return;
    const snapshot = saved;
    // A pending creation cannot coexist with a saved note, so it is left untouched.
    resetSelectionState({ creation: false });
    busyRef.current = true;
    setDeleting(true);
    let nextId: string | null = null;
    try {
      await store.delete(snapshot.note.id, snapshot.etag);
      nextId = removeSelection(
        notes.filter((note) => note.id !== snapshot.note.id),
        snapshot.note.id,
      );
    } catch (error) {
      const kind = classifyFailure(error);
      if (kind === "missing") {
        setNotes(notes.filter((note) => note.id !== snapshot.note.id));
        setSaveState("missing");
        setReadFailure(null);
        setComparison(null);
        setDeleteFailure("missing");
        return;
      }
      setDeleteFailure(kind);
      if (kind === "forbidden") setWritesForbidden(true);
      if (kind === "unauthenticated") clearPrivateCache();
    } finally {
      busyRef.current = false;
      setDeleting(false);
    }
    if (nextId) await openNote(nextId);
  }

  const status = statusMessage({
    loadState,
    opening: openingId !== null,
    deleting,
    readFailure: readFailure?.kind ?? null,
    writesForbidden,
    deleteFailure,
    saveState,
    draft,
    savingSnapshot,
    hasSaved: saved !== null,
    deleteNotice,
    dirty,
    example,
  });
  const failed =
    !busy && ((recoveryKind !== null && recoveryKind !== "unavailable") || writesForbidden);
  const unsavedNotice = readFailure && dirty ? "Unsaved changes" : null;
  const fallbackSourceTitle = useMemo(() => {
    const targetId = resolvedSource?.noteId;
    if (!targetId) return null;
    const found = notes.find((item) => item.id === targetId);
    return found ? found.title || "Untitled note" : (resolvedSource?.target.noteTitle ?? null);
  }, [notes, resolvedSource]);

  const sourceResolution = useMemo(() => {
    if (!saved) return { sources: [], links: "complete" as const };
    const origin = typeof window === "undefined" ? undefined : window.location.origin;
    return resolveNoteSources(saved.note, notes, origin);
  }, [saved, notes]);
  const noteSources = sourceResolution.sources;

  useEffect(() => {
    for (const source of noteSources) {
      if (source.status === "unavailable") void loadNoteSummary(source.noteId);
    }
  }, [loadNoteSummary, noteSources]);

  function dismissSource() {
    setActiveSourceTarget(null);
    setUnavailableSourceTarget(null);
    setReadFailure((current) => (current?.sourceTarget ? null : current));
  }

  async function loadOriginalForNote(noteId: string) {
    if (!requestsEnabled || blocked || originalLoading) return;
    const epoch = privateCacheEpoch.current;
    const reqId = ++originalRequestId.current;
    setOriginalLoading(true);
    setOriginalError(null);
    try {
      const snapshot = await store.read(noteId, { includeOriginal: true });
      if (
        reqId !== originalRequestId.current ||
        epoch !== privateCacheEpoch.current ||
        savedNoteIdRef.current !== noteId
      )
        return;
      setOriginalInspect({
        noteId: snapshot.note.id,
        original: snapshot.note.original,
        generation: snapshot.note.generation,
      });
      setOriginalInspectOpen(true);
    } catch (error) {
      if (
        reqId !== originalRequestId.current ||
        epoch !== privateCacheEpoch.current ||
        savedNoteIdRef.current !== noteId
      )
        return;
      const kind = classifyFailure(error);
      if (kind === "unauthenticated") {
        setLoadState("unauthenticated");
        clearPrivateCache();
        return;
      }
      setOriginalError("Could not load the original input. Try again.");
      setOriginalInspectOpen(true);
    } finally {
      if (
        reqId === originalRequestId.current &&
        epoch === privateCacheEpoch.current &&
        savedNoteIdRef.current === noteId
      ) {
        setOriginalLoading(false);
      }
    }
  }

  async function toggleInspectOriginal() {
    if (!saved?.note.origin) return;
    if (originalInspectOpen) {
      setOriginalInspectOpen(false);
      return;
    }
    if (
      saved.note.original !== undefined ||
      saved.note.generation !== undefined ||
      originalInspect?.noteId === saved.note.id
    ) {
      setOriginalError(null);
      setOriginalInspectOpen(true);
      return;
    }
    await loadOriginalForNote(saved.note.id);
  }

  const inspectedOriginal =
    saved && originalInspect?.noteId === saved.note.id
      ? originalInspect.original
      : saved?.note.original;
  const inspectedGeneration =
    saved && originalInspect?.noteId === saved.note.id
      ? originalInspect.generation
      : saved?.note.generation;

  async function copyNoteLink(noteId: string) {
    const href = buildInternalNoteHref(noteId, window.location.origin);
    if (!navigator.clipboard?.writeText) {
      setCopyLinkNotice({
        noteId,
        message: "Could not copy note link. Clipboard access is unavailable.",
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(href);
      setCopyLinkNotice({ noteId, message: "Note link copied." });
    } catch {
      setCopyLinkNotice({
        noteId,
        message: "Could not copy note link. Check clipboard permissions and try again.",
      });
    }
  }

  return (
    <main
      ref={workspaceRef}
      className="notes-workspace workspace-shell"
      onFocusCapture={preferNotesOnNarrowScreen}
      onPointerDownCapture={preferNotesOnNarrowScreen}
      onDragStart={markNoteSelection}
      data-chat-view={canShowChat && chatOpen ? presentation : undefined}
    >
      <header className="workspace-header">
        <h1 className="workspace-brand" aria-label="Atlas notes">
          atlas
        </h1>
        <Button
          ref={newNoteRef}
          className="workspace-nav-action"
          aria-label="New note"
          title="New note"
          variant="ghost"
          disabled={loadState !== "ready" || busy || blocked}
          onClick={() => requestSelection({ kind: "new" })}
        >
          <NotePencilIcon aria-hidden="true" />
          <span>New note</span>
        </Button>
        {canShowChat && !chatOpen && (
          <Button
            ref={chatLauncherRef}
            className="workspace-nav-action workspace-chat-launcher"
            aria-label="Open chat"
            title="Open chat"
            variant="ghost"
            onClick={() => setChatOpen(true)}
          >
            <ChatCircleIcon aria-hidden="true" />
            <span>Open chat</span>
          </Button>
        )}
        <div className="workspace-save-controls">
          <div className="workspace-save-status">
            {/* Both live regions stay mounted so a status-to-failure switch is announced. */}
            <div>
              <p
                role="status"
                className={status === "Unsaved changes" && !failed ? "sr-only" : "text-sm"}
              >
                {failed ? unsavedNotice : status}
              </p>
              <p role="alert" className="text-sm">
                {failed ? status : null}
              </p>
            </div>
            {!failed && unsavedNotice && (
              <p role="status" className="text-sm">
                {unsavedNotice}
              </p>
            )}
            {deleteFailure === "failed" && saved && (
              <Button ref={deleteRefreshRef} disabled={busy} onClick={() => void refreshNotes()}>
                Refresh notes
              </Button>
            )}
            {(saveState === "failed" || saveState === "creation-conflict") &&
              saved === null &&
              !readFailure &&
              !blocked &&
              loadState !== "forbidden" && (
                <Button disabled={busy} onClick={() => void refreshNotes()}>
                  Refresh notes
                </Button>
              )}
            {loadState === "failed" && (
              <Button
                disabled={busy}
                onClick={() => {
                  if (draft) {
                    void refreshNotes();
                    return;
                  }
                  setLoadState("loading");
                  setLoadAttempt((value) => value + 1);
                }}
              >
                Retry loading
              </Button>
            )}
            {recoveryKind === "unauthenticated" && (
              <SignInLink ref={signInRef}>Sign in again</SignInLink>
            )}
            {recoveryKind === "missing" && (
              <div className="flex flex-wrap gap-3">
                <Button disabled={busy} onClick={() => void refreshNotes()}>
                  Refresh notes
                </Button>
                {draft &&
                  (saveState === "missing" ||
                    deleteFailure === "missing" ||
                    readFailure?.id === saved?.note.id) && (
                    <Button variant="outline" disabled={busy} onClick={keepAsNew}>
                      Keep as new note
                    </Button>
                  )}
              </div>
            )}
            {readFailure && recoveryKind === "failed" && (
              <Button
                disabled={busy}
                onClick={() => {
                  if (readFailure.compare) void openNote(readFailure.id, true);
                  else
                    requestSelection({
                      kind: "read",
                      id: readFailure.id,
                      sourceTarget: readFailure.sourceTarget,
                      linkedSource: readFailure.linkedSource,
                    });
                }}
              >
                Retry opening
              </Button>
            )}
          </div>
          {draft &&
            (!saved ||
              dirty ||
              failed ||
              writeBlocked ||
              saveState !== "idle" ||
              deleteFailure !== null) && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={
                    (saved !== null && !dirty) ||
                    busy ||
                    writeBlocked ||
                    deleteFailure !== null ||
                    !valid ||
                    saveState === "creation-conflict" ||
                    saveState === "conflict" ||
                    saveState === "missing"
                  }
                  title="Save (Ctrl/Cmd+S)"
                  onClick={() => void save()}
                >
                  Save
                </Button>
                {(saveState === "conflict" || deleteFailure === "conflict") && saved && (
                  <Button
                    ref={compareRef}
                    variant="outline"
                    disabled={busy || blocked}
                    onClick={() => void openNote(saved.note.id, true)}
                  >
                    Compare latest
                  </Button>
                )}
              </div>
            )}
        </div>
        {account}
      </header>
      {example && (
        <p className="text-sm text-muted-foreground" role="note">
          Development preview with synthetic notes. Saves last only until reload.
        </p>
      )}
      <div className="notes-body">
        {(loadState === "ready" || draft !== null) && (
          <aside className="workspace-sidebar">
            {search && (loadState === "ready" || draft !== null) && (
              <NoteSearchWorkspace
                key={searchResetToken}
                client={search}
                notes={notes}
                enabled={requestsEnabled && !blocked}
                canOpenSource={!busy}
                activeSourceTarget={unavailableSourceTarget ?? activeSourceTarget}
                onOpenSource={requestOpenSource}
                onOpenNote={requestOpenLinkedNote}
                onUnauthenticated={handleSearchUnauthenticated}
                loadNoteSummary={loadNoteSummary}
              />
            )}
            <NoteList
              notes={notes}
              selectedId={saved?.note.id}
              disabled={busy || blocked}
              blocked={blocked}
              onSelect={selectNote}
            />
          </aside>
        )}
        <div className="workspace-content">
          {(loadState === "ready" || draft !== null) && (
            <>
              {!draft && resolvedSource && (
                <OpenedSourcePanel
                  resolved={resolvedSource}
                  fallbackTitle={fallbackSourceTitle}
                  onDismiss={dismissSource}
                />
              )}
              {unavailableLinkNotice && (
                <section
                  ref={unavailableLinkRef}
                  tabIndex={-1}
                  aria-label="Unavailable source"
                  aria-live="polite"
                  className="unavailable-source-notice"
                >
                  <p role="note">{unavailableLinkNotice}</p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setUnavailableLinkNotice(null)}
                  >
                    Dismiss
                  </Button>
                </section>
              )}
              {draft && (
                <div className="note-detail" data-editor-mode={editorMode}>
                  {resolvedSource && (
                    <OpenedSourcePanel
                      resolved={resolvedSource}
                      hasLocalChanges={dirty}
                      fallbackTitle={fallbackSourceTitle}
                      onDismiss={dismissSource}
                    />
                  )}
                  <section aria-label="Original note" className="note-editor-plane space-y-3">
                    <Label htmlFor="note-title" className="sr-only">
                      Title
                    </Label>
                    <div className="note-title-row">
                      <Input
                        ref={titleRef}
                        id="note-title"
                        className="document-title"
                        placeholder="Untitled note"
                        value={draft.title}
                        maxLength={256}
                        disabled={openingId !== null || deleting}
                        onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                      />
                      {saved && (
                        <Menu.Root>
                          <Menu.Trigger
                            ref={noteActionsRef}
                            render={<Button type="button" variant="ghost" size="icon" />}
                            aria-label="Note actions"
                            title="Note actions"
                            disabled={busy || writeBlocked || deleteBlocked}
                          >
                            <DotsThreeIcon weight="bold" aria-hidden="true" />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Positioner align="end" sideOffset={4} className="z-50">
                              <Menu.Popup
                                className="note-actions-menu"
                                finalFocus={deleteOpen ? false : undefined}
                              >
                                <Menu.Item
                                  disabled={busy || writeBlocked || deleteBlocked}
                                  onClick={() => setDeleteOpen(true)}
                                >
                                  Delete note
                                </Menu.Item>
                                <Menu.Item onClick={() => void copyNoteLink(saved.note.id)}>
                                  Copy note link
                                </Menu.Item>
                              </Menu.Popup>
                            </Menu.Positioner>
                          </Menu.Portal>
                        </Menu.Root>
                      )}
                    </div>
                    {saved && (
                      <section aria-label="Note details" className="note-metadata-bar">
                        <span
                          className="note-authorship-badge"
                          data-authorship={getNoteAuthorship(saved.note)}
                        >
                          {formatNoteAuthorship(saved.note)}
                        </span>
                        <span className="note-meta-item">
                          <span className="note-meta-label">Created</span>{" "}
                          <time dateTime={saved.note.createdAt}>
                            {formatNoteTimestamp(saved.note.createdAt)}
                          </time>
                        </span>
                        <span className="note-meta-item">
                          <span className="note-meta-label">Last edited</span>{" "}
                          <time dateTime={saved.note.updatedAt}>
                            {formatNoteTimestamp(saved.note.updatedAt)}
                          </time>
                        </span>
                        {saved.note.origin?.sourceNoteId === null && (
                          <span className="note-meta-item">
                            <span className="note-meta-label">Source</span> Request
                          </span>
                        )}
                        {noteSources.length > 0 && (
                          <div className="note-meta-sources">
                            <span className="note-meta-label">
                              {noteSources.length === 1 ? "Source" : "Sources"}
                            </span>
                            <ul className="note-meta-source-list">
                              {noteSources.map((source) => (
                                <li
                                  key={`${source.kind}:${source.noteId}`}
                                  data-source-kind={source.kind}
                                  data-source-state={source.status}
                                >
                                  {source.status === "available" ? (
                                    <>
                                      <a
                                        href={buildInternalNoteHref(source.noteId)}
                                        className="note-source-link"
                                        aria-disabled={busy || blocked || undefined}
                                        tabIndex={busy || blocked ? -1 : undefined}
                                        onClick={(event) => {
                                          if (
                                            event.metaKey ||
                                            event.ctrlKey ||
                                            event.shiftKey ||
                                            event.altKey ||
                                            event.button !== 0
                                          ) {
                                            return;
                                          }
                                          event.preventDefault();
                                          requestOpenLinkedNote(source.noteId);
                                        }}
                                      >
                                        {source.title}
                                      </a>
                                      {source.kind === "origin" ? (
                                        <span className="note-meta-revision">
                                          {" "}
                                          (Revision {source.revision})
                                        </span>
                                      ) : null}
                                    </>
                                  ) : (
                                    <span className="note-source-unavailable">
                                      Source note unavailable
                                      {source.kind === "origin"
                                        ? ` (Revision ${source.revision})`
                                        : ""}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {sourceResolution.links === "unavailable" && (
                          <p className="note-meta-item" role="note">
                            Source links are unavailable for this note.
                          </p>
                        )}
                        {saved.note.origin && saved.note.origin.sources.length > 0 && (
                          <div className="note-meta-sources">
                            <span className="note-meta-label">Web sources</span>
                            <ul className="note-meta-source-list">
                              {saved.note.origin.sources.map((source) => (
                                <li key={source.id}>
                                  <a
                                    href={source.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="note-source-link"
                                  >
                                    {source.title.trim() || source.url}
                                  </a>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {saved.note.origin && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="note-inspect-original-button"
                            aria-expanded={originalInspectOpen}
                            aria-controls="note-original-panel"
                            disabled={busy || blocked || originalLoading}
                            onClick={() => void toggleInspectOriginal()}
                          >
                            {originalLoading
                              ? "Loading original..."
                              : originalInspectOpen
                                ? "Hide original"
                                : "Inspect original"}
                          </Button>
                        )}
                        {copyLinkNotice && copyLinkNotice.noteId === saved.note.id && (
                          <span role="note" aria-live="polite" className="note-meta-item">
                            {copyLinkNotice.message}
                          </span>
                        )}
                      </section>
                    )}
                    {saved?.note.origin && originalInspectOpen && (
                      <section
                        id="note-original-panel"
                        aria-label="Original input"
                        className="note-original-panel space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h2 className="ai-draft-pane-heading">Original input</h2>
                        </div>
                        {originalError ? (
                          <div className="space-y-2">
                            <p role="alert">{originalError}</p>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy || blocked || originalLoading}
                              onClick={() => void loadOriginalForNote(saved.note.id)}
                            >
                              Retry
                            </Button>
                          </div>
                        ) : (
                          <>
                            <dl aria-label="Original provenance" className="ai-draft-provenance">
                              <div className="ai-draft-provenance-item">
                                <dt>Source</dt>
                                <dd>
                                  {inspectedOriginal?.kind === "note"
                                    ? `${inspectedOriginal.title.trim() || "Untitled note"} (Revision ${inspectedOriginal.revision})`
                                    : saved.note.origin.sourceNoteId === null
                                      ? "Request"
                                      : `Saved note (Revision ${saved.note.origin.sourceRevision})`}
                                </dd>
                              </div>
                              <div className="ai-draft-provenance-item">
                                <dt>Model</dt>
                                <dd>
                                  {inspectedGeneration?.runtimeModelId ?? "Model unavailable"}
                                </dd>
                              </div>
                              <div className="ai-draft-provenance-item">
                                <dt>Generated</dt>
                                <dd>
                                  {inspectedGeneration?.generatedAt ? (
                                    <time dateTime={inspectedGeneration.generatedAt}>
                                      {formatNoteTimestamp(inspectedGeneration.generatedAt)}
                                    </time>
                                  ) : (
                                    "Generation time unavailable"
                                  )}
                                </dd>
                              </div>
                            </dl>
                            {inspectedOriginal?.kind === "request" ? (
                              <pre className="ai-draft-original-text">{inspectedOriginal.text}</pre>
                            ) : inspectedOriginal?.kind === "note" ? (
                              <div className="space-y-3">
                                {inspectedOriginal.instruction && (
                                  <div className="ai-draft-original-instruction space-y-1">
                                    <span className="ai-draft-meta-label">Instruction</span>
                                    <pre className="ai-draft-original-text">
                                      {inspectedOriginal.instruction}
                                    </pre>
                                  </div>
                                )}
                                {typeof inspectedOriginal.content === "string" ? (
                                  <pre className="ai-draft-original-text">
                                    {inspectedOriginal.content}
                                  </pre>
                                ) : (
                                  <NoteContentView content={inspectedOriginal.content} />
                                )}
                              </div>
                            ) : (
                              <p role="note" className="text-sm text-muted-foreground">
                                Original input is unavailable for this note.
                              </p>
                            )}
                          </>
                        )}
                      </section>
                    )}
                    <Suspense fallback={<p>Opening editor...</p>}>
                      <BlockNoteEditor
                        key={editorKey}
                        initialContent={draft.content}
                        disabled={openingId !== null || deleting}
                        highlightedBlockId={
                          !dirty && resolvedSource?.status === "matched"
                            ? resolvedSource.blockId
                            : undefined
                        }
                        highlightedRange={
                          !dirty && resolvedSource?.status === "matched"
                            ? resolvedSource.markdownRange
                            : undefined
                        }
                        onChange={(content) =>
                          setDraft((current) => (current ? { ...current, content } : current))
                        }
                        onModeChange={setEditorMode}
                        onValidityChange={setEditorValid}
                        onOpenNoteLink={requestOpenLinkedNote}
                      />
                    </Suspense>
                    {!valid && (
                      <p role="alert">
                        The text contains unsupported characters or is too long. Use up to 256
                        characters for the title and 100,000 for the content. Your text is
                        preserved.
                      </p>
                    )}
                  </section>
                  {editorMode === "source" && typeof draft.content === "string" && (
                    <Card>
                      <CardHeader>
                        <CardTitle>
                          <h2>Preview</h2>
                        </CardTitle>
                      </CardHeader>
                      <CardContent>
                        {draft.content ? (
                          <MarkdownPreview
                            content={draft.content}
                            onOpenNoteLink={requestOpenLinkedNote}
                          />
                        ) : (
                          <p>Write Markdown to see a preview.</p>
                        )}
                      </CardContent>
                    </Card>
                  )}
                  {comparison && (
                    <Card className="note-comparison">
                      <CardHeader>
                        <CardTitle>
                          <h2>Latest saved version</h2>
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        <p>{comparison.note.title || "Untitled note"}</p>
                        <NoteContentView content={comparison.note.content} />
                        <Button
                          variant="outline"
                          disabled={busy || blocked}
                          onClick={() =>
                            requestSelection({ kind: "replace", snapshot: comparison })
                          }
                        >
                          Use latest version
                        </Button>
                      </CardContent>
                    </Card>
                  )}
                </div>
              )}
            </>
          )}
          {!example && organizer && (
            <OrganizeWorkspace
              client={organizer}
              source={saved}
              sourceDirty={dirty}
              hasEditorDraft={draft !== null}
              selectionKey={editorKey}
              enabled={requestsEnabled && !blocked}
              canStart={
                draft !== null &&
                valid &&
                !busy &&
                !writeBlocked &&
                deleteFailure === null &&
                !["creation-conflict", "conflict", "missing"].includes(saveState)
              }
              prepareSource={save}
              onCheckNotes={refreshNotes}
              onSaved={(snapshot) =>
                setNotes((current) => [
                  toSummary(snapshot.note),
                  ...current.filter((note) => note.id !== snapshot.note.id),
                ])
              }
            />
          )}
        </div>
        {canShowChat && (
          <ChatWorkspace
            cacheResetToken={searchResetToken}
            client={conversations}
            notes={notes}
            enabled={requestsEnabled && !writeBlocked}
            canOpenSource={!busy}
            activeSourceTarget={unavailableSourceTarget ?? activeSourceTarget}
            presentation={presentation}
            compact={!desktop || presentation === "sidebar"}
            hidden={!chatOpen}
            onClose={closeChat}
            onPresentationChange={(next) => {
              setChatOpen(true);
              setChatPresentation(next);
            }}
            onFocusChat={() => setChatOpen(true)}
            focusOnOpen={chatVisibility === true}
            onOpenSource={(target) => {
              if (!desktop) setChatOpen(false);
              requestOpenSource(target);
            }}
            onUnauthenticated={handleSearchUnauthenticated}
          />
        )}
      </div>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
      >
        <AlertDialogContent className="notes-dialog" initialFocus={cancelRef} finalFocus={titleRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              Your latest changes have not been saved. Stay to save them, or discard them to
              continue.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancelRef}>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pending) select(pending);
              }}
            >
              Discard changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open) setDeleteOpen(false);
        }}
      >
        <AlertDialogContent
          className="notes-dialog"
          initialFocus={deleteCancelRef}
          finalFocus={saved ? noteActionsRef : newNoteRef}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete note?</AlertDialogTitle>
            <AlertDialogDescription>
              &quot;{saved?.note.title || "Untitled note"}&quot; will be permanently deleted. This
              cannot be undone.
              {dirty ? " Your unsaved changes will also be discarded." : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={deleteCancelRef}>Keep note</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void deleteNote()}>
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
