import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { NoteDraft } from "../../shared/drafts";
import type { OrganizeRunResponse } from "../../shared/organize";
import { type OrganizeClient, type RecoverableRequestSummary } from "./organize-store";
import { NotesRequestError, type NoteSnapshot } from "./notes-store";
import { classifyFailure } from "./editor-state";
import { formatNoteTimestamp } from "./note-metadata";
import { AIDraftPanel } from "./AIDraftPanel";
import "./organize-workspace.css";

type Run = { runId: string; noteId: string | null; input?: RunInput; attempt?: number };
type RunInput =
  | { kind: "request"; text: string }
  | { kind: "note"; noteId: string; instruction?: string };

const MAX_INPUT_LENGTH = 100_000;

function focusWhenOpened(input: { current: HTMLElement | null }) {
  const focused = document.activeElement;
  requestAnimationFrame(() => {
    if (document.activeElement === focused) input.current?.focus();
  });
}

export function OrganizeWorkspace({
  source,
  selectionKey,
  mode = "enhanced",
  enabled,
  canStart,
  prepareSource,
  onSaved,
  onCheckNotes,
  client,
}: {
  client: OrganizeClient;
  source: NoteSnapshot | null;
  selectionKey?: number;
  mode?: "plain" | "enhanced";
  enabled: boolean;
  canStart: boolean;
  prepareSource: () => Promise<NoteSnapshot | undefined>;
  onSaved: (note: NoteSnapshot) => void;
  onCheckNotes: () => Promise<void>;
}) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [drafts, setDrafts] = useState<NoteDraft[]>([]);
  const [requestDraftScopes, setRequestDraftScopes] = useState<Record<string, string>>({});
  const [showOtherDraftsAt, setShowOtherDraftsAt] = useState<string | null | undefined>(undefined);
  const [recoverableRequests, setRecoverableRequests] = useState<RecoverableRequestSummary[]>([]);
  const [recoveryListFailed, setRecoveryListFailed] = useState(false);
  const [replaceRequestId, setReplaceRequestId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [startingInput, setStartingInput] = useState<RunInput["kind"] | null>(null);
  const starting = startingInput !== null;
  const [instruction, setInstruction] = useState("");
  const [instructionOpen, setInstructionOpen] = useState(false);
  const [requestText, setRequestText] = useState("");
  const [requestComposerOpen, setRequestComposerOpen] = useState(false);
  const [restoringRunId, setRestoringRunId] = useState<string | null>(null);

  const startingRef = useRef(false);
  const finishedDrafts = useRef(new Set<string>());
  const finishedRuns = useRef(new Set<string>());
  // Each failed run owns its replacement key, independent of the current composer.
  const pendingStarts = useRef(new Map<string, { key: string; text: string; etag?: string }>());
  const recoveryListVersion = useRef(0);
  const previousSourceId = useRef<string | null>(source?.note.id ?? null);
  const previousSelectionKey = useRef<number | undefined>(selectionKey);
  const sourceIdRef = useRef<string | null>(source?.note.id ?? null);
  const requestTextRef = useRef(requestText);
  const requestInputRef = useRef<HTMLTextAreaElement>(null);
  const instructionInputRef = useRef<HTMLInputElement>(null);
  const focusAfterReplace = useRef(false);
  const alive = useRef(true);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  useEffect(() => {
    requestTextRef.current = requestText;
  }, [requestText]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    const nextId = source?.note.id ?? null;
    sourceIdRef.current = nextId;
    const selectionChanged =
      selectionKey !== undefined && selectionKey !== previousSelectionKey.current;
    if (selectionChanged || (previousSourceId.current && nextId !== previousSourceId.current)) {
      setInstruction("");
      setInstructionOpen(false);
      pendingStarts.current.delete("note");
    } else if (nextId !== previousSourceId.current) {
      pendingStarts.current.delete("note");
    }
    previousSourceId.current = nextId;
    previousSelectionKey.current = selectionKey;
  }, [source?.note.id, selectionKey]);

  const refreshRecoverableRequests = useCallback(async () => {
    if (!enabledRef.current) return;
    const version = ++recoveryListVersion.current;
    try {
      const items = await client.listRecoverableRequests();
      if (alive.current && version === recoveryListVersion.current) {
        setRecoverableRequests(items);
        setRecoveryListFailed(false);
      }
    } catch {
      if (alive.current && version === recoveryListVersion.current) setRecoveryListFailed(true);
    }
  }, [client]);

  const recover = useCallback(async () => {
    if (!enabledRef.current) return;
    try {
      const result = await client.list({ includeRequests: true });
      if (!alive.current) return;
      // Recovery is a snapshot, not authority to erase newer local handles.
      setRuns((current) => [
        ...current,
        ...result.runs.filter(
          (run) =>
            !finishedRuns.current.has(run.runId) &&
            !current.some((item) => item.runId === run.runId),
        ),
      ]);
      // Missing remote records may have unsaved local edits. Keep their panels
      // until an explicit save/discard; their own reads explain expiry/deletion.
      setDrafts((current) => [
        ...current,
        ...result.drafts.filter(
          (draft) =>
            !finishedDrafts.current.has(draft.id) && !current.some((item) => item.id === draft.id),
        ),
      ]);
      setLoaded(true);
      setFailure(null);
      void refreshRecoverableRequests();
    } catch {
      if (alive.current)
        setFailure("Could not reconnect to your AI drafts. Your notes are unchanged.");
    }
  }, [client, refreshRecoverableRequests]);

  useEffect(() => {
    if (enabled && !loaded) void Promise.resolve().then(recover);
  }, [enabled, loaded, recover]);

  function startKey(scope: string, text: string, etag?: string) {
    const pending = pendingStarts.current.get(scope);
    if (pending?.text === text && pending.etag === etag) return pending.key;
    const key = crypto.randomUUID();
    pendingStarts.current.set(scope, { key, text, etag });
    return key;
  }

  function acceptRun(runId: string, input: RunInput, retryOf?: Run) {
    if (retryOf && retryOf.runId !== runId) finishedRuns.current.add(retryOf.runId);
    finishedRuns.current.delete(runId);
    setRuns((current) => [
      ...current.filter((item) => item.runId !== runId && item.runId !== retryOf?.runId),
      {
        runId,
        noteId: input.kind === "note" ? input.noteId : null,
        input,
        attempt: retryOf?.runId === runId ? (retryOf.attempt ?? 0) + 1 : 0,
      },
    ]);
  }

  async function start(activeInstruction: string, retryOf?: Run) {
    if (startingRef.current || !enabled || !loaded || !canStart) return;
    const scope = retryOf?.runId ?? "note";
    if (activeInstruction.length > MAX_INPUT_LENGTH) {
      setFailure("Organize instructions must be 100,000 characters or fewer.");
      return;
    }
    startingRef.current = true;
    setStartingInput("note");
    setFailure(null);
    setNotice(null);
    const hasInstruction = activeInstruction.trim().length > 0;
    try {
      const snapshot = await prepareSource();
      if (!snapshot || !alive.current || !enabledRef.current) return;
      let result: { runId: string; status: "accepted" | "cleanup_pending" };
      if (hasInstruction) {
        result = await client.startRun(
          { kind: "note", noteId: snapshot.note.id, instruction: activeInstruction },
          startKey(scope, activeInstruction, snapshot.etag),
          snapshot.etag,
        );
        pendingStarts.current.delete(scope);
      } else {
        result = await client.start(snapshot.note.id, snapshot.etag);
      }
      if (alive.current) {
        acceptRun(
          result.runId,
          {
            kind: "note",
            noteId: snapshot.note.id,
            instruction: hasInstruction ? activeInstruction : undefined,
          },
          retryOf,
        );
      }
    } catch (cause) {
      if (!alive.current) return;
      // 412: the saved note revision is stale. 409: an AI draft for this note already exists.
      const kind = classifyFailure(cause);
      if (cause instanceof NotesRequestError && cause.status === 429) {
        pendingStarts.current.delete(scope);
        setFailure("Too many organize runs are in progress. Finish or cancel one, then try again.");
      } else if (kind === "conflict") {
        pendingStarts.current.delete(scope);
        setFailure(
          "The saved note changed before Organize started. Reload or compare the latest note, then try again.",
        );
      } else if (kind === "creation-conflict") {
        pendingStarts.current.delete(scope);
        await recover();
        setFailure("Save or discard the existing AI draft before organizing this note again.");
      } else {
        if (cause instanceof NotesRequestError && [400, 404, 422, 428].includes(cause.status)) {
          pendingStarts.current.delete(scope);
        }
        // The start may have reached the server. Recover its owned handle rather
        // than assuming failure and blindly issuing another generation request.
        await recover();
        setFailure(
          "Could not confirm Organize started. Reconnect to check the existing work before retrying.",
        );
      }
    } finally {
      startingRef.current = false;
      if (alive.current) setStartingInput(null);
    }
  }

  async function startRequest(submitted = requestText, retryOf?: Run) {
    if (startingRef.current || !enabled || !loaded) return;
    const scope = retryOf?.runId ?? "request";
    if (submitted.trim().length === 0 || submitted.length > MAX_INPUT_LENGTH) {
      setFailure("Enter a request or rough text up to 100,000 characters.");
      return;
    }
    startingRef.current = true;
    setStartingInput("request");
    setFailure(null);
    setNotice(null);
    const requestSourceId = retryOf ? requestDraftScopes[retryOf.runId] : source?.note.id;
    try {
      const input = { kind: "request" as const, text: submitted };
      const result = await client.startRun(input, startKey(scope, submitted));
      pendingStarts.current.delete(scope);
      if (alive.current) {
        if (requestSourceId) {
          setRequestDraftScopes((current) => ({ ...current, [result.runId]: requestSourceId }));
        }
        acceptRun(result.runId, input, retryOf);
        if (requestTextRef.current === submitted) {
          setRequestText("");
          setRequestComposerOpen(false);
        }
      }
    } catch (cause) {
      if (!alive.current) return;
      const kind = classifyFailure(cause);
      if (cause instanceof NotesRequestError && cause.status === 429) {
        pendingStarts.current.delete(scope);
        setFailure("Too many organize runs are in progress. Finish or cancel one, then try again.");
      } else if (kind === "creation-conflict") {
        pendingStarts.current.delete(scope);
        await recover();
        setFailure("Could not start a new draft with that request. Reconnect or try again.");
      } else if (cause instanceof NotesRequestError && [400, 422].includes(cause.status)) {
        pendingStarts.current.delete(scope);
        setFailure("Enter a request or rough text up to 100,000 characters.");
      } else {
        await recover();
        setFailure(
          "Could not confirm draft creation started. Your text is preserved; reconnect or retry.",
        );
      }
    } finally {
      startingRef.current = false;
      if (alive.current) setStartingInput(null);
    }
  }

  async function restoreFailedRequest(runId: string, confirmedReplacement = false) {
    if (!enabled || startingRef.current || restoringRunId !== null) return;
    const textBeforeRestore = requestTextRef.current;
    setRestoringRunId(runId);
    setFailure(null);
    setNotice(null);
    try {
      const recovered = await client.recoverRequest(runId);
      if (!alive.current) return;
      if (requestTextRef.current !== textBeforeRestore) {
        setNotice("Kept the request text you typed while restoring.");
        return;
      }
      pendingStarts.current.delete("request");
      setRequestText(recovered.text);
      setRequestComposerOpen(true);
      setRecoverableRequests((current) => current.filter((item) => item.runId !== runId));
      setNotice("Previous request text restored. Edit or submit to try again.");
      if (confirmedReplacement) focusAfterReplace.current = true;
      else requestAnimationFrame(() => requestInputRef.current?.focus());
    } catch {
      if (alive.current) {
        setFailure("Could not restore the previous request text. Try reconnecting.");
      }
    } finally {
      if (alive.current) {
        setRestoringRunId(null);
        if (confirmedReplacement) setReplaceRequestId(null);
      }
    }
  }

  const handleRunFailed = useCallback(
    (savedInput?: RunInput) => {
      if (savedInput?.kind === "request") {
        setRequestText((current) => (current.length === 0 ? savedInput.text : current));
        setRequestComposerOpen(true);
      } else if (
        savedInput?.kind === "note" &&
        savedInput.instruction &&
        sourceIdRef.current === savedInput.noteId
      ) {
        setInstruction((current) =>
          current.length === 0 ? (savedInput.instruction ?? "") : current,
        );
        setInstructionOpen(true);
      }
      void refreshRecoverableRequests();
    },
    [refreshRecoverableRequests],
  );

  const receiveDraft = useCallback((runId: string, draft: NoteDraft) => {
    finishedRuns.current.add(runId);
    setRuns((current) => current.filter((run) => run.runId !== runId));
    setRecoverableRequests((current) => current.filter((item) => item.runId !== runId));
    if (!finishedDrafts.current.has(draft.id))
      setDrafts((current) => [...current.filter((item) => item.id !== draft.id), draft]);
  }, []);

  const selectedPending =
    source &&
    (runs.some((run) => run.noteId === source.note.id) ||
      drafts.some((draft) => draft.source?.noteId === source.note.id));
  const activeInstruction = instructionOpen ? instruction : "";
  const instructionTooLong = activeInstruction.length > MAX_INPUT_LENGTH;
  const requestTooLong = requestText.length > MAX_INPUT_LENGTH;
  const requestSubmittable = requestText.trim().length > 0 && !requestTooLong;
  const generationUnavailable = !enabled || !loaded || starting;
  const noteGenerationUnavailable = generationUnavailable || !canStart || !!selectedPending;
  const currentNoteId = source?.note.id ?? null;
  const visibleDraftIds = new Set(
    drafts
      .filter((draft) => {
        const draftNoteId = draft.source?.noteId ?? requestDraftScopes[draft.id] ?? null;
        return draftNoteId === currentNoteId || (currentNoteId === null && draft.source?.deleted);
      })
      .map((draft) => draft.id),
  );
  const otherDraftCount = drafts.length - visibleDraftIds.size;
  const otherDraftsOpen = otherDraftCount > 0 && showOtherDraftsAt === currentNoteId;
  const reviewingDraft = visibleDraftIds.size > 0 || otherDraftsOpen;

  return (
    <section
      className="organize-workspace space-y-3"
      aria-label="Organize notes"
      hidden={mode === "plain"}
    >
      {!reviewingDraft && (
        <div className="organize-toolbar">
          <div className="organize-generate-actions">
            <Button
              size="sm"
              disabled={noteGenerationUnavailable || instructionTooLong}
              onClick={() => void start(activeInstruction)}
            >
              {startingInput === "note" ? "Starting..." : "Generate draft"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={noteGenerationUnavailable}
              aria-expanded={instructionOpen}
              aria-controls="organize-instruction-fields"
              onClick={() => {
                setInstructionOpen(!instructionOpen);
                if (!instructionOpen) focusWhenOpened(instructionInputRef);
              }}
            >
              {instructionOpen ? "Hide instruction" : "Add instruction"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={generationUnavailable}
              aria-expanded={requestComposerOpen}
              aria-controls="organize-request-composer"
              onClick={() => {
                setRequestComposerOpen(!requestComposerOpen);
                if (!requestComposerOpen) focusWhenOpened(requestInputRef);
              }}
            >
              {requestComposerOpen ? "Hide request" : "Draft from request"}
            </Button>
          </div>
          <div
            id="organize-instruction-fields"
            className="organize-instruction-field"
            hidden={!instructionOpen}
          >
            <Label htmlFor="organize-instruction">Organize instruction (optional)</Label>
            <Input
              ref={instructionInputRef}
              id="organize-instruction"
              value={instruction}
              disabled={noteGenerationUnavailable}
              placeholder="e.g., Summarize the decisions and open questions"
              onChange={(event) => {
                pendingStarts.current.delete("note");
                setInstruction(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !instructionTooLong) {
                  event.preventDefault();
                  void start(activeInstruction);
                }
              }}
            />
            {instructionTooLong && (
              <p role="alert">Use 100,000 characters or fewer for the instruction.</p>
            )}
          </div>
        </div>
      )}

      <form
        id="organize-request-composer"
        className="organize-request-form space-y-2"
        aria-label="Draft from request"
        hidden={!requestComposerOpen || reviewingDraft}
        onSubmit={(event) => {
          event.preventDefault();
          void startRequest();
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="organize-request-input">Request or rough text</Label>
          <Textarea
            ref={requestInputRef}
            id="organize-request-input"
            rows={2}
            value={requestText}
            disabled={!enabled || !loaded || starting || restoringRunId !== null}
            placeholder="Describe a note or paste rough text..."
            onChange={(event) => {
              pendingStarts.current.delete("request");
              setRequestText(event.target.value);
            }}
          />
        </div>
        {requestTooLong && (
          <p role="alert" className="text-sm">
            Use 100,000 characters or fewer for your request. Your text is preserved.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            size="sm"
            disabled={
              !enabled || !loaded || starting || restoringRunId !== null || !requestSubmittable
            }
          >
            {startingInput === "request" ? "Starting..." : "Create draft"}
          </Button>
        </div>
      </form>

      {!reviewingDraft && recoverableRequests.length > 0 && (
        <section
          aria-label="Recoverable failed requests"
          className="organize-recoverable-banner space-y-2"
        >
          <p className="text-sm">
            {recoverableRequests.length === 1
              ? "A previous draft request failed. Restore its exact text to retry."
              : `${recoverableRequests.length} previous draft requests failed. Restore one to retry.`}
          </p>
          <ul className="organize-recoverable-list">
            {recoverableRequests.map((item) => (
              <li key={item.runId} className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="outline"
                  disabled={!enabled || starting || restoringRunId !== null}
                  onClick={() => {
                    if (requestText.length > 0) {
                      focusAfterReplace.current = false;
                      setReplaceRequestId(item.runId);
                    } else void restoreFailedRequest(item.runId);
                  }}
                >
                  {restoringRunId === item.runId
                    ? "Restoring request..."
                    : "Restore failed request"}
                </Button>
                <span className="text-sm text-muted-foreground">
                  Available until{" "}
                  <time dateTime={item.expiresAt}>{formatNoteTimestamp(item.expiresAt)}</time>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!reviewingDraft && recoveryListFailed && (
        <div>
          <p role="alert">Could not load failed requests.</p>
          <Button
            variant="outline"
            disabled={!enabled}
            onClick={() => void refreshRecoverableRequests()}
          >
            Retry loading failed requests
          </Button>
        </div>
      )}
      <AlertDialog
        open={replaceRequestId !== null}
        onOpenChange={(open) => {
          if (!open && restoringRunId === null) setReplaceRequestId(null);
        }}
      >
        <AlertDialogContent
          className="notes-dialog"
          finalFocus={() => (focusAfterReplace.current ? requestInputRef.current : undefined)}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Replace current request?</AlertDialogTitle>
            <AlertDialogDescription>
              Restoring this failed request replaces the text in the composer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoringRunId !== null}>Keep current</AlertDialogCancel>
            <AlertDialogAction
              disabled={restoringRunId !== null}
              onClick={() => {
                if (replaceRequestId) void restoreFailedRequest(replaceRequestId, true);
              }}
            >
              {restoringRunId === null ? "Replace request" : "Restoring..."}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {failure && (
        <div className="space-y-2">
          <p role="alert">{failure}</p>
          <Button variant="outline" disabled={!enabled || starting} onClick={() => void recover()}>
            Reconnect
          </Button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {runs.map((run) => {
        const input = run.input;
        const retry =
          !starting && input?.kind === "request"
            ? () => void startRequest(input.text, run)
            : !starting && input?.kind === "note" && source?.note.id === input.noteId && canStart
              ? () => void start(input.instruction ?? "", run)
              : undefined;
        return (
          <RunPanel
            key={`${run.runId}:${run.attempt ?? 0}`}
            run={run}
            client={client}
            enabled={enabled}
            onDraft={receiveDraft}
            onFailed={handleRunFailed}
            onRetry={retry}
            onDismiss={() => {
              finishedRuns.current.add(run.runId);
              pendingStarts.current.delete(run.runId);
              setRuns((current) => current.filter((item) => item.runId !== run.runId));
            }}
          />
        );
      })}
      {otherDraftCount > 0 && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={otherDraftsOpen}
          aria-controls="organize-drafts"
          onClick={() => setShowOtherDraftsAt(otherDraftsOpen ? undefined : currentNoteId)}
        >
          {otherDraftsOpen ? "Hide other drafts" : `Review other drafts (${otherDraftCount})`}
        </Button>
      )}
      <div
        id="organize-drafts"
        className="ai-draft-list"
        data-multiple={otherDraftsOpen ? drafts.length > 1 : visibleDraftIds.size > 1}
      >
        {drafts.map((draft) => (
          <AIDraftPanel
            key={draft.id}
            initial={draft}
            hidden={mode === "plain" || (!otherDraftsOpen && !visibleDraftIds.has(draft.id))}
            client={client}
            enabled={enabled}
            onCheckNotes={onCheckNotes}
            onClosed={() => {
              finishedDrafts.current.add(draft.id);
              setDrafts((current) => current.filter((item) => item.id !== draft.id));
              setNotice("AI draft panel closed. Saved notes were not changed.");
            }}
            onSaved={(note) => {
              finishedDrafts.current.add(draft.id);
              setDrafts((current) => current.filter((item) => item.id !== draft.id));
              onSaved(note);
              setNotice(
                draft.source
                  ? "AI draft saved as a separate note. Your original is unchanged."
                  : "AI draft saved as a new note.",
              );
            }}
            onDiscarded={() => {
              finishedDrafts.current.add(draft.id);
              setDrafts((current) => current.filter((item) => item.id !== draft.id));
              setNotice(
                draft.source
                  ? "AI draft discarded. Your original is unchanged."
                  : "AI draft discarded. Saved notes were not changed.",
              );
            }}
          />
        ))}
      </div>
    </section>
  );
}

function RunPanel({
  run,
  client,
  enabled,
  onDraft,
  onDismiss,
  onRetry,
  onFailed,
}: {
  run: Run;
  client: OrganizeClient;
  enabled: boolean;
  onDraft: (runId: string, draft: NoteDraft) => void;
  onDismiss: () => void;
  onRetry?: () => void;
  onFailed?: (input?: RunInput) => void;
}) {
  const [state, setState] = useState<OrganizeRunResponse | null>(null);
  const [failedRead, setFailedRead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const cancelLock = useRef(false);
  const reportedFailure = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enrichDraft = async (draft: NoteDraft): Promise<NoteDraft> => {
      if (draft.original !== undefined && draft.generation !== undefined) return draft;
      try {
        return await client.readDraft(draft.id, { includeOriginal: true });
      } catch {
        return draft;
      }
    };
    const recoveredDraft = async () => {
      const work = await client.list({ includeRequests: true });
      const found = work.drafts.find((item) => item.id === run.runId);
      if (active && found) {
        const enriched = await enrichDraft(found);
        if (active) onDraft(run.runId, enriched);
      }
      return found !== undefined;
    };
    const poll = async () => {
      if (cancelLock.current) {
        timer = setTimeout(() => void poll(), 1_000);
        return;
      }
      try {
        const result = await client.readRun(run.runId);
        if (!active) return;
        setState(result);
        setFailedRead(false);
        if (result.status === "draft") {
          const handedOff = await client.handoff(run.runId);
          const draft = await enrichDraft(handedOff);
          if (active) onDraft(run.runId, draft);
          return;
        }
        if (
          result.status === "running" ||
          result.status === "cleaning" ||
          (result.status === "failed" && result.reason === "cleanup_failed")
        )
          timer = setTimeout(() => void poll(), 1_500);
        else {
          if (result.status === "failed" && !reportedFailure.current) {
            reportedFailure.current = true;
            onFailed?.(run.input);
          }
          await recoveredDraft();
        }
      } catch (cause) {
        try {
          if (!active || (await recoveredDraft())) return;
          if (classifyFailure(cause) === "missing") {
            // Only retire a missing handle after checking for a delivered draft.
            // A failed recovery read must remain reconnectable instead.
            if (active) {
              setState({ runId: run.runId, status: "expired" });
              setFailedRead(false);
            }
            return;
          }
        } catch {
          /* Keep the same handle for a later reconnect. */
        }
        if (active) setFailedRead(true);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [attempt, client, enabled, onDraft, onFailed, run.runId, run.input]);

  async function cancel() {
    if (cancelLock.current || !enabled) return;
    cancelLock.current = true;
    setCancelling(true);
    try {
      setState(await client.cancel(run.runId));
      setAttempt((value) => value + 1);
    } catch {
      setFailedRead(true);
    } finally {
      cancelLock.current = false;
      setCancelling(false);
    }
  }

  const progress = failedRead
    ? "Connection interrupted. Reconnect to the same work."
    : !state
      ? "Reconnecting..."
      : state.status === "running"
        ? state.phase === "researching"
          ? "Researching sources..."
          : state.phase === "writing"
            ? "Writing your draft..."
            : "Starting..."
        : state.status === "cleaning"
          ? "Finishing cleanup..."
          : state.status === "draft"
            ? "Saving your temporary draft..."
            : state.status === "cancelled"
              ? "Generation cancelled."
              : state.status === "expired"
                ? "This generation expired or is no longer available."
                : state.status === "failed" && state.reason === "cleanup_failed"
                  ? "Cleanup is pending. Your original is unchanged."
                  : run.noteId === null
                    ? "Generation failed. Your request text is preserved."
                    : "Generation failed. Your original is unchanged.";
  const failing = failedRead || state?.status === "failed";
  const terminal =
    state?.status === "cancelled" ||
    state?.status === "expired" ||
    (state?.status === "failed" && state.reason !== "cleanup_failed");
  return (
    <section aria-label="Organize progress" className="organize-progress">
      {/* Both live regions stay mounted so a progress-to-failure switch is announced. */}
      <div>
        <p role="status">{failing ? null : progress}</p>
        <p role="alert">{failing ? progress : null}</p>
      </div>
      {terminal && !run.input && run.noteId && (
        <p>Dismiss this run and enter your instruction again to start a new draft.</p>
      )}
      {state?.status === "running" && state.stalled && (
        <p>No recent progress. You can keep waiting or cancel.</p>
      )}
      <div className="organize-progress-actions">
        {failedRead && (
          <Button
            variant="ghost"
            size="sm"
            disabled={!enabled || cancelling}
            onClick={() => setAttempt((value) => value + 1)}
          >
            Reconnect generation
          </Button>
        )}
        {terminal ? (
          <>
            <Button variant="ghost" size="sm" onClick={onDismiss}>
              Dismiss generation
            </Button>
            {onRetry && (
              <Button size="sm" disabled={!enabled} onClick={onRetry}>
                Retry generation
              </Button>
            )}
          </>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            disabled={!enabled || cancelling}
            onClick={() => void cancel()}
          >
            {cancelling ? "Cancelling..." : "Cancel generation"}
          </Button>
        )}
      </div>
    </section>
  );
}
