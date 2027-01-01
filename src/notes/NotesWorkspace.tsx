import {
  type ReactNode,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Menu } from "@base-ui/react/menu";
import { CalendarBlankIcon } from "@phosphor-icons/react/dist/csr/CalendarBlank";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { NotePencilIcon } from "@phosphor-icons/react/dist/csr/NotePencil";
import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import { TextAlignLeftIcon } from "@phosphor-icons/react/dist/csr/TextAlignLeft";
import { SparkleIcon } from "@phosphor-icons/react/dist/csr/Sparkle";
import { IconContext } from "@phosphor-icons/react";
import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import { InfoIcon } from "@phosphor-icons/react/dist/csr/Info";
import { LinkSimpleIcon } from "@phosphor-icons/react/dist/csr/LinkSimple";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ClockCounterClockwise";
import { VersionHistory } from "./VersionHistory";
import { Button } from "@/components/ui/button";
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
  noteCreationIssue,
  noteContentSchema,
  type CreateNote,
  type NoteSummary,
} from "../../shared/notes";
import { SignInLink } from "@/auth/SignInLink";
import { NoteContentView } from "./NoteContentView";
import { NoteHistoryMenuItems, type NoteEditorHistory } from "./NoteHistoryMenuItems";
import { markNoteSelection } from "./note-text-drag";
import { ChatWorkspace, type ChatNoteEdit } from "./ChatWorkspace";
import type { NoteEditReviewRequest, PendingNoteEdits } from "./BlockNoteEditor";
import { PendingReviewBar } from "./PendingReviewBar";
import {
  NOTE_EDIT_LIMITS,
  type NoteEditProposal,
  type NoteEditReview,
} from "../../shared/note-edits";
import type { ConversationClient } from "./conversation-store";
import { NoteSearchWorkspace } from "./NoteSearchWorkspace";
import type { NoteSearchClient } from "./note-search-store";
import { OrganizeWorkspace } from "./OrganizeWorkspace";
import type { OrganizeClient } from "./organize-store";
import { EnhancedMenuItems } from "./EnhancedMenuItems";
import { EnhancedNoteView } from "./EnhancedNoteView";
import { useEnhancedNote } from "./use-enhanced-note";
import { useDockReadingPosition } from "./use-dock-reading-position";
import { NoteAskBar } from "./NoteAskBar";
import { WorkspaceNavigation, type NavigatorView } from "./WorkspaceNavigation";
import "./atlas-workspace.css";
import { toSummary, type NoteSnapshot, type NotesStore } from "./notes-store";
import {
  createNoteDraftStorage,
  type PendingNoteCreation,
  type RecoveredNoteDraft,
} from "./note-drafts";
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
  | { kind: "new" | "recover-new" }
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
/** A question or change request sent from the note's Ask bar. */
type NoteAsk = {
  text: string;
  focusNoteId: string | undefined;
  selection?: { blockIds: string[] };
};
const BlockNoteEditor = lazy(() =>
  import("./BlockNoteEditor").then((module) => ({ default: module.BlockNoteEditor })),
);

const desktopQuery = "(min-width: 1024px)";
const editedDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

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

function librarySourceStatus(note: NoteSummary, ownedIds: Set<string>) {
  const origin = note.origin;
  if (!origin) return "No source";
  if (origin.sources.length || (origin.sourceNoteId && ownedIds.has(origin.sourceNoteId)))
    return "Source linked";
  return origin.sourceNoteId ? "Source unavailable" : "No source";
}

