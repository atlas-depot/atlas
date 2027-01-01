import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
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
import { Button } from "@/components/ui/button";
import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ClockCounterClockwise";
import { NotePencilIcon } from "@phosphor-icons/react/dist/csr/NotePencil";
import { NotebookIcon } from "@phosphor-icons/react/dist/csr/Notebook";
import { SidebarSimpleIcon } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import { TrashSimpleIcon } from "@phosphor-icons/react/dist/csr/TrashSimple";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { ArrowsOutSimpleIcon } from "@phosphor-icons/react/dist/csr/ArrowsOutSimple";
import { allowNoteCopy, useNoteTextDrop } from "./note-text-drag";
import "./chat-shell.css";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { CircleNotchIcon } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { StopIcon } from "@phosphor-icons/react/dist/csr/Stop";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { GlobeIcon } from "@phosphor-icons/react/dist/csr/Globe";
import "./chat-content.css";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type {
  Conversation,
  ConversationCitation,
  ConversationMessage,
  ConversationRead,
  ConversationStreamEndReason,
} from "../../shared/conversations";
import type { NoteSummary } from "../../shared/notes";
import {
  describeAssistantMessageState,
  describeConversationRecovery,
  formatConversationLabel,
  type AssistantConversationMessage,
  type ConversationClient,
} from "./conversation-store";
import type { NoteEditProposal, NoteSelection } from "../../shared/note-edits";
import { MarkdownPreview } from "./MarkdownPreview";
import { ChatNoteDraftCard } from "./ChatNoteDraft";
import type { ChatNoteDraftUpdate } from "../../shared/chat-drafts";
import { NoteEditStatus } from "./NoteEditStatus";
import { ResearchRequests } from "./ResearchRequests";
import { classifyFailure } from "./editor-state";
import {
  createCitationSourceTarget,
  formatHeadingPath,
  formatSourceLocation,
  formatSourceRevision,
  type SourceTarget,
} from "./source-location";
import { pollWhileVisible } from "../lib/visible-polling.ts";

type PendingSwitch = { kind: "open"; id: string } | { kind: "new" };

type OpenFailure = {
  id: string;
  kind: "missing" | "failed";
  message: string;
};

type DeleteFailure = {
  id: string;
  message: string;
};

/** Bounds a single catch-up refresh; further pages stay behind the manual control. */
const MAX_HISTORY_CATCH_UP_PAGES = 20;

/** Refresh by id so a newer answer state can never drop messages from loaded pages. */
function mergeConversationMessages(
  current: ConversationMessage[],
  incoming: ConversationMessage[],
): ConversationMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) {
    const prior = byId.get(message.id);
    // A pending history read can finish after Keep draft, Discard or Save.
    const draft = prior?.role === "assistant" ? prior.noteDraft : undefined;
    if (
      message.role === "assistant" &&
      message.noteDraft?.status === "draft" &&
      prior?.role === "assistant" &&
      (!draft || draft.status === "saved" || draft.revision > message.noteDraft.revision)
    ) {
      byId.set(message.id, { ...message, noteDraft: draft });
    } else byId.set(message.id, message);
  }
  return [...byId.values()].sort((left, right) => left.sequence - right.sequence);
}

type Ask = {
  text: string;
  focusNoteId: string | undefined;
  /** Blocks of the focus note the user selected as the scope of a requested change. */
  selection?: NoteSelection;
};

/** A proposal carried by an answer of the open conversation, oldest first when listed. */
export type ChatNoteEdit = {
  conversationId: string;
  messageId: string;
  proposal: NoteEditProposal;
};

/** The note an answer leads with: its saved revision, even while the editor has unsaved edits. */
type FocusNote = { id: string; title: string; unsaved: boolean };

/**
 * Unsent composer text. An Ask offered as a draft keeps the note it was asked from, and the
 * blocks selected there, edited or not, until the text is cleared or sent.
 */
type ComposerDraft = {
  text: string;
  askedFrom?: { noteId: string | undefined; selection?: NoteSelection };
};
const draftOf = ({ text, focusNoteId, selection }: Ask): ComposerDraft => ({
  text,
  askedFrom: { noteId: focusNoteId, ...(selection ? { selection } : {}) },
});