const NoteList = memo(function NoteList({
  notes,
  selectedId,
  disabled,
  blocked,
  onSelect,
  onRecoverDraft,
}: {
  notes: NoteSummary[];
  selectedId?: string;
  disabled: boolean;
  blocked: boolean;
  onSelect: (noteId: string) => void;
  onRecoverDraft?: () => void;
}) {
  const ownedIds = new Set(notes.map((note) => note.id));
  return (
    <nav aria-label="Notes" className="workspace-note-list">
      <h2>Your notes</h2>
      {onRecoverDraft && (
        <Button variant="ghost" disabled={disabled} onClick={onRecoverDraft}>
          Recover device draft
        </Button>
      )}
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
                <span>{librarySourceStatus(note, ownedIds)}</span>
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

const NOTE_MENU_ICONS = { weight: "bold" } as const;

/** Questions the ask bar sends to Atlas chat in one press. */
const NOTE_QUICK_ASKS = [
  { label: "Write TL;DR", text: "Write a TL;DR of this note.", Icon: TextAlignLeftIcon },
  { label: "List my to-dos", text: "List my to-dos from this note.", Icon: ListChecksIcon },
] as const;

export function NotesWorkspace({
  store,
  account,
  organizer,
  search,
  conversations,
  example = false,
  requestsEnabled = true,
  draftOwnerId,
}: {
  store: NotesStore;
  account?: ReactNode;
  organizer?: OrganizeClient;
  search?: NoteSearchClient;
  conversations?: ConversationClient;
  example?: boolean;
  requestsEnabled?: boolean;
  draftOwnerId?: string;
}) {
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | RequestFailure>("loading");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [editorValid, setEditorValid] = useState(true);
  const [saved, setSaved] = useState<NoteSnapshot | null>(null);
  const [pendingCreation, setPendingCreation] = useState<PendingNoteCreation | null>(null);
  const [justSaved, setJustSaved] = useState<NoteSnapshot | null>(null);
  useEffect(() => {
    if (!justSaved) return;
    const timer = window.setTimeout(() => setJustSaved(null), 1800);
    return () => window.clearTimeout(timer);
  }, [justSaved]);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [readFailure, setReadFailure] = useState<ReadFailure | null>(null);
  const [comparison, setComparison] = useState<NoteSnapshot | null>(null);
  const [pending, setPending] = useState<Selection | null>(null);
  const [afterSave, setAfterSave] = useState<{ selection: Selection; request: number } | null>(
    null,
  );
  const selectionRequest = useRef(0);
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
  const [noteInfoOpen, setNoteInfoOpen] = useState(false);
  const [generationInfo, setGenerationInfo] = useState<{
    id: string;
    value: NoteSnapshot["note"]["generation"];
  } | null>(null);
  const infoId = noteInfoOpen && saved?.note.origin ? saved.note.id : null;
  useEffect(() => {
    if (!infoId) return;
    let active = true;
    void store
      .read(infoId, { includeOriginal: true })
      .then(({ note }) => {
        if (active) setGenerationInfo({ id: infoId, value: note.generation });
      })
      .catch(() => {
        if (active) setGenerationInfo({ id: infoId, value: undefined });
      });
    return () => {
      active = false;
    };
  }, [infoId, store]);
  const generation = generationInfo?.id === infoId ? generationInfo.value : saved?.note.generation;
  const [historyOpen, setHistoryOpen] = useState(false);
  const [searchResetToken, setSearchResetToken] = useState(0);
  const desktop = useSyncExternalStore(subscribeDesktop, isDesktop);
  const [chatVisibility, setChatOpen] = useState<boolean | null>(null);
  // Chat opens on demand, from the note's Ask bar or the navigation.
  const chatOpen = chatVisibility ?? false;
  // Narrowing to a touch layout must not let chat cover the note the user was working in.
  const [lastFocus, setLastFocus] = useState<"notes" | "chat">("notes");
  const [wasDesktop, setWasDesktop] = useState(desktop);
  if (wasDesktop !== desktop) {
    setWasDesktop(desktop);
    if (!desktop && lastFocus === "notes" && chatOpen) setChatOpen(false);
  }
  const [asks, setAsks] = useState<NoteAsk[]>([]);
  /** Text of the note's Ask bar, kept here so a question that could not be sent stays in it. */
  const [askText, setAskText] = useState("");
  /**
   * A question from the note waiting for the note to save, because Atlas reads the saved note.
   * `submitted` is the text of the latest save it waits for, once one has started.
   */
  const [waitingAsk, setWaitingAsk] = useState<{ ask: NoteAsk; submitted: Draft | null } | null>(
    null,
  );
  /** Blocks the next Ask is limited to, chosen with "Ask Atlas to edit" in this editor. */
  const [askSelection, setAskSelection] = useState<{ editor: number; blockIds: string[] } | null>(
    null,
  );
  // Proposals of the open conversation, the one under review in the note, and what the user
  // did with reviewed ones in this session.
  const [chatNoteEdits, setChatNoteEdits] = useState<ChatNoteEdit[]>([]);
  /** The proposal the user chose in chat, and the newest one for its note at that moment. */
  const [requestedReview, setRequestedReview] = useState<{
    messageId: string;
    newest: string | undefined;
  } | null>(null);
  const [review, setReview] = useState<
    (ChatNoteEdit & { editor: number; request: NoteEditReviewRequest }) | null
  >(null);
  const [pendingNoteEdits, setPendingNoteEdits] = useState<PendingNoteEdits | null>(null);
  const [noteEditReviews, setNoteEditReviews] = useState<Record<string, NoteEditProposal>>({});
  const chatLauncherRef = useRef<HTMLButtonElement>(null);
  const [navExpanded, setNavExpanded] = useState<boolean | null>(null);
  const navCollapsed = !(navExpanded ?? desktop);
  /** After a choice in the navigation: close its panel, and the drawer on touch layouts. */
  const closeNavigatorAfterChoice = () => {
    setNavigatorView(null);
    if (!desktop) setNavExpanded(false);
    // A note chosen from the library or search is shown in place of a full chat.
    if (chatOpen && presentation === "fullscreen") setChatOpen(false);
  };
  const [navigatorView, setNavigatorView] = useState<NavigatorView | null>(null);
  // Escape leaves the library wherever focus is: opening it keeps focus on its button.
  useEffect(() => {
    if (navigatorView !== "notes") return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setNavigatorView(null);
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [navigatorView]);
  // A view switch only: "My notes" is the user's text, "Enhanced" its AI layer.
  const [noteMode, setNoteMode] = useState<"plain" | "enhanced">("plain");
  const [chatPresentation, setChatPresentation] = useState<"dock" | "fullscreen">("dock");
  const canShowChat =
    !example &&
    conversations &&
    (loadState === "ready" || loadState === "unauthenticated" || draft !== null);
  const presentation = desktop ? chatPresentation : "fullscreen";

  const [threadsSlot, setThreadsSlot] = useState<HTMLElement | null>(null);
  const chatControlRef = useRef<{ newConversation: () => void }>(null);
  /** Where focus returns when chat closes: its opener while visible, else the Ask bar. */
  const chatReturnRef = useRef<HTMLElement | null>(null);
  const askInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  function openChat() {
    if (document.activeElement instanceof HTMLElement)
      chatReturnRef.current = document.activeElement;
    setChatOpen(true);
  }
  function closeChat() {
    setChatOpen(false);
    requestAnimationFrame(() => {
      const shown = (element: HTMLElement | null) =>
        element?.isConnected && element.checkVisibility() ? element : null;
      (
        shown(chatReturnRef.current) ??
        shown(askInputRef.current) ??
        chatLauncherRef.current
      )?.focus();
    });
  }

  const workspaceRef = useRef<HTMLElement>(null);
  // Windows opened over the workspace render inside it, so they inherit its colors.
  const [shell, setShell] = useState<HTMLElement | null>(null);
  useDockReadingPosition(desktop ? shell : null, editorKey);
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine);
  const [draftOnDevice, setDraftOnDevice] = useState(false);
  const [hasStashedDraft, setHasStashedDraft] = useState(false);
  const deviceDrafts = useMemo(
    () =>
      draftOwnerId && !example ? createNoteDraftStorage(draftOwnerId, crypto.randomUUID()) : null,
    [draftOwnerId, example],
  );
  const deviceBase = useRef<{ id: string | null; etag: string | null }>({ id: null, etag: null });
  const recoveredCopy = useRef<RecoveredNoteDraft | null>(null);
  const captureKey = useRef<string | null>(null);
  const replacementSource = useRef<RecoveredNoteDraft | null>(null);
  const rehomedCreation = useRef(false);
  const mounted = useRef(false);
  const verifiedForDeviceRecovery = useRef(requestsEnabled);

  useLayoutEffect(() => {
    verifiedForDeviceRecovery.current = requestsEnabled;
  }, [requestsEnabled]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const bootstrapPending = useRef(true);
  const displayedBootstrapDraft = useRef(false);

  const busyRef = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const newNoteRef = useRef<HTMLButtonElement>(null);
  const signInRef = useRef<HTMLAnchorElement>(null);
  const compareRef = useRef<HTMLButtonElement>(null);
  const comparisonRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (comparison) comparisonRef.current?.scrollIntoView({ block: "nearest" });
  }, [comparison]);
  const deleteRefreshRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const deleteConfirmedRef = useRef(false);
  const [noteHistory, setNoteHistory] = useState<NoteEditorHistory | null>(null);
  const noteInfoRef = useRef<HTMLElement>(null);
  const noteActionsRef = useRef<HTMLButtonElement>(null);
  const unavailableLinkRef = useRef<HTMLElement>(null);
  const pendingSummaryReads = useRef(new Map<string, Promise<NoteSummary | null>>());
  const privateCacheEpoch = useRef(0);
  const aiCheckpoint = useRef<string | null>(null);
  const savedNoteIdRef = useRef<string | null>(null);
  useEffect(() => {
    savedNoteIdRef.current = saved?.note.id ?? null;
  }, [saved?.note.id]);
  const dirty = useMemo(
    () => !editorValid || hasUnsavedChanges(draft, saved?.note ?? null),
    [draft, saved, editorValid],
  );
  // The proposal to review in the open note: the one the user asked for in chat while it is
  // pending and no newer proposal arrived, else the newest for this note. Only a pending one
  // enters the note; any other state stays in chat.
  const reviewCandidate = useMemo(() => {
    const openId = saved?.note.id.toLowerCase();
    if (!openId) return null;
    const forNote = chatNoteEdits.filter((edit) => edit.proposal.noteId.toLowerCase() === openId);
    const pending = (edit?: ChatNoteEdit): edit is ChatNoteEdit =>
      edit !== undefined && (noteEditReviews[edit.messageId] ?? edit.proposal).state === "pending";
    const newest = forNote.at(-1);
    const requested =
      requestedReview && requestedReview.newest === newest?.messageId
        ? forNote.find((edit) => edit.messageId === requestedReview.messageId)
        : undefined;
    const chosen = pending(requested) ? requested : newest;
    return pending(chosen) ? chosen : null;
  }, [chatNoteEdits, noteEditReviews, requestedReview, saved?.note.id]);
  if (
    reviewCandidate &&
    saved &&
    (review?.messageId !== reviewCandidate.messageId || review.editor !== editorKey)
  ) {
    const { messageId, proposal } = reviewCandidate;
    setReview({
      ...reviewCandidate,
      editor: editorKey,
      request: {
        key: messageId,
        noteId: proposal.noteId,
        operations: proposal.operations,
        // Decided once, here. A note with unsaved edits or a newer saved revision is not the
        // text Atlas read, so the proposal is shown as out of date and cannot be accepted.
        moved: dirty || saved.etag !== proposal.baseVersion,
      },
    });
  }
  const reviewing = (pendingNoteEdits?.changes.length ?? 0) > 0;
  const valid = useMemo(() => {
    if (!editorValid || draft === null) return false;
    // A block document enters the draft only after blockNoteDocumentSchema accepted it: the
    // server note, emptyNoteDocument, or the rich editor, which reports validity for every
    // changed document and publishes only valid ones. Its reported validity is enough here.
    if (typeof draft.content !== "string")
      return noteContentSchema.shape.title.safeParse(draft.title).success;
    return noteContentSchema.safeParse({ title: draft.title, content: draft.content }).success;
  }, [draft, editorValid]);
  // A pending creation must replay the original snapshot even if the draft changed.
  const creationIssue = useMemo(
    () => (valid && draft && !saved && !pendingCreation ? noteCreationIssue(draft) : null),
    [valid, draft, saved, pendingCreation],
  );
  const canSubmit = valid && !creationIssue;
  const busy =
    !requestsEnabled ||
    loadState === "loading" ||
    saveState === "saving" ||
    openingId !== null ||
    refreshing ||
    deleting;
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
    setNoteInfoOpen(false);
    setHistoryOpen(false);
    aiCheckpoint.current = null;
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
      setNoteInfoOpen(false);
      setHistoryOpen(false);
      aiCheckpoint.current = null;
      if (creation) setPendingCreation(null);
      if (deletion) {
        setDeleteFailure(null);
        setDeleteNotice(null);
        setDeleteOpen(false);
      }
    },
    [],
  );

  const openDeviceDraft = useCallback(
    (local: RecoveredNoteDraft | null, noteId: string | null) => {
      replaceNotePath(noteId ?? undefined);
      deviceBase.current = { id: noteId, etag: local?.record.etag ?? null };
      captureKey.current =
        noteId === null
          ? (local?.record.creation?.key ?? local?.record.captureKey ?? crypto.randomUUID())
          : null;
      replacementSource.current = null;
      recoveredCopy.current = local;
      setEditorKey((key) => key + 1);
      setEditorValid(true);
      setSaved(null);
      setActiveSourceTarget(null);
      resetSelectionState();
      setDraft(
        local?.record.input ?? {
          title: "",
          content: emptyNoteDocument(),
          createdAt: new Date().toISOString(),
        },
      );
      setPendingCreation(local?.record.creation ?? null);
    },
    [resetSelectionState],
  );

  const recoverMissingNote = useCallback(
    (id: string) => {
      const local = deviceDrafts?.read(id);
      if (!local) return false;
      openDeviceDraft(local, id);
      setSaveState("missing");
      return true;
    },
    [deviceDrafts, openDeviceDraft],
  );

  const attachSnapshot = useCallback((snapshot: NoteSnapshot) => {
    setNotes((current) => {
      const summary = toSummary(snapshot.note);
      return current.some((note) => note.id === summary.id)
        ? current.map((note) => (note.id === summary.id ? summary : note))
        : [summary, ...current];
    });
    setSaved(snapshot);
    replaceNotePath(snapshot.note.id);
  }, []);

  const applySnapshot = useCallback(
    (snapshot: NoteSnapshot, recover = true) => {
      const serverDraft = {
        title: snapshot.note.title,
        content: snapshot.note.content,
        createdAt: snapshot.note.createdAt,
      };
      const local = recover ? deviceDrafts?.read(snapshot.note.id) : null;
      const restore = local && !sameContent(local.record.input, serverDraft);
      if (local && !restore) deviceDrafts?.retire(local);
      deviceBase.current = {
        id: snapshot.note.id,
        etag: restore ? local.record.etag : snapshot.etag,
      };
      recoveredCopy.current = restore ? local : null;
      captureKey.current = null;
      replacementSource.current = null;
      setEditorKey((key) => key + 1);
      setEditorValid(true);
      setDraft(restore ? local.record.input : serverDraft);
      attachSnapshot(snapshot);
      resetSelectionState();
      if (restore && local.record.etag !== snapshot.etag) setSaveState("conflict");
    },
    [deviceDrafts, resetSelectionState, attachSnapshot],
  );

  const reconcileMountedDraft = useEffectEvent((snapshot: NoteSnapshot) => {
    const matchesServer = valid && draft && sameContent(draft, snapshot.note);
    const currentBase = deviceBase.current;
    const sameRevision = currentBase.etag === snapshot.etag;
    if (matchesServer) currentBase.etag = snapshot.etag;
    attachSnapshot(snapshot);
    setSaveState(sameRevision || matchesServer ? "idle" : "conflict");
  });

  useEffect(() => {
    let active = true;
    function recoverBootstrapDraft(id: string | null) {
      if (!verifiedForDeviceRecovery.current) return false;
      if (displayedBootstrapDraft.current) return true;
      const local = deviceDrafts?.read(id);
      if (!local) return false;
      displayedBootstrapDraft.current = true;
      openDeviceDraft(local, id);
      return true;
    }

    void (async () => {
      let list: NoteSummary[];
      try {
        list = await store.list();
      } catch (error) {
        if (active) {
          const kind = classifyFailure(error);
          if (kind === "failed")
            recoverBootstrapDraft(parseInternalNoteHref(window.location.pathname));
          // A failure of the list endpoint cannot establish that the selected note was deleted.
          setLoadState(kind === "missing" && displayedBootstrapDraft.current ? "failed" : kind);
          if (kind === "unauthenticated") clearPrivateCache();
        }
        return;
      }
      if (!active) return;
      setNotes(list);
      setLoadState("ready");
      const requestedId = parseInternalNoteHref(window.location.pathname);
      if (!requestedId) {
        // A retry can keep the mounted new draft, including its undo history and creation key.
        const local = deviceDrafts?.read(null);
        if (displayedBootstrapDraft.current || local || (!list.length && deviceDrafts)) {
          if (!displayedBootstrapDraft.current) openDeviceDraft(local ?? null, null);
          displayedBootstrapDraft.current = false;
          bootstrapPending.current = false;
          return;
        }
      }
      const id = requestedId ?? list[0]?.id;
      if (!id) {
        bootstrapPending.current = false;
        return;
      }
      busyRef.current = true;
      setOpeningId(id);
      try {
        const snapshot = await store.read(id);
        if (active) {
          const keepMountedDraft = displayedBootstrapDraft.current && deviceBase.current.id === id;
          bootstrapPending.current = false;
          displayedBootstrapDraft.current = false;
          if (keepMountedDraft) {
            // Reconcile the server revision without replacing edits held only in the editor.
            reconcileMountedDraft(snapshot);
          } else applySnapshot(snapshot);
        }
      } catch (error) {
        if (active) {
          const kind = classifyFailure(error);
          if (kind === "unauthenticated") clearPrivateCache();
          if (kind === "failed" && requestedId && recoverBootstrapDraft(id)) {
            setLoadState("failed");
            return;
          }
          const keepMountedDraft = displayedBootstrapDraft.current && deviceBase.current.id === id;
          bootstrapPending.current = false;
          displayedBootstrapDraft.current = false;
          if (kind === "missing") {
            setNotes((current) =>
              current.some((note) => note.id === id)
                ? current.filter((note) => note.id !== id)
                : current,
            );
            if (requestedId) {
              if (keepMountedDraft) setSaveState("missing");
              else if (!recoverMissingNote(id)) {
                setUnavailableLinkNotice(
                  "This source note is unavailable. It may have been deleted or belongs to another account.",
                );
              }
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
  }, [
    store,
    loadAttempt,
    applySnapshot,
    clearPrivateCache,
    deviceDrafts,
    openDeviceDraft,
    recoverMissingNote,
  ]);

  const retireReplacementSource = useCallback(() => {
    if (replacementSource.current) deviceDrafts?.retire(replacementSource.current);
    replacementSource.current = null;
  }, [deviceDrafts]);

  const rememberDraft = useCallback(
    (creation = pendingCreation) => {
      if (!deviceDrafts || !draft || !valid) return false;
      const base = deviceBase.current;
      const stored = deviceDrafts.write(base.id, {
        input: draft,
        etag: base.etag,
        creation: base.id ? null : creation,
        captureKey: base.id ? undefined : (captureKey.current ??= crypto.randomUUID()),
      });
      if (stored && base.id === null) retireReplacementSource();
      return stored;
    },
    [deviceDrafts, draft, pendingCreation, retireReplacementSource, valid],
  );

  function discardDeviceDraft() {
    deviceDrafts?.clear(deviceBase.current.id);
    if (recoveredCopy.current) deviceDrafts?.retire(recoveredCopy.current);
    recoveredCopy.current = null;
  }

  useLayoutEffect(() => {
    if (!deviceDrafts || !draft) return;
    const needsLocalCopy = dirty || pendingCreation !== null;
    const stored = needsLocalCopy && rememberDraft();
    if (!needsLocalCopy) deviceDrafts.clear(deviceBase.current.id);
    if (!needsLocalCopy || stored) {
      if (rehomedCreation.current) {
        deviceDrafts.clear(null);
        rehomedCreation.current = false;
      }
      if (recoveredCopy.current)
        deviceDrafts.retire(
          recoveredCopy.current,
          needsLocalCopy ? { target: deviceBase.current.id } : undefined,
        );
      recoveredCopy.current = null;
    }
    // Persist before a navigation or reload can run. Only the indicator can wait.
    let active = true;
    queueMicrotask(() => {
      if (active) setDraftOnDevice(stored);
    });
    return () => {
      active = false;
    };
  }, [deviceDrafts, draft, dirty, pendingCreation, rememberDraft, saved]);

  const hasDraft = draft !== null;
  const readStashedDraft = useCallback(() => {
    if (!deviceDrafts) return null;
    const activeId = deviceBase.current.id;
    const local = deviceDrafts.read(null, { skipOwned: hasDraft && activeId === null });
    if (local) return { id: null, draft: local };
    if (loadState !== "ready" || bootstrapPending.current) return null;
    return deviceDrafts.readUnlisted(new Set(notes.map(({ id }) => id)), activeId);
  }, [deviceDrafts, hasDraft, loadState, notes]);

  useEffect(() => {
    if (!deviceDrafts) return;
    let active = true;
    const refreshStashedDraft = () => setHasStashedDraft(Boolean(readStashedDraft()));
    queueMicrotask(() => {
      if (active) refreshStashedDraft();
    });
    window.addEventListener("storage", refreshStashedDraft);
    return () => {
      active = false;
      window.removeEventListener("storage", refreshStashedDraft);
    };
  }, [deviceDrafts, draftOnDevice, editorKey, readStashedDraft, saved?.note.id]);

  const retryBootstrap = useCallback(() => {
    if (!requestsEnabled) return;
    setLoadState("loading");
    setLoadAttempt((attempt) => attempt + 1);
  }, [requestsEnabled]);

  useEffect(() => {
    const reconnect = () => {
      setOnline(true);
      setSaveState((state) => (state === "failed" ? "idle" : state));
      if (loadState === "failed" && bootstrapPending.current) retryBootstrap();
    };
    const disconnect = () => setOnline(false);
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", disconnect);
    return () => {
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", disconnect);
    };
  }, [loadState, retryBootstrap]);

  useEffect(() => {
    if (!dirty && saveState !== "saving" && pendingCreation === null) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (rememberDraft()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, saveState, pendingCreation, rememberDraft]);

  const deleteRecoveryFocus = useCallback(() => {
    return deleteNotice !== null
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
  }, [deleteFailure, deleteNotice]);

  useEffect(() => {
    const target = deleteRecoveryFocus();
    if (!target) return;
    const frame = requestAnimationFrame(() => target.focus());
    return () => cancelAnimationFrame(frame);
  }, [deleteRecoveryFocus]);

  useLayoutEffect(() => {
    if (unavailableLinkNotice) unavailableLinkRef.current?.focus();
  }, [unavailableLinkNotice]);

  async function openNote(
    id: string,
    compare = false,
    sourceTarget?: SourceTarget,
    linkedSource = false,
  ) {
    if (!requestsEnabled || busyRef.current || loadState === "loading") return;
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
      if (!mounted.current) return;
      if (compare) setComparison(snapshot);
      else {
        setUnavailableSourceTarget(null);
        setActiveSourceTarget(sourceTarget ?? null);
        applySnapshot(snapshot);
        if (!sourceTarget) requestAnimationFrame(() => titleRef.current?.focus());
      }
    } catch (error) {
      if (!mounted.current) return;
      const kind = classifyFailure(error);
      if (kind === "unauthenticated") clearPrivateCache();
      if (kind === "missing") {
        setNotes((current) => current.filter((note) => note.id !== id));
        if (!compare && id !== deviceBase.current.id && recoverMissingNote(id)) return;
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
      !canSubmit ||
      (!online && !example) ||
      (loadState !== "ready" && bootstrapPending.current) ||
      (deviceBase.current.id !== null && !saved) ||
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
    // A failed read of another note is still unresolved; keep its retry while this note saves.
    setReadFailure((current) => (current && current.id !== saved?.note.id ? current : null));
    setDeleteNotice(null);
    let savedId = saved?.note.id;
    try {
      let result: NoteSnapshot;
      if (saved) {
        const checkpoint = aiCheckpoint.current;
        result = await store.update(
          saved.note.id,
          { title: snapshot.title, content: snapshot.content },
          saved.etag,
          checkpoint ? { ai: true } : undefined,
        );
        if (aiCheckpoint.current === checkpoint) aiCheckpoint.current = null;
      } else {
        const creation = pendingCreation ?? {
          key: (captureKey.current ??= crypto.randomUUID()),
          input: snapshot,
        };
        rememberDraft(creation);
        setPendingCreation(creation);
        result = await store.create(creation.input, creation.key);
        if (!mounted.current) return;
        retireReplacementSource();
        // Keep the recovered identity even if saving the newer edits subsequently fails.
        savedId = result.note.id;
        deviceBase.current = { id: result.note.id, etag: result.etag };
        rehomedCreation.current = true;
        setSaved(result);
        replaceNotePath(result.note.id);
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
      if (!mounted.current) return;
      deviceBase.current = { id: result.note.id, etag: result.etag };
      setNotes((current) => [
        toSummary(result.note),
        ...current.filter((note) => note.id !== result.note.id),
      ]);
      setSaved(result);
      replaceNotePath(result.note.id);
      setJustSaved(result);
      // Advance the identity/ETag, but acknowledge only the submitted text, not newer edits.
      setDraft((current) => (current ? { ...current, createdAt: result.note.createdAt } : current));
      setSaveState("idle");
      setDeleteFailure(null);
      setDeleteNotice(null);
      return result;
    } catch (error) {
      if (!mounted.current) return;
      const kind = classifyFailure(error);
      setSaveState(kind);
      if (kind === "forbidden") setWritesForbidden(true);
      if (kind === "missing" && savedId)
        setNotes((current) => current.filter((note) => note.id !== savedId));
      if (kind === "unauthenticated") clearPrivateCache();
    } finally {
      busyRef.current = false;
      if (mounted.current) setSavingSnapshot(null);
    }
  }, [
    draft,
    online,
    example,
    loadState,
    rememberDraft,
    retireReplacementSource,
    pendingCreation,
    dirty,
    canSubmit,
    saved,
    saveState,
    store,
    writeBlocked,
    deleteFailure,
    clearPrivateCache,
  ]);

  useEffect(() => {
    if (
      !deviceDrafts ||
      !online ||
      !dirty ||
      !canSubmit ||
      busy ||
      writeBlocked ||
      loadState !== "ready" ||
      saveState !== "idle" ||
      deleteFailure !== null ||
      pending ||
      deleteOpen
    )
      return;
    const timer = window.setTimeout(() => void save(), 650);
    return () => window.clearTimeout(timer);
  }, [
    deviceDrafts,
    online,
    dirty,
    canSubmit,
    busy,
    writeBlocked,
    loadState,
    saveState,
    deleteFailure,
    pending,
    deleteOpen,
    save,
  ]);

  const scopedBlocks = askSelection?.editor === editorKey ? askSelection.blockIds : null;
  function askAtlasToEdit(blockIds: string[]) {
    if (blockIds.length === 0) return;
    setAskSelection({
      editor: editorKey,
      blockIds: blockIds.slice(0, NOTE_EDIT_LIMITS.selectionBlocks),
    });
    requestAnimationFrame(() => askInputRef.current?.focus());
  }

  /**
   * Sends a question or a change request from the note. Atlas reads the saved note, so a note
   * with unsaved edits is saved first and the question waits until the text it was asked about
   * is saved: a proposal written against older text would arrive out of date, or miss a block
   * the user just added. A note without unsaved edits sends at once.
   */
  function askFromNote(text: string) {
    const selection = scopedBlocks ? { blockIds: scopedBlocks } : undefined;
    const ask = {
      text,
      focusNoteId: saved?.note.id,
      ...(saved && selection ? { selection } : {}),
    };
    // Queued at once, even while it waits: chat ties it to the conversation open now, and never
    // sends it into another one the user opens while the note saves.
    setAsks((queued) => [...queued, ask]);
    if (saved && dirty)
      setWaitingAsk({ ask, submitted: saveState === "saving" ? savingSnapshot : null });
    else releaseAsk(ask);
  }

  /** A quick action sends its own prompt without discarding a question already typed. */
  function releaseAsk(ask: NoteAsk) {
    setAskText((current) => (current.trim() === ask.text ? "" : current));
    setAskSelection(null);
    // A question from the note is answered beside it, whatever view chat was last left in.
    setChatPresentation("dock");
    openChat();
  }

  /** A waiting Ask that will not be sent leaves the queue; its text stays in the Ask bar. */
  function withdrawAsk(ask: NoteAsk) {
    setWaitingAsk((current) => (current?.ask === ask ? null : current));
    setAsks((queued) => queued.filter((queuedAsk) => queuedAsk !== ask));
  }

  /**
   * Moves a waiting question on once nothing else is in flight: it waits for a save already
   * running, saves edits typed since, and is sent when the note has no unsaved edits. When the
   * save fails or cannot run, nothing is sent: the question and its selection stay in the Ask
   * bar, and the save status says what went wrong.
   */
  const advanceWaitingAsk = useEffectEvent(() => {
    if (!waitingAsk || !draft || busy || busyRef.current || pending || deleteOpen) return;
    const { ask, submitted } = waitingAsk;
    if (!dirty && saved?.note.id === ask.focusNoteId) {
      setWaitingAsk(null);
      releaseAsk(ask);
      return;
    }
    if (
      saved?.note.id !== ask.focusNoteId ||
      (submitted && (saveState !== "idle" || sameContent(draft, submitted)))
    ) {
      // The note it was asked about is no longer open, or the save it waited for failed. A save
      // that went through yet left this same text unsaved is not repeated in a loop either.
      withdrawAsk(ask);
      return;
    }
    setWaitingAsk({ ask, submitted: draft });
    void save().then((result) => {
      // A save that cannot run changes no state this waits on, so it gives the question back here.
      if (!result && mounted.current) withdrawAsk(ask);
    });
  });
  useEffect(() => {
    if (!waitingAsk) return;
    const frame = requestAnimationFrame(() => advanceWaitingAsk());
    return () => cancelAnimationFrame(frame);
  }, [waitingAsk, busy, dirty, saveState, saved, pending, deleteOpen]);

  /** From chat: show a pending proposal in its note, opening the note when needed. */
  function reviewNoteEditInNote(edit: ChatNoteEdit) {
    const noteId = edit.proposal.noteId.toLowerCase();
    setRequestedReview({
      messageId: edit.messageId,
      newest: chatNoteEdits.findLast((other) => other.proposal.noteId.toLowerCase() === noteId)
        ?.messageId,
    });
    // A review changes the user's own text: show it in "My notes".
    setNoteMode("plain");
    // The review bar lives beside the note, which a touch layout or fullscreen chat covers.
    if (!desktop) setChatOpen(false);
    else setChatPresentation("dock");
    if (edit.proposal.noteId.toLowerCase() !== saved?.note.id.toLowerCase())
      requestOpenLinkedNote(edit.proposal.noteId);
    else requestAnimationFrame(() => pendingNoteEdits?.focusEditor());
  }

  // Tell chat what became of the proposal under review. This is bookkeeping for the chat
  // record: the note itself is written only by the save path, under the note's If-Match.
  const reviewReports = useRef<{ sent: Record<string, string>; queue: Promise<unknown> }>({
    sent: {},
    queue: Promise.resolve(),
  });
  useEffect(() => {
    if (
      !conversations?.reviewNoteEdit ||
      !review ||
      review.editor !== editorKey ||
      pendingNoteEdits?.proposalKey !== review.messageId
    )
      return;
    const { accepted, rejected, changes } = pendingNoteEdits;
    const outcome: NoteEditReview =
      accepted > 0
        ? { status: "applied", accepted, rejected }
        : changes.length === 0
          ? { status: "dismissed", accepted: 0, rejected }
          : { status: "pending", accepted: 0, rejected: 0 };
    const key = JSON.stringify(outcome);
    const reports = reviewReports.current;
    const { conversationId, messageId, proposal } = review;
    if (
      (reports.sent[messageId] ??
        JSON.stringify({ status: "pending", accepted: 0, rejected: 0 })) === key
    )
      return;
    if (accepted > 0) aiCheckpoint.current = messageId + ":" + accepted;
    reports.sent[messageId] = key;
    setNoteEditReviews((current) => ({
      ...current,
      [messageId]: { ...proposal, state: outcome.status, accepted, rejected: outcome.rejected },
    }));
    // In order: a later outcome must not be overtaken by an earlier one still in flight. The
    // chat record is advisory, so a failed report is dropped: the note is unaffected and chat
    // keeps showing what the user did in this session.
    reports.queue = reports.queue
      .then(() => conversations.reviewNoteEdit?.(conversationId, messageId, outcome))
      .catch(() => undefined);
  }, [conversations, review, editorKey, pendingNoteEdits]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (
        key === "k" &&
        !event.defaultPrevented &&
        !pending &&
        !deleteOpen &&
        workspaceRef.current?.dataset.chatView !== "fullscreen" &&
        event.target instanceof Element &&
        !event.target.closest(
          ".ai-draft-panel, .chat-workspace, input, textarea, [contenteditable], [role='dialog'], [role='alertdialog']",
        )
      ) {
        event.preventDefault();
        newNoteRef.current?.click();
        return;
      }
      if (key !== "s") return;
      event.preventDefault();
      if (
        !pending &&
        !deleteOpen &&
        !(
          event.target instanceof Element &&
          event.target.closest(".chat-workspace, .ai-draft-panel, .enhanced-note")
        )
      )
        void save();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [save, pending, deleteOpen]);

  function select(selection: Selection, discard = false) {
    if (!requestsEnabled) return;
    if (discard || selection.kind === "replace") discardDeviceDraft();
    setPending(null);
    if (selection.kind === "read") {
      void openNote(selection.id, false, selection.sourceTarget, selection.linkedSource ?? false);
      return;
    }
    setUnavailableSourceTarget(null);
    setUnavailableLinkNotice(null);
    if (selection.kind === "replace") applySnapshot(selection.snapshot, false);
    else {
      const stashed = selection.kind === "recover-new" ? readStashedDraft() : null;
      if (selection.kind === "recover-new" && !stashed) return;
      if (!stashed?.id) deviceDrafts?.reserveNewSlot();
      openDeviceDraft(stashed?.draft ?? null, stashed?.id ?? null);
      if (stashed?.id) {
        // The list can lag another tab. Reconcile the selected copy with its own endpoint.
        displayedBootstrapDraft.current = true;
        bootstrapPending.current = true;
        if (online) retryBootstrap();
        else setLoadState("failed");
      }
    }
    requestAnimationFrame(() => titleRef.current?.focus());
  }

  // The Enhanced layer is created further down; the selection gate reads it at call time.
  const enhancedRef = useRef<{ dirty: boolean; flush: () => Promise<boolean> } | null>(null);
  function requestSelection(selection: Selection, enhancedKept = false) {
    if (
      busyRef.current ||
      loadState === "loading" ||
      blocked ||
      (selection.kind === "read" &&
        selection.id === saved?.note.id &&
        selection.sourceTarget === undefined)
    )
      return;
    const request = ++selectionRequest.current;
    setAfterSave(null);
    // Hand edits of Enhanced have no copy on this device: they are saved before the note is
    // left, and a save that fails asks instead of dropping them.
    const layer = enhancedRef.current;
    if (!enhancedKept && layer?.dirty) {
      void layer.flush().then((kept) => {
        if (!mounted.current || request !== selectionRequest.current) return;
        if (kept) requestSelectionRef.current(selection, true);
        else setPending(selection);
      });
      return;
    }
    if (dirty || pendingCreation !== null) {
      if (
        selection.kind !== "replace" &&
        !(selection.kind === "read" && selection.id === deviceBase.current.id) &&
        rememberDraft()
      ) {
        if (dirty && online && saveState === "idle" && !writeBlocked && deleteFailure === null) {
          void save().then(() => {
            if (mounted.current && request === selectionRequest.current)
              setAfterSave({ selection, request });
          });
        } else select(selection);
      } else setPending(selection);
    } else select(selection);
  }

  const requestSelectionRef = useRef<typeof requestSelection>(() => {});
  const selectNoteRef = useRef<(noteId: string) => void>(() => {});
  const selectNote = useCallback((noteId: string) => selectNoteRef.current(noteId), []);
  useEffect(() => {
    requestSelectionRef.current = requestSelection;
    selectNoteRef.current = (noteId) => requestSelection({ kind: "read", id: noteId });
  });

  /** A note chosen while a save or an opening was in flight; opened once that settles. */
  const queuedNoteId = useRef<string | null>(null);
  useEffect(() => {
    if (busy || queuedNoteId.current === null) return;
    const id = queuedNoteId.current;
    queuedNoteId.current = null;
    selectNote(id);
  }, [busy, selectNote]);

  const completeSelection = useEffectEvent(
    ({ selection, request }: NonNullable<typeof afterSave>) => {
      if (
        request !== selectionRequest.current ||
        busyRef.current ||
        blocked ||
        pending ||
        deleteOpen
      )
        return;
      setAfterSave(null);
      if (saveState !== "idle" && saveState !== "failed") return;
      if (dirty && !rememberDraft()) setPending(selection);
      else select(selection);
    },
  );

  useEffect(() => {
    if (!afterSave || busy || blocked || pending || deleteOpen) return;
    const frame = requestAnimationFrame(() => completeSelection(afterSave));
    return () => cancelAnimationFrame(frame);
  }, [afterSave, busy, blocked, pending, deleteOpen]);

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
    requestSelection({ kind: "read", id: normalizedId, linkedSource: true });
  }

  function requestOpenSource(target: SourceTarget) {
    if (!requestsEnabled || busyRef.current || blocked) return;
    if (target.deleted) {
      setActiveSourceTarget(null);
      setUnavailableSourceTarget(target);
      return;
    }
    // A cited passage is the user's own text: show it in "My notes".
    setNoteMode("plain");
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

  /** Opening the library re-reads the list, so notes saved elsewhere appear without a reload. */
  function refreshLibrary() {
    if (!requestsEnabled || loadState !== "ready" || busyRef.current) return;
    const shown = notes;
    const epoch = privateCacheEpoch.current;
    void store.list().then(
      (list) => {
        // A list changed here meanwhile (a save, a delete) is newer than this read.
        if (epoch === privateCacheEpoch.current)
          setNotes((current) => (current === shown ? list : current));
      },
      () => undefined,
    );
  }

  async function recheckTitles(ids: string[]) {
    const epoch = privateCacheEpoch.current;
    const checked = new Set(notes.filter((note) => ids.includes(note.id)));
    try {
      const list = await store.list();
      if (!mounted.current || epoch !== privateCacheEpoch.current) return;
      const fresh = new Map(list.map((note) => [note.id, note]));
      // Only reconcile the exact rows searched. Preserve edits made while the request ran.
      setNotes((current) =>
        current.flatMap((note) => (checked.has(note) ? (fresh.get(note.id) ?? []) : note)),
      );
    } catch (error) {
      if (!mounted.current || epoch !== privateCacheEpoch.current) return;
      if (classifyFailure(error) === "unauthenticated") handleSearchUnauthenticated();
    }
  }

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
    const copy = { ...draft, createdAt: new Date().toISOString() };
    if (deviceBase.current.id !== null && deviceDrafts) {
      replacementSource.current =
        deviceDrafts.readOwned(deviceBase.current.id) ?? recoveredCopy.current;
      deviceDrafts.reserveNewSlot();
    }
    captureKey.current = crypto.randomUUID();
    recoveredCopy.current = null;
    deviceBase.current = { id: null, etag: null };
    setSaved(null);
    replaceNotePath();
    setActiveSourceTarget(null);
    setUnavailableSourceTarget(null);
    resetSelectionState();
    setDraft(copy);
    requestAnimationFrame(() => titleRef.current?.focus());
  }

  function removeSelection(remaining: NoteSummary[], removedId: string) {
    discardDeviceDraft();
    deviceBase.current = { id: null, etag: null };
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

  const dismissSource = useCallback(() => {
    setActiveSourceTarget(null);
    setUnavailableSourceTarget(null);
    setReadFailure((current) => (current?.sourceTarget ? null : current));
  }, []);
  // The highlight of an opened source is the whole of its display: Escape or a press in the note
  // puts it away.
  const sourceOpen = activeSourceTarget !== null || unavailableSourceTarget !== null;
  useEffect(() => {
    if (!sourceOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) dismissSource();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [dismissSource, sourceOpen]);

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

  const enhanced = useEnhancedNote({
    client: example ? undefined : organizer,
    note: saved,
    visible: noteMode === "enhanced" && draft !== null,
    enabled: requestsEnabled && !blocked,
    canStart:
      draft !== null &&
      (saved !== null || dirty) &&
      canSubmit &&
      !busy &&
      !writeBlocked &&
      deleteFailure === null &&
      !["creation-conflict", "conflict", "missing"].includes(saveState),
    prepareSource: save,
  });
  useEffect(() => {
    enhancedRef.current = enhanced;
  });

  const [enhanceRequest, setEnhanceRequest] = useState(0);
  const noteModeControls = !example && organizer && (
    <div className="atlas-note-modes" role="group" aria-label="Note mode">
      <Button
        type="button"
        variant="ghost"
        aria-pressed={noteMode === "plain"}
        onClick={() => setNoteMode("plain")}
      >
        My notes
      </Button>
      <Button
        type="button"
        variant="ghost"
        aria-pressed={noteMode === "enhanced"}
        onClick={() => {
          setNoteMode("enhanced");
          setEnhanceRequest((count) => count + 1);
        }}
      >
        <SparkleIcon aria-hidden="true" />
        Enhanced
      </Button>
    </div>
  );

  // Keep the full status in the mounted live region. Use the date slot for a compact visual cue.
  const saveCue =
    !example &&
    noteMode === "plain" &&
    draft &&
    !failed &&
    online &&
    !writeBlocked &&
    !readFailure &&
    !deleteFailure &&
    loadState === "ready" &&
    (saveState === "saving" ? (
      <span aria-hidden="true" className="text-xs text-muted-foreground">
        {savingSnapshot && !sameContent(draft, savingSnapshot)
          ? "Saving · Newer edits pending"
          : "Saving…"}
      </span>
    ) : !busy && canSubmit && dirty && saveState === "idle" ? (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="text-xs text-muted-foreground"
        title="Save note (Ctrl/Cmd+S)"
        aria-keyshortcuts="Control+S Meta+S"
        onClick={() => void save()}
      >
        Save note
      </Button>
    ) : saved && saved === justSaved && status === "Saved" ? (
      <span aria-hidden="true" className="text-xs text-muted-foreground">
        Note saved
      </span>
    ) : null);

  const noteEditedTime = saved && !example && (
    <time
      className="atlas-edited"
      dateTime={saved.note.updatedAt}
      title={formatNoteTimestamp(saved.note.updatedAt)}
      aria-label={`Edited ${formatNoteTimestamp(saved.note.updatedAt)}`}
    >
      <CalendarBlankIcon aria-hidden="true" />
      {editedDate.format(new Date(saved.note.updatedAt))}
    </time>
  );

  return (
    <main
      ref={(element) => {
        workspaceRef.current = element;
        setShell(element);
      }}
      className="notes-workspace workspace-shell atlas-notes-shell"
      data-nav-collapsed={navCollapsed}
      data-note-mode={noteMode}
      data-example={example}
      data-reviewing={reviewing || undefined}
      onFocusCapture={(event) => {
        if (
          lastFocus !== "notes" &&
          event.target instanceof Element &&
          event.target.closest(".workspace-content, .atlas-navigation")
        )
          setLastFocus("notes");
      }}
      onDragStart={markNoteSelection}
      data-chat-view={canShowChat && chatOpen ? presentation : undefined}
    >
      {example && (
        <p className="text-sm text-muted-foreground" role="note">
          Development preview with synthetic notes. Saves last only until reload.
        </p>
      )}
      <div className="notes-body">
        <WorkspaceNavigation
          view={navigatorView}
          collapsed={navCollapsed}
          chatAvailable={Boolean(canShowChat)}
          searchAvailable={Boolean(search && (loadState === "ready" || draft !== null))}
          newNoteDisabled={loadState !== "ready" || busy || blocked}
          chatLauncherRef={chatLauncherRef}
          newNoteRef={newNoteRef}
          onViewChange={(next) => {
            if (next === "notes" && navigatorView !== "notes") refreshLibrary();
            setNavigatorView(next);
            // The library and search replace a full chat; a dock stays where it is.
            if (next && chatOpen && presentation === "fullscreen") setChatOpen(false);
            if (next && !desktop) setNavExpanded(false);
          }}
          threadsRef={setThreadsSlot}
          onToggleNavigation={() => setNavExpanded(navCollapsed)}
          onNewNote={() => {
            requestSelection({ kind: "new" });
            closeNavigatorAfterChoice();
          }}
          onNewChat={() => {
            setNavigatorView(null);
            setChatPresentation("fullscreen");
            openChat();
            chatControlRef.current?.newConversation();
            if (!desktop) setNavExpanded(false);
          }}
          drawer={!desktop}
          account={account}
        />
        {navigatorView === "notes" && (
          <section className="atlas-library" id="atlas-navigator" aria-label="Notes library">
            <NoteList
              notes={notes}
              selectedId={saved?.note.id}
              // A save or an opening settles in a moment and only delays a choice below.
              disabled={
                blocked || !requestsEnabled || loadState === "loading" || refreshing || deleting
              }
              blocked={blocked}
              onRecoverDraft={
                hasStashedDraft
                  ? () => {
                      requestSelection({ kind: "recover-new" });
                      closeNavigatorAfterChoice();
                    }
                  : undefined
              }
              onSelect={(id) => {
                // A save or an opening in flight delays the choice; it never swallows the press.
                if (busy) queuedNoteId.current = id;
                else selectNote(id);
                closeNavigatorAfterChoice();
              }}
            />
          </section>
        )}
        {search && (
          <Dialog.Root
            open={navigatorView === "search"}
            onOpenChange={(open) => setNavigatorView(open ? "search" : null)}
          >
            <Dialog.Portal keepMounted container={shell}>
              <Dialog.Backdrop className="atlas-search-backdrop" />
              <Dialog.Popup
                className="atlas-search-dialog"
                aria-label="Search notes"
                initialFocus={searchInputRef}
              >
                <NoteSearchWorkspace
                  key={searchResetToken}
                  inputRef={searchInputRef}
                  client={search}
                  notes={notes}
                  enabled={navigatorView === "search" && requestsEnabled && !blocked}
                  canOpenSource={!busy}
                  activeSourceTarget={unavailableSourceTarget ?? activeSourceTarget}
                  onOpenSource={(target) => {
                    closeNavigatorAfterChoice();
                    requestOpenSource(target);
                  }}
                  onOpenNote={(id) => {
                    closeNavigatorAfterChoice();
                    requestOpenLinkedNote(id);
                  }}
                  onUnauthenticated={handleSearchUnauthenticated}
                  loadNoteSummary={loadNoteSummary}
                  recheckTitles={recheckTitles}
                />
              </Dialog.Popup>
            </Dialog.Portal>
          </Dialog.Root>
        )}
        <div
          className="workspace-content"
          inert={navigatorView === "notes" || (chatOpen && presentation === "fullscreen")}
        >
          <div className="workspace-save-controls">
            <div className="workspace-save-status">
              {/* Both live regions stay mounted so a status-to-failure switch is announced. */}
              <div>
                <p
                  role="status"
                  data-save-unavailable={recoveryKind === "unavailable" || undefined}
                  className={
                    (
                      failed
                        ? unsavedNotice
                        : status && (!draft || example || recoveryKind === "unavailable")
                    )
                      ? "text-sm"
                      : "sr-only"
                  }
                >
                  {failed ? unsavedNotice : status}
                </p>
                <p role="alert" className={failed ? "text-sm" : "sr-only"}>
                  {failed ? status : null}
                </p>
              </div>
              {draftOwnerId && dirty && !online && (
                <p role="status" className="note-offline-status">
                  {draftOnDevice
                    ? "Offline · Draft on this device"
                    : "Offline · Keep this tab open"}
                </p>
              )}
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
                    if (bootstrapPending.current) retryBootstrap();
                    else void refreshNotes();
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
                  {(example || (saveState === "failed" && !readFailure)) && (
                    <Button
                      disabled={
                        (saved !== null && !dirty) ||
                        busy ||
                        writeBlocked ||
                        deleteFailure !== null ||
                        !canSubmit ||
                        saveState === "creation-conflict" ||
                        saveState === "conflict" ||
                        saveState === "missing"
                      }
                      title="Save (Ctrl/Cmd+S)"
                      onClick={() => void save()}
                    >
                      {example ? "Save" : "Retry save"}
                    </Button>
                  )}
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
          {(loadState === "ready" || draft !== null) && (
            <>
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
            </>
          )}
          <div
            className="note-detail"
            // The note being left is not shown as if it were the one being opened.
            data-opening={openingId !== null && openingId !== saved?.note.id ? "" : undefined}
            aria-busy={openingId !== null || undefined}
          >
            <section
              aria-label="Original note"
              className="note-editor-plane space-y-3"
              onPointerDown={() => {
                if (sourceOpen) dismissSource();
              }}
            >
              {draft && (
                <div className="note-actions-anchor atlas-original-actions">
                  <Menu.Root>
                    <Menu.Trigger
                      ref={noteActionsRef}
                      render={<Button type="button" variant="ghost" size="icon" />}
                      aria-label="Note actions"
                      title="Note actions"
                      disabled={busy || blocked}
                    >
                      <DotsThreeIcon weight="bold" aria-hidden="true" />
                    </Menu.Trigger>
                    <Menu.Portal>
                      <Menu.Positioner align="end" sideOffset={4} className="z-50">
                        <Menu.Popup
                          className="note-actions-menu"
                          finalFocus={deleteOpen || historyOpen ? false : undefined}
                        >
                          {/* Regular strokes read as grey at 16px, so the menu draws its icons bold. */}
                          <IconContext.Provider value={NOTE_MENU_ICONS}>
                            <NoteHistoryMenuItems
                              history={noteMode === "enhanced" ? enhanced.history : noteHistory}
                              disabled={busy || blocked}
                              separator={!!saved || (!example && !!organizer)}
                            />
                            {noteMode === "enhanced" && <EnhancedMenuItems model={enhanced} />}
                            {saved && !example && (noteMode === "plain" || enhanced.current) && (
                              <Menu.Item
                                disabled={
                                  busy || writeBlocked || reviewing || dirty || saveState !== "idle"
                                }
                                onClick={() => setHistoryOpen(true)}
                              >
                                <ClockCounterClockwiseIcon aria-hidden="true" />
                                Version history
                              </Menu.Item>
                            )}
                            {saved && (
                              <>
                                <Menu.Item
                                  onClick={() => {
                                    setNoteInfoOpen(!noteInfoOpen);
                                    if (!noteInfoOpen) {
                                      requestAnimationFrame(() =>
                                        noteInfoRef.current?.scrollIntoView({ block: "nearest" }),
                                      );
                                    }
                                  }}
                                >
                                  <InfoIcon aria-hidden="true" />
                                  {noteInfoOpen ? "Hide note info" : "Note info"}
                                </Menu.Item>
                                <Menu.Item onClick={() => void copyNoteLink(saved.note.id)}>
                                  <LinkSimpleIcon aria-hidden="true" />
                                  Copy note link
                                </Menu.Item>
                                <Menu.Separator className="my-1 border-t border-border" />
                                <Menu.Item
                                  data-destructive=""
                                  disabled={busy || writeBlocked || deleteBlocked}
                                  onClick={() => {
                                    deleteConfirmedRef.current = false;
                                    setDeleteOpen(true);
                                  }}
                                >
                                  <TrashIcon aria-hidden="true" />
                                  Delete note
                                </Menu.Item>
                              </>
                            )}
                          </IconContext.Provider>
                        </Menu.Popup>
                      </Menu.Positioner>
                    </Menu.Portal>
                  </Menu.Root>
                </div>
              )}
              {draft && (
                <div className="atlas-original-heading space-y-3">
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
                  </div>
                  {saved && noteInfoOpen && (
                    <section ref={noteInfoRef} aria-label="Note info" className="note-metadata-bar">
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
                      {generation && (
                        <>
                          {generation.runtimeModelId && (
                            <span className="note-meta-item break-all">
                              <span className="note-meta-label">Model</span>{" "}
                              {generation.runtimeModelId}
                            </span>
                          )}
                          <span className="note-meta-item">
                            <span className="note-meta-label">Generated</span>{" "}
                            <time dateTime={generation.generatedAt}>
                              {formatNoteTimestamp(generation.generatedAt)}
                            </time>
                            {generation.durationMs !== undefined && (
                              <> in {(generation.durationMs / 1000).toFixed(2)} s</>
                            )}
                          </span>
                        </>
                      )}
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
                    </section>
                  )}
                  {copyLinkNotice && copyLinkNotice.noteId === saved?.note.id && (
                    <span role="note" aria-live="polite" className="note-meta-item">
                      {copyLinkNotice.message}
                    </span>
                  )}
                </div>
              )}
              {(draft || loadState === "ready") &&
                (noteEditedTime || noteModeControls || saveCue) && (
                  <div className="note-control-row">
                    {noteModeControls}
                    {saveCue || noteEditedTime}
                  </div>
                )}
              {!example && organizer && (
                <OrganizeWorkspace
                  client={organizer}
                  source={saved}
                  mode={noteMode}
                  enabled={requestsEnabled && !blocked}
                  onCheckNotes={refreshNotes}
                  onSaved={(snapshot) =>
                    setNotes((current) => [
                      toSummary(snapshot.note),
                      ...current.filter((note) => note.id !== snapshot.note.id),
                    ])
                  }
                />
              )}
              {!example && organizer && draft && (
                <EnhancedNoteView
                  model={enhanced}
                  hidden={noteMode !== "enhanced"}
                  startRequest={enhanceRequest}
                  sourceDirty={dirty}
                  sourceSaving={saveState === "saving"}
                  returnFocus={noteActionsRef}
                />
              )}
              {draft && (
                <div className="atlas-original-editor" hidden={noteMode === "enhanced"}>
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
                      onHistoryChange={setNoteHistory}
                      onValidityChange={setEditorValid}
                      onOpenNoteLink={requestOpenLinkedNote}
                      noteId={saved?.note.id}
                      proposal={review?.editor === editorKey ? review.request : undefined}
                      onPendingEditsChange={setPendingNoteEdits}
                      onAskAtlasToEdit={
                        // Only blocks of a saved block document can be named to Atlas.
                        saved && canShowChat && typeof draft.content !== "string"
                          ? askAtlasToEdit
                          : undefined
                      }
                    />
                  </Suspense>
                  {dirty && creationIssue && (
                    <p aria-live="polite" className="text-sm text-muted-foreground">
                      {creationIssue}
                    </p>
                  )}
                  {!valid && (
                    <p role="alert">
                      The text contains unsupported characters or is too long. Use up to 256
                      characters for the title and 100,000 for the content. The current text is only
                      in this tab. Fix or copy it before leaving.
                    </p>
                  )}
                </div>
              )}
            </section>
            {comparison && (
              <Card ref={comparisonRef} className="note-comparison">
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
                    onClick={() => requestSelection({ kind: "replace", snapshot: comparison })}
                  >
                    Use latest version
                  </Button>
                </CardContent>
              </Card>
            )}
            {(draft || saved) && canShowChat && !(chatOpen && !desktop) && !reviewing && (
              <NoteAskBar
                inputRef={askInputRef}
                text={askText}
                onTextChange={setAskText}
                waiting={waitingAsk !== null}
                disabled={!requestsEnabled || writeBlocked}
                selectionCount={scopedBlocks?.length ?? 0}
                onClearSelection={() => setAskSelection(null)}
                onAsk={askFromNote}
                actions={
                  !example && (
                    <>
                      {organizer && noteMode === "plain" && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={!requestsEnabled || blocked}
                          onClick={() => {
                            setNoteMode("enhanced");
                            setEnhanceRequest((count) => count + 1);
                          }}
                        >
                          <SparkleIcon aria-hidden="true" />
                          Enhance notes
                        </Button>
                      )}
                      {NOTE_QUICK_ASKS.map(({ label, text, Icon }) => (
                        <Button
                          key={label}
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={!requestsEnabled || writeBlocked || waitingAsk !== null}
                          onClick={() => askFromNote(text)}
                        >
                          <Icon aria-hidden="true" />
                          {label}
                        </Button>
                      ))}
                    </>
                  )
                }
                leading={
                  !desktop &&
                  search && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="note-ask-action"
                      aria-label="Search notes"
                      onClick={() => {
                        setNavigatorView("search");
                        // Open the keyboard on the query field, not on a button behind the drawer.
                        requestAnimationFrame(() => searchInputRef.current?.focus());
                      }}
                    >
                      <MagnifyingGlassIcon aria-hidden="true" />
                    </Button>
                  )
                }
                trailing={
                  !desktop && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="note-ask-action"
                      aria-label="Write a new note"
                      disabled={loadState !== "ready" || busy || blocked}
                      onClick={() => requestSelection({ kind: "new" })}
                    >
                      <NotePencilIcon aria-hidden="true" />
                    </Button>
                  )
                }
              />
            )}
          </div>
        </div>
        {historyOpen && saved && (
          <VersionHistory
            key={saved.note.id + noteMode}
            store={store}
            note={saved}
            layer={noteMode}
            enhanced={enhanced}
            blocked={busy || writeBlocked || reviewing || dirty || saveState !== "idle"}
            onClose={() => setHistoryOpen(false)}
            onRestore={(snapshot) => select({ kind: "replace", snapshot })}
          />
        )}
        {/* The bar acts on "My notes", so it is shown only while that text is. */}
        {reviewing && pendingNoteEdits && noteMode === "plain" && (
          <PendingReviewBar edits={pendingNoteEdits} />
        )}
        {canShowChat && (
          <ChatWorkspace
            noteEditReviews={noteEditReviews}
            onNoteEditsChange={setChatNoteEdits}
            onReviewNoteEdit={reviewNoteEditInNote}
            focusNote={
              // The server leaves out a deleted note, so chat must not name one known to be gone.
              saved && saveState !== "missing"
                ? { id: saved.note.id, title: saved.note.title, unsaved: dirty }
                : undefined
            }
            onChatNoteSaved={(id) => {
              refreshLibrary();
              if (!desktop || presentation === "fullscreen") closeChat();
              if (busy) queuedNoteId.current = id;
              else requestOpenLinkedNote(id);
            }}
            asks={asks}
            waitingAsk={waitingAsk?.ask}
            onAskStarted={(ask) =>
              setAsks((current) => (current[0] === ask ? current.slice(1) : current))
            }
            cacheResetToken={searchResetToken}
            client={conversations}
            notes={notes}
            enabled={requestsEnabled && !writeBlocked}
            canOpenSource={!busy}
            activeSourceTarget={unavailableSourceTarget ?? activeSourceTarget}
            touch={!desktop}
            historySlot={desktop ? threadsSlot : null}
            controlRef={chatControlRef}
            presentation={presentation}
            compact={!desktop || presentation === "dock"}
            hidden={!chatOpen}
            onClose={closeChat}
            onPresentationChange={(next) => {
              setChatOpen(true);
              setChatPresentation(next);
            }}
            onFocusChat={() => {
              setChatOpen(true);
              if (lastFocus !== "chat") setLastFocus("chat");
            }}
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
                if (pending) select(pending, true);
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
          finalFocus={() =>
            deleteConfirmedRef.current
              ? (deleteRecoveryFocus() ?? false)
              : (noteActionsRef.current ?? newNoteRef.current)
          }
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
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                deleteConfirmedRef.current = true;
                void deleteNote();
              }}
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