export function ChatWorkspace({
  client,
  cacheResetToken,
  notes,
  enabled,
  canOpenSource,
  activeSourceTarget,
  presentation,
  onPresentationChange,
  compact,
  hidden,
  onClose,
  onFocusChat,
  focusOnOpen,
  onOpenSource,
  onUnauthenticated,
  focusNote,
  asks,
  waitingAsk,
  onAskStarted,
  noteEditReviews,
  onNoteEditsChange,
  onReviewNoteEdit,
  onChatNoteSaved,
  touch = false,
  historySlot = null,
  controlRef,
}: {
  /** A touch layout: one send button, which steers a running answer and offers Queue on a hold. */
  touch?: boolean;
  /** Where the saved conversations are listed instead of inside chat: the app navigation. */
  historySlot?: HTMLElement | null;
  /** Lets the navigation start a new conversation. */
  controlRef?: Ref<{ newConversation: () => void }>;
  /** The saved note open beside chat. */
  focusNote: FocusNote | undefined;
  /** Review outcomes of this session, newer than the loaded history, by message. */
  noteEditReviews?: Readonly<Record<string, NoteEditProposal>>;
  /** Reports the proposals of the open conversation whenever they change. */
  onNoteEditsChange?: (edits: ChatNoteEdit[]) => void;
  /** The user asks to review a pending proposal in its note. */
  onReviewNoteEdit?: (edit: ChatNoteEdit) => void;
  onChatNoteSaved?: (noteId: string) => void;
  /** Questions asked from the note, oldest first. */
  asks: readonly Ask[];
  /**
   * A queued question still waiting for its note to save. It already belongs to the
   * conversation open when it was asked, but it does not start until released.
   */
  waitingAsk?: Ask;
  onAskStarted: (ask: Ask) => void;
  client: ConversationClient;
  cacheResetToken: number;
  notes: NoteSummary[];
  enabled: boolean;
  canOpenSource: boolean;
  activeSourceTarget: SourceTarget | null;
  presentation: "dock" | "fullscreen";
  compact: boolean;
  hidden: boolean;
  onClose: () => void;
  onFocusChat: () => void;
  focusOnOpen: boolean;
  onPresentationChange: (mode: "dock" | "fullscreen") => void;
  onOpenSource: (target: SourceTarget) => void;
  onUnauthenticated: () => void;
}) {
  const composerId = useId();
  const historyId = useId();
  const [compactHistoryOpen, setCompactHistoryOpen] = useState(false);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const sendRef = useRef<HTMLButtonElement>(null);
  const sendHoldRef = useRef<{ timer: number | null; held: boolean; openedAt: number }>({
    timer: null,
    held: false,
    openedAt: 0,
  });
  const [railOpen, setRailOpen] = useState(true);
  const historyOpen = historySlot ? false : compact ? compactHistoryOpen : railOpen;
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const focusHistoryToggle = useRef(false);
  const attachHistoryToggle = useCallback((button: HTMLButtonElement | null) => {
    if (!button && historyToggleRef.current === document.activeElement) {
      focusHistoryToggle.current = true;
    }
    historyToggleRef.current = button;
  }, []);
  function toggleHistory() {
    focusHistoryToggle.current = true;
    if (compact) setCompactHistoryOpen(!compactHistoryOpen);
    else setRailOpen(!railOpen);
  }
  useLayoutEffect(() => {
    if (focusHistoryToggle.current) {
      focusHistoryToggle.current = false;
      historyToggleRef.current?.focus();
    }
  }, [historyOpen, compact]);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [listState, setListState] = useState<"loading" | "ready" | "failed">("loading");
  const [listNextCursor, setListNextCursor] = useState<string | null>(null);
  const [listAttempt, setListAttempt] = useState(0);
  const [loadingMoreConversations, setLoadingMoreConversations] = useState(false);
  const [listPageError, setListPageError] = useState<string | null>(null);

  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const messagesBodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = transcriptRef.current;
    const body = messagesBodyRef.current;
    if (!viewport || !body) return;
    let followLatest = true;
    let lastTop = viewport.scrollTop;
    const follow = () => {
      if (followLatest && viewport.clientHeight) {
        viewport.scrollTop = viewport.scrollHeight;
        lastTop = viewport.scrollTop;
      }
    };
    const trackPosition = () => {
      if (viewport.clientHeight && viewport.scrollTop !== lastTop) {
        lastTop = viewport.scrollTop;
        followLatest = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 4;
      }
    };
    // The running turn, its permission card, and the composer can resize independently.
    const observer = new ResizeObserver(follow);
    observer.observe(body);
    observer.observe(viewport);
    viewport.addEventListener("scroll", trackPosition);
    follow();
    return () => {
      viewport.removeEventListener("scroll", trackPosition);
      observer.disconnect();
    };
  }, [activeConversationId]);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [activeRead, setActiveRead] = useState<ConversationRead | null>(null);
  // On touch one button sends: it steers a running answer, and a hold offers Queue.
  const sendChoice = touch && Boolean(activeRead?.activeTurn);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [messagesNextCursor, setMessagesNextCursor] = useState<string | null>(null);
  const [loadingMoreMessages, setLoadingMoreMessages] = useState(false);
  const [openFailure, setOpenFailure] = useState<OpenFailure | null>(null);

  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const [actionFailure, setActionFailure] = useState<string | null>(null);
  const [historyRefreshPending, setHistoryRefreshPending] = useState(false);
  // Live model text of the running turn, kept only in memory. The polled turn and the
  // stored answer stay authoritative.
  const [livePreview, setLivePreview] = useState<{
    conversationId: string;
    turnId: string;
    text: string;
  } | null>(null);
  const [historyFailure, setHistoryFailure] = useState<string | null>(null);

  const [composer, setComposer] = useState<ComposerDraft>({ text: "" });
  const unsentMessage = composer.text;
  // History resumes the thread, not the editor behind it. Explicit Ask requests still carry
  // their own note, and opening a citation should not silently steer the next follow-up.
  const [fromHistory, setFromHistory] = useState(false);
  /** "Answer without this note" holds for the note open when it was chosen. */
  const [focusDismissal, setFocusDismissal] = useState<{ openNoteId: string | undefined } | null>(
    null,
  );
  if (focusDismissal && focusDismissal.openNoteId !== focusNote?.id) setFocusDismissal(null);
  /** The note a draft's answer leads with. Only a note that still exists is named or sent. */
  const resolveFocus = (draft: ComposerDraft): FocusNote | undefined => {
    if (!draft.askedFrom) return fromHistory || focusDismissal ? undefined : focusNote;
    const id = draft.askedFrom.noteId;
    if (id === undefined) return undefined;
    if (id === focusNote?.id) return focusNote;
    const summary = notes.find((note) => note.id === id);
    return summary ? { id, title: summary.title, unsaved: false } : undefined;
  };
  const nextFocus = resolveFocus(composer);
  const focusLineId = useId();
  const startedAsk = useRef<Ask | undefined>(undefined);
  /** Counts the times the open conversation was left, so a queued Ask can tell it was asked elsewhere. */
  const conversationLeftRef = useRef(0);
  const askOriginRef = useRef(new WeakMap<Ask, number>());
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteFailure, setDeleteFailure] = useState<DeleteFailure | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);

  const [cachedNoteTitles, setCachedNoteTitles] = useState<Record<string, string>>({});

  const enabledRef = useRef(enabled);
  const listRequestIdRef = useRef(0);
  const openRequestIdRef = useRef(0);
  const activeConversationIdRef = useRef<string | null>(null);
  const deletedIdsRef = useRef<Set<string>>(new Set());
  const locallyCreatedIdsRef = useRef<Set<string>>(new Set());
  const turnRefreshBusyRef = useRef(false);
  const turnRefreshAgainRef = useRef<string | null>(null);
  const actionGenerationRef = useRef(0);
  const messagesRef = useRef<ConversationMessage[]>([]);
  const historyCursorRef = useRef<string | undefined>(undefined);
  const activeReadRef = useRef<ConversationRead | null>(null);
  const listInitializedRef = useRef(false);
  const deleteRequestIdRef = useRef(0);
  /** The latest open request, so an interrupted open can tell itself from a superseded one. */
  const latestOpenRequestRef = useRef<number | null>(null);

  const invalidateActive = useCallback(() => {
    openRequestIdRef.current += 1;
    actionGenerationRef.current += 1;
    setOpeningId(null);
    setCreating(false);
    setSending(false);
    setActing(false);
    setLoadingMoreMessages(false);
  }, []);

  const isCurrentOpenRequest = useCallback(
    (requestId: number, conversationId?: string) =>
      requestId === openRequestIdRef.current &&
      enabledRef.current &&
      (conversationId === undefined || !deletedIdsRef.current.has(conversationId)),
    [],
  );

  async function commitDraft(message: AssistantConversationMessage, update: ChatNoteDraftUpdate) {
    const id = activeConversationId;
    if (!enabledRef.current || !id || !client.updateNoteDraft)
      throw new Error("Unavailable draft.");
    const requestId = openRequestIdRef.current;
    try {
      const noteDraft = await client.updateNoteDraft(id, message.id, update);
      if (!isCurrentOpenRequest(requestId, id)) throw new Error("Draft save interrupted.");
      messagesRef.current = mergeConversationMessages(messagesRef.current, [
        { ...message, noteDraft: noteDraft ?? undefined },
      ]);
      setMessages(messagesRef.current);
      if (noteDraft?.status === "saved") onChatNoteSaved?.(noteDraft.noteId);
    } catch (error) {
      if (isCurrentOpenRequest(requestId, id) && classifyFailure(error) === "unauthenticated")
        onUnauthenticated();
      throw error;
    }
  }

  function clearHistory() {
    messagesRef.current = [];
    historyCursorRef.current = undefined;
    activeReadRef.current = null;
    setActiveRead(null);
    setLivePreview(null);
    setMessages([]);
    setMessagesNextCursor(null);
    setHistoryRefreshPending(false);
    setHistoryFailure(null);
  }

  /**
   * A session re-check can drop an open in flight. The conversation stays selected, so without
   * a visible state the screen would say nothing is selected while Send still targets it.
   */
  function reportInterruptedOpen(requestId: number, id: string) {
    if (
      latestOpenRequestRef.current !== requestId ||
      activeConversationIdRef.current !== id ||
      activeReadRef.current !== null ||
      deletedIdsRef.current.has(id)
    ) {
      return;
    }
    setOpenFailure({
      id,
      kind: "failed",
      message: "Opening this conversation was interrupted. Try again.",
    });
  }

  /** Keeps the selection ref in step with state so async completions can never act on a stale target. */
  function selectConversation(id: string | null) {
    const previous = activeConversationIdRef.current;
    if (previous !== null && previous !== id) conversationLeftRef.current += 1;
    activeConversationIdRef.current = id;
    setActiveConversationId(id);
    if (id === null) setFromHistory(false);
  }

  // The note workspace shows a pending proposal inside its note; chat only reports them.
  useEffect(() => {
    if (!onNoteEditsChange) return;
    onNoteEditsChange(
      activeConversationId === null
        ? []
        : messages.flatMap((message) =>
            message.role === "assistant" && message.noteEdit
              ? [
                  {
                    conversationId: activeConversationId,
                    messageId: message.id,
                    proposal: message.noteEdit,
                  },
                ]
              : [],
          ),
    );
  }, [messages, activeConversationId, onNoteEditsChange]);

  const pendingSendKeyRef = useRef<{
    conversationId: string | null;
    text: string;
    policy: "queue" | "steer";
    focusNoteId: string | undefined;
    selection: string;
    key: string;
  } | null>(null);
  const pendingCreateKeyRef = useRef<string | null>(null);
  const regenerationKeys = useRef(new Map<string, string>());

  const composerRef = useRef<HTMLTextAreaElement>(null);
  useNoteTextDrop(composerRef);
  const discardCancelRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const newConversationRef = useRef<HTMLButtonElement>(null);
  const retryDeleteRef = useRef<HTMLButtonElement>(null);
  const chatHeadingRef = useRef<HTMLHeadingElement>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const previouslyHidden = useRef(hidden);
  useEffect(() => {
    if (previouslyHidden.current && !hidden && focusOnOpen) chatHeadingRef.current?.focus();
    previouslyHidden.current = hidden;
  }, [hidden, focusOnOpen]);

  useEffect(() => {
    // Focus the committed result, after React has mounted and enabled its control.
    if (deleteFailure) retryDeleteRef.current?.focus();
    // The full desktop chat has no button of its own for a new conversation: the composer is next.
    else if (deleteNotice) (newConversationRef.current ?? composerRef.current)?.focus();
  }, [deleteFailure, deleteNotice]);

  const composerDisabled = !enabled || sending || creating || deletingId !== null;
  const composerFocusPendingRef = useRef(false);
  useEffect(() => {
    // A disabled textarea ignores focus, so wait for the render that enables it.
    if (composerDisabled || !composerFocusPendingRef.current) return;
    composerFocusPendingRef.current = false;
    composerRef.current?.focus();
  }, [composerDisabled]);

  const controlsBusy = composerDisabled || openingId !== null || acting;
  const hasUnsentInput = unsentMessage.trim().length > 0;

  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      listRequestIdRef.current += 1;
      deleteRequestIdRef.current += 1;
      void Promise.resolve().then(() => {
        invalidateActive();
        setDeletingId(null);
        setLoadingMoreConversations(false);
        setLoadingMoreMessages(false);
      });
    }
  }, [enabled, invalidateActive]);

  useEffect(() => {
    if (cacheResetToken === 0) return;
    void Promise.resolve().then(() => {
      invalidateActive();
      clearHistory();
      setConversations([]);
      regenerationKeys.current.clear();
      setCachedNoteTitles({});
      setListNextCursor(null);
      listInitializedRef.current = false;
    });
  }, [cacheResetToken, invalidateActive]);

  useEffect(() => {
    return () => {
      listRequestIdRef.current += 1;
      openRequestIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!hasUnsentInput && !sending && !creating) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsentInput, sending, creating]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const requestId = ++listRequestIdRef.current;
    void (async () => {
      try {
        const result = await client.list({ limit: 50 });
        if (!active || requestId !== listRequestIdRef.current || !enabledRef.current) {
          return;
        }
        const filtered = result.conversations.filter((item) => !deletedIdsRef.current.has(item.id));
        const returnedIds = new Set(filtered.map((item) => item.id));
        for (const createdId of [...locallyCreatedIdsRef.current]) {
          if (returnedIds.has(createdId)) locallyCreatedIdsRef.current.delete(createdId);
        }
        // A conversation created while this request was pending is absent from the
        // response snapshot, so keep it until a later list confirms it exists.
        const hadLoadedList = listInitializedRef.current;
        setConversations((current) => [
          ...current.filter(
            (item) => locallyCreatedIdsRef.current.has(item.id) && !returnedIds.has(item.id),
          ),
          ...filtered,
          ...current.filter(
            (item) =>
              hadLoadedList &&
              !returnedIds.has(item.id) &&
              !locallyCreatedIdsRef.current.has(item.id) &&
              !deletedIdsRef.current.has(item.id),
          ),
        ]);
        if (!hadLoadedList) setListNextCursor(result.nextCursor);
        listInitializedRef.current = true;
        setListState("ready");
        setListPageError(null);
      } catch (error) {
        if (!active || requestId !== listRequestIdRef.current) {
          return;
        }
        if (classifyFailure(error) === "unauthenticated") {
          onUnauthenticated();
          return;
        }
        setListState("failed");
      }
    })();
    return () => {
      active = false;
    };
  }, [client, enabled, listAttempt, onUnauthenticated]);

  /**
   * Continue from the contiguous history boundary, never an optimistically appended
   * send. A bounded catch-up exposes any remaining pages through the manual control.
   */
  const fetchLatestHistory = useCallback(
    async (id: string, fromStart = false) => {
      const current = fromStart ? [] : messagesRef.current;
      let cursor = fromStart ? undefined : historyCursorRef.current;
      let merged = current;
      for (let page = 0; page < MAX_HISTORY_CATCH_UP_PAGES; page += 1) {
        const result = await client.messages(id, { limit: 50, cursor });
        merged = mergeConversationMessages(merged, result.messages);
        if (result.nextCursor === null) {
          return {
            messages: merged,
            nextCursor: null,
            cursor: result.messages.at(-1)?.sequence.toString() ?? cursor,
          };
        }
        cursor = result.nextCursor;
      }
      return { messages: merged, nextCursor: cursor ?? null, cursor };
    },
    [client],
  );

  const commitHistory = useCallback(
    (result: { messages: ConversationMessage[]; nextCursor: string | null; cursor?: string }) => {
      messagesRef.current = mergeConversationMessages(messagesRef.current, result.messages);
      setMessages(messagesRef.current);
      // A late page cannot move the contiguous boundary behind a newer refresh.
      if (Number(result.cursor ?? 0) >= Number(historyCursorRef.current ?? 0)) {
        historyCursorRef.current = result.cursor;
        setMessagesNextCursor(result.nextCursor);
      }
      setHistoryFailure(null);
    },
    [],
  );

  const refreshActiveConversation = useCallback(
    async (id: string) => {
      const requestId = openRequestIdRef.current;
      const actionGeneration = actionGenerationRef.current;
      const stillCurrent = () =>
        actionGeneration === actionGenerationRef.current && isCurrentOpenRequest(requestId, id);
      try {
        const readResult = await client.read(id);
        if (!stillCurrent()) return;
        const previousTurnId = activeReadRef.current?.activeTurn?.id;
        const turnChanged = previousTurnId !== readResult.activeTurn?.id;
        const historyResult =
          turnChanged || historyRefreshPending ? await fetchLatestHistory(id) : null;
        if (!stillCurrent()) return;
        // Publish the read and its history together. Failed history keeps the old
        // running turn visible and polling alive, including between queued turns.
        if (historyResult) commitHistory(historyResult);
        activeReadRef.current = readResult;
        setActiveRead(readResult);
        setHistoryRefreshPending(false);
        setConversations((current) =>
          current.map((item) => (item.id === id ? readResult.conversation : item)),
        );
      } catch (error) {
        if (!stillCurrent()) return;
        const kind = classifyFailure(error);
        if (kind === "unauthenticated") {
          onUnauthenticated();
          return;
        }
        if (kind === "missing") {
          // Stop refreshing a conversation that no longer exists.
          deletedIdsRef.current.add(id);
          setConversations((current) => current.filter((item) => item.id !== id));
          if (activeConversationIdRef.current === id) {
            invalidateActive();
            selectConversation(null);
            clearHistory();
            setOpenFailure({
              id,
              kind: "missing",
              message: "This conversation is no longer available.",
            });
          }
        }
      }
    },
    [
      client,
      fetchLatestHistory,
      commitHistory,
      historyRefreshPending,
      invalidateActive,
      isCurrentOpenRequest,
      onUnauthenticated,
    ],
  );

  const activeTurnRunning = activeRead !== null && activeRead.activeTurn !== null;
  const activeTurnId = activeRead?.activeTurn?.id ?? null;
  const refreshActiveConversationRef = useRef(refreshActiveConversation);
  useEffect(() => {
    refreshActiveConversationRef.current = refreshActiveConversation;
  }, [refreshActiveConversation]);

  // One read at a time. `settled` asks for a read that starts after the answer settled:
  // if one is already in flight it may hold the older state, so a single follow-up runs.
  const refreshTurnRef = useRef((_id: string, _settled: boolean) => {});
  useEffect(() => {
    const run = (id: string, settled: boolean) => {
      if (turnRefreshBusyRef.current) {
        if (settled) turnRefreshAgainRef.current = id;
        return;
      }
      turnRefreshBusyRef.current = true;
      void refreshActiveConversationRef.current(id).finally(() => {
        turnRefreshBusyRef.current = false;
        const again = turnRefreshAgainRef.current;
        turnRefreshAgainRef.current = null;
        if (again !== null && again === activeConversationIdRef.current) run(again, false);
      });
    };
    refreshTurnRef.current = run;
  }, []);

  // A running answer only becomes visible through a new read, so keep the active
  // conversation in sync until the server reports a terminal turn.
  useEffect(() => {
    if (!enabled || activeConversationId === null || (!activeTurnRunning && !historyRefreshPending))
      return;
    const id = activeConversationId;
    return pollWhileVisible(() => {
      refreshTurnRef.current(id, false);
    }, 1_500);
  }, [
    enabled,
    activeConversationId,
    activeTurnRunning,
    historyRefreshPending,
    refreshActiveConversation,
  ]);

  // Shows the running answer as it is written. Polling above keeps running either way, so a
  // stream that fails, is refused or is unsupported only leaves the polled text in place.
  useEffect(() => {
    if (!enabled || activeConversationId === null || activeTurnId === null || !client.stream)
      return;
    const id = activeConversationId;
    const controller = new AbortController();
    let retry: number | undefined;
    let failures = 0;
    const open = async () => {
      let received = false;
      let reason: ConversationStreamEndReason = "closed";
      try {
        reason =
          (await client.stream?.(id, {
            signal: controller.signal,
            onPreview: ({ turnId, text }) => {
              received = true;
              if (turnId === activeTurnId) setLivePreview({ conversationId: id, turnId, text });
            },
          })) ?? "closed";
      } catch {
        reason = "closed";
      }
      if (controller.signal.aborted) return;
      if (reason !== "closed") {
        // The answer settled or nothing runs: read the stored state now instead of waiting.
        // A read already in flight may predate the settle, so one more follows it.
        refreshTurnRef.current(id, true);
        return;
      }
      failures = received ? 0 : failures + 1;
      if (failures > 4) return;
      retry = window.setTimeout(open, received ? 1_000 : 3_000 * 2 ** (failures - 1));
    };
    void open();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [client, enabled, activeConversationId, activeTurnId]);

  function snapshotNoteTitles() {
    setCachedNoteTitles((current) => {
      const next = { ...current };
      for (const note of notes) {
        next[note.id] = note.title.trim() || "Untitled note";
      }
      return next;
    });
  }

  function resolveNoteTitle(noteId: string): string {
    const found = notes.find((item) => item.id === noteId);
    if (found) {
      return found.title.trim() || "Untitled note";
    }
    return cachedNoteTitles[noteId] ?? "Saved note";
  }

  function retryLoadingConversations() {
    if (!enabled) return;
    setListState("loading");
    setListPageError(null);
    setListAttempt((value) => value + 1);
  }

  async function loadOlderConversations() {
    if (!enabledRef.current || !listNextCursor || loadingMoreConversations) return;
    const cursor = listNextCursor;
    const requestId = listRequestIdRef.current;
    setLoadingMoreConversations(true);
    setListPageError(null);
    try {
      const result = await client.list({ limit: 50, cursor });
      if (requestId !== listRequestIdRef.current || !enabledRef.current) return;
      setConversations((current) => {
        const seen = new Set(current.map((item) => item.id));
        const appended = result.conversations.filter(
          (item) => !seen.has(item.id) && !deletedIdsRef.current.has(item.id),
        );
        return [...current, ...appended];
      });
      setListNextCursor(result.nextCursor);
    } catch (error) {
      if (requestId !== listRequestIdRef.current) return;
      if (classifyFailure(error) === "unauthenticated") {
        onUnauthenticated();
        return;
      }
      setListPageError("Could not load older conversations. Try again.");
    } finally {
      if (requestId === listRequestIdRef.current) {
        setLoadingMoreConversations(false);
      }
    }
  }

  async function openConversation(id: string) {
    if (!enabledRef.current || deletedIdsRef.current.has(id)) return;
    invalidateActive();
    const requestId = openRequestIdRef.current;
    latestOpenRequestRef.current = requestId;
    snapshotNoteTitles();
    setDeleteNotice(null);
    setOpenFailure(null);
    setActionFailure(null);
    // Clear previous conversation state immediately so another conversation's cached
    // messages are never displayed while loading or after a missing/failed read.
    selectConversation(id);
    setFromHistory(true);
    setOpeningId(id);
    clearHistory();

    try {
      // A read can publish a completed answer, so history must be requested after it.
      const readResult = await client.read(id);
      if (!isCurrentOpenRequest(requestId, id)) {
        reportInterruptedOpen(requestId, id);
        return;
      }
      const historyResult = await fetchLatestHistory(id, true);
      if (!isCurrentOpenRequest(requestId, id)) {
        reportInterruptedOpen(requestId, id);
        return;
      }
      setConversations((current) => {
        const exists = current.some((item) => item.id === id);
        if (!exists) {
          return [readResult.conversation, ...current];
        }
        return current.map((item) => (item.id === id ? readResult.conversation : item));
      });
      activeReadRef.current = readResult;
      setActiveRead(readResult);
      commitHistory(historyResult);
      setOpenFailure(null);
    } catch (error) {
      if (!isCurrentOpenRequest(requestId, id)) {
        reportInterruptedOpen(requestId, id);
        return;
      }
      const kind = classifyFailure(error);
      if (kind === "unauthenticated") {
        onUnauthenticated();
        return;
      }
      if (kind === "missing") {
        setConversations((current) => current.filter((item) => item.id !== id));
        selectConversation(null);
        clearHistory();
        setOpenFailure({
          id,
          kind: "missing",
          message: "This conversation is no longer available.",
        });
        return;
      }
      clearHistory();
      setOpenFailure({
        id,
        kind: "failed",
        message: "Could not open this conversation. Check your connection and try again.",
      });
    } finally {
      if (requestId === openRequestIdRef.current) {
        setOpeningId(null);
      }
    }
  }

  async function loadMoreMessages() {
    if (
      !enabledRef.current ||
      !activeConversationId ||
      !messagesNextCursor ||
      loadingMoreMessages
    ) {
      return;
    }
    const targetId = activeConversationId;
    const cursor = messagesNextCursor;
    const requestId = openRequestIdRef.current;
    setLoadingMoreMessages(true);
    setActionFailure(null);
    try {
      const result = await client.messages(targetId, { limit: 50, cursor });
      if (!isCurrentOpenRequest(requestId, targetId)) {
        return;
      }
      commitHistory({
        ...result,
        cursor: result.nextCursor ?? result.messages.at(-1)?.sequence.toString() ?? cursor,
      });
    } catch (error) {
      if (requestId !== openRequestIdRef.current) return;
      if (classifyFailure(error) === "unauthenticated") {
        onUnauthenticated();
        return;
      }
      setActionFailure("Could not load additional messages. Try again.");
    } finally {
      if (requestId === openRequestIdRef.current) {
        setLoadingMoreMessages(false);
      }
    }
  }

  /**
   * Creates an empty conversation and selects it. A create whose response was dropped keeps its
   * idempotency key, and replaying that key returns the same conversation. If it has been used
   * since (opened from the list and written to), it is not a new conversation any more, so the
   * key is discarded and a fresh one is created. Returns null when the request is superseded.
   */
  async function createAndSelect(requestId: number): Promise<Conversation | null> {
    for (;;) {
      const replayed = pendingCreateKeyRef.current !== null;
      const key = pendingCreateKeyRef.current ?? crypto.randomUUID();
      pendingCreateKeyRef.current = key;
      const created = await client.create(key);
      if (!isCurrentOpenRequest(requestId)) return null;
      if (replayed) {
        const history = await client.messages(created.id, { limit: 1 });
        if (!isCurrentOpenRequest(requestId)) return null;
        if (history.messages.length > 0) {
          pendingCreateKeyRef.current = null;
          continue;
        }
      }
      pendingCreateKeyRef.current = null;
      locallyCreatedIdsRef.current.add(created.id);
      setConversations((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      setListState("ready");
      selectConversation(created.id);
      clearHistory();
      setOpenFailure(null);
      const read = { conversation: created, activeTurn: null, recovery: null };
      activeReadRef.current = read;
      setActiveRead(read);
      return created;
    }
  }

  /** A new chat is an empty one: nothing is stored until its first message is sent. */
  function startBlankConversation() {
    if (!enabledRef.current || deletingId !== null) return;
    invalidateActive();
    latestOpenRequestRef.current = null;
    // A key kept for a lost create response belongs to the chat being left.
    pendingCreateKeyRef.current = null;
    selectConversation(null);
    clearHistory();
    setDeleteNotice(null);
    setOpenFailure(null);
    setActionFailure(null);
    composerFocusPendingRef.current = true;
  }

  function executeSwitch(target: PendingSwitch) {
    setPendingSwitch(null);
    setCompactHistoryOpen(false);
    if (compactHistoryOpen) chatHeadingRef.current?.focus();
    setComposer({ text: "" });
    pendingSendKeyRef.current = null;
    conversationLeftRef.current += 1;
    if (target.kind === "open") {
      void openConversation(target.id);
    } else {
      startBlankConversation();
    }
  }

  function requestConversationSwitch(target: PendingSwitch) {
    if (!enabled || sending || creating || deletingId !== null) return;
    if (
      target.kind === "open" &&
      target.id === activeConversationId &&
      activeRead !== null &&
      openFailure === null
    ) {
      setFromHistory(true);
      setCompactHistoryOpen(false);
      if (compactHistoryOpen) chatHeadingRef.current?.focus();
      return;
    }
    if (hasUnsentInput) {
      setPendingSwitch(target);
      return;
    }
    executeSwitch(target);
  }

  useEffect(() => {
    // Each submission has its own identity, even when two questions have identical text.
    // Leave later questions queued while a previous send needs a manual retry.
    for (const queued of asks) {
      if (!askOriginRef.current.has(queued)) {
        askOriginRef.current.set(queued, conversationLeftRef.current);
      }
    }
    const ask = asks[0];
    if (!ask || ask === waitingAsk || startedAsk.current === ask || unsentMessage || controlsBusy)
      return;
    startedAsk.current = ask;
    onAskStarted(ask);
    if (askOriginRef.current.get(ask) !== conversationLeftRef.current) {
      offerAskAsDraft(ask);
      return;
    }
    void submitMessage("queue", ask);
  });

  /** An Ask from a conversation that has since been left becomes a draft; it is never sent here. */
  function offerAskAsDraft(ask: Ask) {
    setComposer(draftOf(ask));
  }

  /** Clearing the text drops the note an offered Ask was asked from. */
  function editComposer(text: string) {
    setComposer((current) => (text ? { ...current, text } : { text: "" }));
  }

  /** Answer the next message without the open note, until another note opens. */
  function dismissFocus() {
    setFocusDismissal({ openNoteId: focusNote?.id });
    setComposer((current) => ({ text: current.text }));
    composerRef.current?.focus();
  }

  async function submitMessage(policy: "queue" | "steer" = "queue", input?: Ask) {
    // A failed Ask stays in the composer with its note and selection, so a manual retry repeats
    // it exactly, under the same retry key.
    const draft = input ? draftOf(input) : composer;
    const { text } = draft;
    const noteId = resolveFocus(draft)?.id;
    const selection = noteId ? draft.askedFrom?.selection : undefined;
    const selectionKey = JSON.stringify(selection?.blockIds ?? null);
    if (!enabledRef.current || !text.trim() || sending || creating || deletingId !== null) {
      return;
    }
    setComposer(draft);
    snapshotNoteTitles();
    actionGenerationRef.current += 1;
    setSending(true);
    setActionFailure(null);
    setDeleteNotice(null);

    let targetId = activeConversationId;
    const watchId = openRequestIdRef.current;

    try {
      if (!targetId) {
        const created = await createAndSelect(watchId);
        if (!created) return;
        targetId = created.id;
      }

      if (deletedIdsRef.current.has(targetId)) {
        return;
      }

      const existingSend = pendingSendKeyRef.current;
      const sendKey =
        existingSend &&
        existingSend.conversationId === targetId &&
        existingSend.text === text &&
        existingSend.policy === policy &&
        existingSend.focusNoteId === noteId &&
        existingSend.selection === selectionKey
          ? existingSend.key
          : crypto.randomUUID();
      pendingSendKeyRef.current = {
        conversationId: targetId,
        text,
        policy,
        focusNoteId: noteId,
        selection: selectionKey,
        key: sendKey,
      };

      const sent = await client.send(
        targetId,
        {
          text,
          policy,
          ...(noteId ? { focusNoteId: noteId } : {}),
          ...(selection ? { selection } : {}),
        },
        sendKey,
      );
      if (!isCurrentOpenRequest(watchId, targetId)) {
        return;
      }

      // Session pauses retain this identity until a current retry confirms acceptance.
      if (pendingSendKeyRef.current?.key === sendKey) pendingSendKeyRef.current = null;

      setComposer({ text: "" });
      const read = {
        conversation: sent.conversation,
        activeTurn: sent.activeTurn,
        recovery: sent.recovery,
      };
      activeReadRef.current = read;
      setActiveRead(read);
      setConversations((current) =>
        current.map((item) => (item.id === sent.conversation.id ? sent.conversation : item)),
      );
      messagesRef.current = mergeConversationMessages(messagesRef.current, [sent.message]);
      setMessages(messagesRef.current);

      // Acceptance is final even when the follow-up history request fails.
      await refreshHistoryAfterAction(targetId, watchId);
    } catch (error) {
      if (watchId !== openRequestIdRef.current) return;
      const kind = classifyFailure(error);
      if (kind === "unauthenticated") {
        onUnauthenticated();
        return;
      }
      if (kind === "creation-conflict") {
        pendingCreateKeyRef.current = null;
        pendingSendKeyRef.current = null;
      }
      setActionFailure(
        "Could not send your message. Your unsent message is preserved so you can retry.",
      );
    } finally {
      if (watchId === openRequestIdRef.current) {
        setSending(false);
      }
    }
  }

  async function refreshHistoryAfterAction(id: string, requestId: number) {
    const actionGeneration = actionGenerationRef.current;
    const stillCurrent = () =>
      actionGeneration === actionGenerationRef.current && isCurrentOpenRequest(requestId, id);
    try {
      const result = await fetchLatestHistory(id);
      if (!stillCurrent()) return;
      commitHistory(result);
      setHistoryRefreshPending(false);
    } catch (error) {
      if (!stillCurrent()) return;
      if (classifyFailure(error) === "unauthenticated") {
        onUnauthenticated();
        return;
      }
      setHistoryFailure(
        "Your action was accepted, but message history could not be refreshed. Retrying history does not send another message.",
      );
      setHistoryRefreshPending(true);
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitMessage(sendChoice ? "steer" : "queue");
  }

  function openSendMenu() {
    const hold = sendHoldRef.current;
    if (hold.timer !== null) window.clearTimeout(hold.timer);
    hold.timer = null;
    hold.openedAt = Date.now();
    setSendMenuOpen(true);
  }

  function cancelSendHold() {
    const hold = sendHoldRef.current;
    if (hold.timer !== null) window.clearTimeout(hold.timer);
    hold.timer = null;
  }

  async function actOnTurn(action: "stop" | "resume" | { regenerate: string }) {
    if (!enabledRef.current || !activeConversationId || acting || deletingId !== null) return;
    const targetId = activeConversationId;
    const watchId = openRequestIdRef.current;
    actionGenerationRef.current += 1;
    setActing(true);
    setActionFailure(null);

    try {
      let updated: ConversationRead;
      if (typeof action === "object") {
        const turn = action.regenerate;
        const key = regenerationKeys.current.get(turn) ?? crypto.randomUUID();
        regenerationKeys.current.set(turn, key);
        updated = await client.regenerate(targetId, turn, key);
        regenerationKeys.current.delete(turn);
      } else {
        updated = await client[action](targetId);
      }
      if (!isCurrentOpenRequest(watchId, targetId)) {
        return;
      }
      setActiveRead(updated);
      activeReadRef.current = updated;
      setConversations((current) =>
        current.map((item) => (item.id === updated.conversation.id ? updated.conversation : item)),
      );
      await refreshHistoryAfterAction(targetId, watchId);
    } catch (error) {
      if (watchId !== openRequestIdRef.current) return;
      if (classifyFailure(error) === "unauthenticated") {
        onUnauthenticated();
        return;
      }
      setActionFailure(
        typeof action === "object"
          ? "Could not regenerate this answer. Check the current source and try again."
          : action === "stop"
            ? "Could not stop the active answer. Try again."
            : "Could not resume the paused queue. Try again.",
      );
    } finally {
      if (watchId === openRequestIdRef.current) {
        setActing(false);
      }
    }
  }

  async function performDelete(id: string) {
    if (!enabledRef.current || deletingId !== null) return;
    const requestId = ++deleteRequestIdRef.current;
    setConfirmDeleteId(null);
    setDeletingId(id);
    setDeleteFailure(null);
    setDeleteNotice(null);

    try {
      await client.delete(id);
    } catch (error) {
      if (!enabledRef.current || requestId !== deleteRequestIdRef.current) return;
      const kind = classifyFailure(error);
      if (kind === "unauthenticated") {
        setDeletingId(null);
        onUnauthenticated();
        return;
      }
      if (kind !== "missing") {
        setDeletingId(null);
        setDeleteFailure({
          id,
          message: "Could not delete conversation. The conversation was retained so you can retry.",
        });
        return;
      }
    }

    if (!enabledRef.current || requestId !== deleteRequestIdRef.current) return;
    deletedIdsRef.current.add(id);
    locallyCreatedIdsRef.current.delete(id);
    setDeletingId(null);
    setDeleteFailure(null);
    setConversations((current) => current.filter((item) => item.id !== id));
    setOpenFailure((current) => (current?.id === id ? null : current));

    if (activeConversationIdRef.current === id) {
      invalidateActive();
      selectConversation(null);
      clearHistory();
      setComposer({ text: "" });
      pendingSendKeyRef.current = null;
      setActionFailure(null);
    }
    setDeleteNotice("Conversation deleted.");
  }

  const addressedInputIds = useMemo(() => {
    const ids = new Set<string>();
    for (const message of messages) {
      if (message.role === "assistant") {
        for (const inputId of message.inputIds) {
          ids.add(inputId);
        }
      }
    }
    return ids;
  }, [messages]);

  const runningInputIds = useMemo(
    () => new Set(activeRead?.activeTurn?.inputIds ?? []),
    [activeRead],
  );

  const confirmDeleteConversation = useMemo(
    () => conversations.find((item) => item.id === confirmDeleteId) ?? null,
    [conversations, confirmDeleteId],
  );

  const recoveryDescription = useMemo(
    () => describeConversationRecovery(activeRead?.recovery ?? null),
    [activeRead],
  );

  const polledText = activeRead?.activeTurn?.text ?? "";
  const streamedText =
    livePreview &&
    livePreview.conversationId === activeConversationId &&
    livePreview.turnId === activeTurnId
      ? livePreview.text
      : "";
  // A preview only extends the polled checkpoint. A withdrawn or older preview never hides it.
  const runningText = streamedText.startsWith(polledText) ? streamedText : polledText;

  function openNoteCitation(citation: ConversationCitation, noteTitle: string) {
    const target = createCitationSourceTarget(citation);
    if (!target) return;
    if (!target.deleted) {
      setCachedNoteTitles((current) => ({
        ...current,
        [target.source.noteId]: noteTitle,
      }));
    }
    onPresentationChange("dock");
    onOpenSource(target);
  }

  function isActiveNoteCitation(source: SourceTarget["source"]) {
    return (
      activeSourceTarget?.source.noteId === source.noteId &&
      activeSourceTarget.source.version === source.version &&
      formatSourceLocation(activeSourceTarget.source) === formatSourceLocation(source)
    );
  }

  function renderClaimCitation(citation: ConversationCitation, index: number) {
    const { source } = citation;
    const number = index + 1;
    if (source.kind === "web") {
      const host = new URL(source.url).hostname;
      const label = `Web source ${number}, ${source.title}, ${host}`;
      return (
        <Popover.Root key={index}>
          <Popover.Trigger
            render={<Button variant="ghost" size="icon-xs" />}
            aria-label={label}
            title={label}
            className="chat-citation-marker"
          >
            <span className="chat-citation-marker-label">
              <GlobeIcon aria-hidden="true" />
              {number}
            </span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner className="chat-citation-positioner" sideOffset={4}>
              <Popover.Popup className="chat-citation-popover">
                <Popover.Title className="chat-citation-meta">Web source · {host}</Popover.Title>
                <blockquote className="chat-citation-excerpt">{citation.excerpt}</blockquote>
                <a
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="chat-citation-link"
                >
                  {source.title}
                </a>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      );
    }
    const noteTitle = citation.deleted ? "Deleted note source" : resolveNoteTitle(source.noteId);
    const revision = formatSourceRevision(source.version);
    const label = `Open source ${number}, ${noteTitle}, ${revision}${citation.stale ? ", note changed" : ""}`;
    return (
      <Button
        key={index}
        type="button"
        variant="ghost"
        size="icon-xs"
        className="chat-citation-marker"
        data-citation-deleted={citation.deleted ? "true" : undefined}
        data-citation-stale={citation.stale ? "true" : undefined}
        aria-label={label}
        aria-current={isActiveNoteCitation(source) ? "location" : undefined}
        title={label}
        disabled={!enabled || !canOpenSource}
        onClick={() => openNoteCitation(citation, noteTitle)}
      >
        <span className="chat-citation-marker-label">
          {citation.stale && !citation.deleted && <ClockCounterClockwiseIcon aria-hidden="true" />}
          {number}
        </span>
      </Button>
    );
  }

  function renderClaimAnswer(message: AssistantConversationMessage) {
    const claims = message.claimCitations;
    if (!claims?.length) return <MarkdownPreview content={message.text} />;
    const remaining = message.text.slice(claims[claims.length - 1]!.end).trimStart();
    return (
      <div className="chat-claims">
        {claims.map(({ start, end, citationIndexes }) => (
          <div key={start} className="chat-claim">
            <MarkdownPreview content={message.text.slice(start, end)} landmark={false} />
            {citationIndexes.map((index) => renderClaimCitation(message.citations[index]!, index))}
          </div>
        ))}
        {remaining ? <MarkdownPreview content={remaining} landmark={false} /> : null}
      </div>
    );
  }

  function renderCitation(citation: ConversationCitation, index: number) {
    const { source } = citation;
    if (source.kind === "web") {
      return (
        <li key={`web:${source.url}:${index}`} className="chat-citation-item">
          <div className="chat-citation-card">
            <p className="chat-citation-meta">
              <GlobeIcon aria-hidden="true" /> Web source · {new URL(source.url).hostname}
            </p>
            <a
              href={source.url}
              target="_blank"
              rel="noopener noreferrer"
              className="chat-citation-link"
            >
              {source.title}
            </a>
            <blockquote className="chat-citation-excerpt">{citation.excerpt}</blockquote>
          </div>
        </li>
      );
    }
    const locationLabel = formatSourceLocation(source);
    const revisionLabel = formatSourceRevision(source.version);
    const headingPath = formatHeadingPath(source.headingPath);
    const noteTitle = citation.deleted ? "Deleted note source" : resolveNoteTitle(source.noteId);
    const isActive = isActiveNoteCitation(source);
    const citationKey =
      source.kind === "block"
        ? `${source.noteId}:${source.version}:${source.blockId}:${index}`
        : `${source.noteId}:${source.version}:${source.startOffset}-${source.endOffset}:${index}`;

    return (
      <li key={citationKey} className="chat-citation-item">
        <div
          className={isActive ? "chat-citation-card is-active" : "chat-citation-card"}
          data-citation-deleted={citation.deleted ? "true" : "false"}
          data-citation-stale={citation.stale ? "true" : "false"}
        >
          <div className="chat-citation-header">
            <div className="chat-citation-meta">
              <FileTextIcon aria-hidden="true" />
              <strong>{noteTitle}</strong>
              <span>
                {headingPath ? `${headingPath} - ` : ""}
                {locationLabel} - {revisionLabel}
              </span>
              {citation.deleted ? (
                <span className="chat-citation-badge">Deleted source</span>
              ) : citation.stale ? (
                <span className="chat-citation-badge">Source note changed</span>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              className="chat-open-source"
              disabled={!enabled || !canOpenSource}
              aria-current={isActive ? "location" : undefined}
              onClick={() => openNoteCitation(citation, noteTitle)}
            >
              Open source
            </Button>
          </div>
          {citation.deleted ? (
            <p className="chat-citation-deleted-note">
              Source note was deleted; stored excerpt was removed.
            </p>
          ) : citation.excerpt ? (
            <blockquote className="chat-citation-excerpt">{citation.excerpt}</blockquote>
          ) : null}
        </div>
      </li>
    );
  }

  useImperativeHandle(controlRef, () => ({
    // An empty chat is already a new one: its first message creates the conversation.
    newConversation: () => {
      if (activeConversationId !== null || openFailure !== null) {
        requestConversationSwitch({ kind: "new" });
      }
    },
  }));
  const sendLabel = sendChoice
    ? "Steer answer"
    : activeRead?.activeTurn
      ? "Queue message"
      : "Send message";
  const activeTitle =
    activeRead?.conversation.title ??
    messages
      .find((message) => message.sequence === 1 && message.role === "user")
      ?.text.trim()
      .slice(0, 120);
  const historyToggle = (
    <Button
      ref={attachHistoryToggle}
      type="button"
      size="icon"
      variant="ghost"
      aria-label="Conversation history"
      title="Conversation history"
      aria-expanded={historyOpen}
      aria-controls={historyId}
      onClick={toggleHistory}
    >
      <SidebarSimpleIcon aria-hidden="true" />
    </Button>
  );
  const newConversation = (
    <Button
      ref={newConversationRef}
      type="button"
      variant="ghost"
      size={historyOpen ? "default" : "icon"}
      className={historyOpen ? "chat-new-conversation" : undefined}
      title="New conversation"
      aria-label="New conversation"
      disabled={controlsBusy}
      onClick={() => requestConversationSwitch({ kind: "new" })}
    >
      <NotePencilIcon aria-hidden="true" />
      {historyOpen && "New chat"}
    </Button>
  );

  const historyList = (
    <>
      <h3 className="chat-history-title">{historySlot ? "Chats" : "Conversations"}</h3>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {listState === "loading"
          ? "Loading saved conversations."
          : listState === "ready"
            ? `${conversations.length} saved conversations loaded.`
            : "Saved conversations could not be loaded."}
      </p>
      {listState === "loading" ? (
        <p role="note" className="chat-list-status">
          Loading saved conversations...
        </p>
      ) : listState === "failed" ? (
        <div className="note-search-feedback">
          <p role="alert" className="note-search-error">
            Could not load saved conversations. Check your connection and try again.
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={!enabled}
            onClick={retryLoadingConversations}
          >
            Retry loading conversations
          </Button>
        </div>
      ) : conversations.length === 0 ? (
        <p role="note" className="chat-list-empty">
          No saved conversations yet. Start a new conversation to ask about your notes.
        </p>
      ) : (
        <nav aria-label="Saved conversations" className="chat-conversation-nav">
          <ul className="chat-conversation-list">
            {conversations.map((item) => {
              const label = formatConversationLabel(item);
              const isSelected = activeConversationId === item.id;
              const title = isSelected && activeTitle ? activeTitle : label;
              return (
                <li key={item.id} className="chat-conversation-item">
                  <Button
                    type="button"
                    variant="ghost"
                    aria-current={isSelected ? "true" : undefined}
                    disabled={controlsBusy}
                    className="chat-conversation-select"
                    title={title}
                    aria-label={title === label ? label : `${label}: ${title}`}
                    onClick={() => {
                      if (historySlot) onPresentationChange("fullscreen");
                      requestConversationSwitch({ kind: "open", id: item.id });
                    }}
                  >
                    <span className="chat-conversation-label">{title}</span>
                    {item.queuePaused ? (
                      <span className="chat-conversation-badge">Paused</span>
                    ) : null}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={controlsBusy}
                    aria-label={`Delete ${label}${title === label ? "" : `: ${title}`}`}
                    title={`Delete ${title}`}
                    className="chat-conversation-delete"
                    size="icon"
                    onClick={(event) => {
                      deleteTriggerRef.current = event.currentTarget;
                      setConfirmDeleteId(item.id);
                    }}
                  >
                    <TrashSimpleIcon aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
          {listPageError ? (
            <p role="alert" className="note-search-error">
              {listPageError}
            </p>
          ) : null}
          {listNextCursor ? (
            <Button
              type="button"
              variant="outline"
              disabled={!enabled || loadingMoreConversations}
              onClick={() => void loadOlderConversations()}
            >
              {loadingMoreConversations
                ? "Loading older conversations..."
                : "Load older conversations"}
            </Button>
          ) : null}
        </nav>
      )}
    </>
  );

  return (
    <section
      aria-label="Chat workspace"
      className="chat-workspace"
      data-chat-presentation={presentation}
      data-compact={compact}
      data-history-open={historyOpen}
      data-unsent={hasUnsentInput || undefined}
      hidden={hidden}
      inert={hidden}
      onFocusCapture={(event) => {
        // The conversation list is rendered into the navigation: focus there is not focus in chat.
        if (event.currentTarget.contains(event.target)) onFocusChat();
      }}
    >
      <header className="chat-workspace-header">
        {!historyOpen && !historySlot && historyToggle}
        <h2 ref={chatHeadingRef} tabIndex={-1}>
          {compact && historyOpen
            ? "Conversations"
            : presentation === "dock"
              ? "Ask Atlas"
              : activeTitle || "Chat"}
        </h2>
        <div className="chat-workspace-actions">
          {!historyOpen && !(historySlot && presentation === "fullscreen") && newConversation}
          {presentation === "dock" && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              title="Open full chat"
              aria-label="Open full chat"
              onClick={() => onPresentationChange("fullscreen")}
            >
              <ArrowsOutSimpleIcon aria-hidden="true" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            title="Close chat"
            aria-label="Close chat"
            onClick={onClose}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </header>

      <div aria-live="polite" className="chat-workspace-status">
        {deleteNotice ? (
          <p role="note" className="chat-status-notice">
            {deleteNotice}
          </p>
        ) : null}
        {deleteFailure ? (
          <div className="note-search-feedback">
            <p role="alert" className="note-search-error">
              {deleteFailure.message}
            </p>
            <Button
              ref={retryDeleteRef}
              type="button"
              variant="outline"
              disabled={controlsBusy}
              onClick={() => void performDelete(deleteFailure.id)}
            >
              Retry delete
            </Button>
          </div>
        ) : null}
      </div>

      {historySlot &&
        createPortal(<div className="chat-history-slot">{historyList}</div>, historySlot)}
      <div className="chat-workspace-body">
        <div id={historyId} className="chat-history-column" hidden={!historyOpen}>
          <div className="chat-history-header">
            {!compact && <strong className="chat-history-brand">Atlas</strong>}
            {compact && historyOpen && newConversation}
            {historyOpen && historyToggle}
          </div>
          {!compact && historyOpen && newConversation}
          {!compact && (
            <Button type="button" variant="ghost" className="chat-back-notes" onClick={onClose}>
              <NotebookIcon aria-hidden="true" /> Notes
            </Button>
          )}
          {!historySlot && historyList}
        </div>

        <div className="chat-thread-column" hidden={compact && historyOpen}>
          <div
            className="chat-transcript"
            ref={transcriptRef}
            role="region"
            aria-label="Message history"
            tabIndex={0}
          >
            <div className="chat-transcript-body" ref={messagesBodyRef}>
              <p className="sr-only" aria-live="polite" aria-atomic="true">
                {openingId
                  ? "Opening conversation."
                  : activeRead
                    ? `${messages.length} messages loaded. ${activeRead.activeTurn ? "Answer in progress." : "History updated."}`
                    : "No conversation selected."}
              </p>
              {openingId ? (
                <p role="note" className="chat-thread-status">
                  Opening conversation...
                </p>
              ) : null}

              {openFailure ? (
                <div className="note-search-feedback">
                  <p role="alert" className="note-search-error">
                    {openFailure.message}
                  </p>
                  {openFailure.kind === "failed" ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={controlsBusy}
                      onClick={() => void openConversation(openFailure.id)}
                    >
                      Retry opening conversation
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {activeRead ? (
                <div className="chat-active-body">
                  {activeRead.conversation.queuePaused || recoveryDescription ? (
                    <div role="note" className="chat-queue-banner">
                      <p>
                        {recoveryDescription ??
                          "Queue is paused. Pending messages wait until you explicitly resume."}
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={controlsBusy}
                        onClick={() => void actOnTurn("resume")}
                      >
                        Resume queue
                      </Button>
                    </div>
                  ) : null}

                  {messages.length > 0 && (
                    <ol aria-label="Conversation messages" className="chat-message-list">
                      {messages.map((message) => {
                        if (message.role === "user") {
                          const isAddressed = addressedInputIds.has(message.id);
                          const isRunning = runningInputIds.has(message.id);
                          const userStatus = isRunning
                            ? "Running"
                            : isAddressed
                              ? "Answered"
                              : activeRead.conversation.queuePaused
                                ? "Queued (paused)"
                                : "Queued";
                          return (
                            <li
                              key={message.id}
                              className="chat-message-item is-user"
                              data-message-role="user"
                              data-message-status={userStatus}
                            >
                              <div className="chat-message-meta">
                                <strong className="sr-only">You</strong>
                                <span
                                  className={
                                    isAddressed || isRunning ? "sr-only" : "chat-message-badge"
                                  }
                                >
                                  {userStatus}
                                </span>
                                {message.deliveryPolicy === "steer" ? (
                                  <span className="chat-message-badge">Steer</span>
                                ) : null}
                              </div>
                              <p className="chat-message-text">{message.text}</p>
                            </li>
                          );
                        }

                        const presentationState = describeAssistantMessageState(message);
                        return (
                          <li
                            key={message.id}
                            className="chat-message-item is-assistant"
                            data-message-role="assistant"
                            data-answer-status={message.status}
                          >
                            <div className="chat-message-meta">
                              <strong className="sr-only">Atlas</strong>
                              <span
                                className={
                                  presentationState.isComplete ? "sr-only" : "chat-message-badge"
                                }
                              >
                                {presentationState.badge}
                              </span>
                              {message.inputIds.length > 1 ? (
                                <span className="chat-message-badge">
                                  Addresses {message.inputIds.length} messages
                                </span>
                              ) : null}
                            </div>

                            {presentationState.warning ? (
                              <p role="note" className="chat-incomplete-warning">
                                {presentationState.warning}
                              </p>
                            ) : null}

                            {message.claimCitations ? (
                              renderClaimAnswer(message)
                            ) : message.text.trim().length > 0 ? (
                              <MarkdownPreview content={message.text} />
                            ) : presentationState.emptyFallback ? (
                              <p className="chat-message-empty">
                                {presentationState.emptyFallback}
                              </p>
                            ) : null}

                            {!message.claimCitations && message.citations.length > 0 ? (
                              <ul aria-label="Answer citations" className="chat-citation-list">
                                {message.citations.map((citation, index) =>
                                  renderCitation(citation, index),
                                )}
                              </ul>
                            ) : null}
                            {message.status === "completed" && message.noteDraft && (
                              <ChatNoteDraftCard
                                draft={message.noteDraft}
                                notes={notes}
                                disabled={
                                  !enabled || !client.updateNoteDraft || deletingId !== null
                                }
                                onCommit={(update) => commitDraft(message, update)}
                                onOpen={onChatNoteSaved}
                              />
                            )}
                            {message.status === "completed" && message.noteEdit ? (
                              <NoteEditStatus
                                proposal={noteEditReviews?.[message.id] ?? message.noteEdit}
                                noteTitle={
                                  notes.find(
                                    (note) =>
                                      note.id.toLowerCase() ===
                                      message.noteEdit?.noteId.toLowerCase(),
                                  )?.title ?? null
                                }
                                disabled={!enabled || !onReviewNoteEdit}
                                onReview={() =>
                                  message.noteEdit &&
                                  onReviewNoteEdit?.({
                                    conversationId: activeRead.conversation.id,
                                    messageId: message.id,
                                    proposal: message.noteEdit,
                                  })
                                }
                              />
                            ) : null}
                            {message.status === "completed" &&
                              message.citations.some(
                                (citation) =>
                                  citation.source.kind !== "web" &&
                                  citation.stale &&
                                  !citation.deleted,
                              ) && (
                                <Button
                                  type="button"
                                  variant="link"
                                  disabled={
                                    controlsBusy ||
                                    !!activeRead.activeTurn ||
                                    activeRead.conversation.queuePaused
                                  }
                                  onClick={() => void actOnTurn({ regenerate: message.turnId })}
                                >
                                  Regenerate using current note?
                                </Button>
                              )}
                          </li>
                        );
                      })}
                    </ol>
                  )}

                  {messagesNextCursor ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!enabled || loadingMoreMessages}
                      onClick={() => void loadMoreMessages()}
                    >
                      {loadingMoreMessages ? "Loading messages..." : "Load more messages"}
                    </Button>
                  ) : null}
                  {activeRead.activeTurn ? (
                    <div role="note" className="chat-running-banner">
                      <CircleNotchIcon
                        className="chat-running-spinner animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                      {runningText.trim() ? (
                        <p className="chat-running-checkpoint">{runningText}</p>
                      ) : (
                        <span className="sr-only">Working…</span>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="chat-stop"
                        aria-label="Stop answer"
                        title="Stop answer"
                        disabled={controlsBusy}
                        onClick={() => void actOnTurn("stop")}
                      >
                        <StopIcon weight="fill" aria-hidden="true" />
                      </Button>
                    </div>
                  ) : null}

                  {enabled &&
                    activeRead.activeTurn &&
                    activeRead.conversation.id === activeConversationId && (
                      <ResearchRequests
                        key={`${cacheResetToken}:${activeRead.activeTurn.id}`}
                        conversationId={activeRead.conversation.id}
                        client={client}
                        onUnauthenticated={onUnauthenticated}
                      />
                    )}
                </div>
              ) : null}

              {actionFailure ? (
                <p role="alert" className="note-search-error">
                  {actionFailure}
                </p>
              ) : null}

              {historyFailure ? (
                <div className="note-search-feedback">
                  <p role="alert" className="note-search-error">
                    {historyFailure}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={controlsBusy}
                    onClick={() => {
                      if (activeConversationId)
                        void refreshActiveConversation(activeConversationId);
                    }}
                  >
                    Retry loading messages
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
          {nextFocus ? (
            <div className="chat-focus-line">
              <p id={focusLineId} className="chat-focus-text">
                <span>Answer leads with</span>{" "}
                <span className="chat-focus-title">
                  {nextFocus.title.trim() || "Untitled note"}
                </span>
                {nextFocus.unsaved ? (
                  <>
                    {" "}
                    <span>(saved version)</span>
                  </>
                ) : null}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="chat-focus-dismiss"
                aria-label="Answer without this note"
                title="Answer without this note"
                disabled={composerDisabled}
                onClick={dismissFocus}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </div>
          ) : null}
          <form className="chat-composer-form" onSubmit={handleFormSubmit}>
            <Label className="sr-only" htmlFor={composerId}>
              Message
            </Label>
            <Textarea
              ref={composerRef}
              id={composerId}
              className="chat-composer-input"
              // Note review shortcuts also work from here while a review is open.
              data-review-shortcuts=""
              onDragOver={allowNoteCopy}
              rows={1}
              maxLength={100_000}
              placeholder={presentation === "dock" ? "Ask Atlas…" : "Message"}
              value={unsentMessage}
              disabled={composerDisabled}
              aria-describedby={nextFocus ? focusLineId : undefined}
              onChange={(event) => editComposer(event.target.value)}
              onKeyDown={(event) => {
                // Enter sends, Shift+Enter adds a line. Skip while an IME is composing text.
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing)
                  return;
                event.preventDefault();
                if (controlsBusy || !hasUnsentInput) return;
                event.currentTarget.form?.requestSubmit();
              }}
            />
            <div className="chat-composer-actions">
              {activeRead?.activeTurn && !sendChoice ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="chat-steer"
                  aria-label="Steer answer"
                  title="Steer answer"
                  disabled={controlsBusy || !hasUnsentInput}
                  onClick={() => void submitMessage("steer")}
                >
                  Steer
                </Button>
              ) : null}
              <Button
                ref={sendRef}
                type="submit"
                className="chat-send"
                aria-label={sendLabel}
                title={sendChoice ? "Steer answer. Hold to choose." : sendLabel}
                aria-haspopup={sendChoice ? "menu" : undefined}
                aria-expanded={sendChoice ? sendMenuOpen : undefined}
                disabled={controlsBusy || !hasUnsentInput}
                {...(sendChoice
                  ? {
                      onPointerDown: () => {
                        const hold = sendHoldRef.current;
                        hold.held = false;
                        hold.timer = window.setTimeout(() => {
                          hold.held = true;
                          openSendMenu();
                        }, 450);
                      },
                      onPointerUp: cancelSendHold,
                      onPointerLeave: cancelSendHold,
                      onPointerCancel: cancelSendHold,
                      onContextMenu: (event) => {
                        event.preventDefault();
                        openSendMenu();
                      },
                      onKeyDown: (event) => {
                        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                        event.preventDefault();
                        openSendMenu();
                      },
                      // The release that ends a hold must not also send.
                      onClick: (event) => {
                        if (!sendHoldRef.current.held) return;
                        sendHoldRef.current.held = false;
                        event.preventDefault();
                      },
                    }
                  : {})}
              >
                {activeRead?.activeTurn && !sendChoice ? (
                  <span className="chat-send-label">Queue</span>
                ) : null}
                <ArrowUpIcon weight="bold" aria-hidden="true" />
              </Button>
              {sendChoice ? (
                <Menu.Root
                  open={sendMenuOpen}
                  onOpenChange={(open) => {
                    // Lifting the finger that opened the menu lands outside it.
                    if (!open && Date.now() - sendHoldRef.current.openedAt < 400) return;
                    if (!open) sendHoldRef.current.held = false;
                    setSendMenuOpen(open);
                  }}
                >
                  <Menu.Portal>
                    <Menu.Positioner
                      anchor={sendRef}
                      side="top"
                      align="end"
                      sideOffset={8}
                      className="z-50"
                    >
                      <Menu.Popup className="note-actions-menu" aria-label="Send options">
                        <Menu.Item onClick={() => void submitMessage("steer")}>
                          Steer the answer now
                        </Menu.Item>
                        <Menu.Item onClick={() => void submitMessage("queue")}>
                          Queue for after it
                        </Menu.Item>
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
              ) : null}
            </div>
          </form>
          <p className="chat-ai-notice">Atlas uses AI and can make mistakes.</p>
        </div>
      </div>

      <AlertDialog
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null);
        }}
      >
        <AlertDialogContent
          className="notes-dialog chat-dialog"
          initialFocus={discardCancelRef}
          finalFocus={compact && historyOpen ? undefined : composerRef}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsent message?</AlertDialogTitle>
            <AlertDialogDescription>
              Your unsent message has not been sent. Keep editing to stay in this conversation, or
              discard it to switch conversations.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={discardCancelRef}>Keep message</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingSwitch) executeSwitch(pendingSwitch);
              }}
            >
              Discard message
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirmDeleteId !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteId(null);
        }}
      >
        <AlertDialogContent
          className="notes-dialog chat-dialog"
          initialFocus={deleteCancelRef}
          finalFocus={() => {
            const trigger = deleteTriggerRef.current;
            if (trigger?.isConnected && !trigger.disabled) return trigger;
            return newConversationRef.current && !newConversationRef.current.disabled
              ? newConversationRef.current
              : chatHeadingRef.current;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmDeleteConversation
                ? `"${formatConversationLabel(confirmDeleteConversation)}" and its unsaved drafts will be permanently deleted.`
                : "This conversation and its unsaved drafts will be permanently deleted."}
              {confirmDeleteId === activeConversationId && hasUnsentInput
                ? " Your unsent message will also be discarded."
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={deleteCancelRef}>Keep conversation</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (confirmDeleteId) void performDelete(confirmDeleteId);
              }}
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
