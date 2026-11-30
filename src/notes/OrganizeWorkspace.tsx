import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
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

type Run = { runId: string; noteId: string | null };
type RunInput =
  | { kind: "request"; text: string }
  | { kind: "note"; noteId: string; instruction?: string };

const MAX_INPUT_LENGTH = 100_000;

export function OrganizeWorkspace({
  source,
  sourceDirty,
  hasEditorDraft = source !== null,
  selectionKey,
  enabled,
  canStart,
  prepareSource,
  onSaved,
  onCheckNotes,
  client,
}: {
  client: OrganizeClient;
  source: NoteSnapshot | null;
  sourceDirty: boolean;
  hasEditorDraft?: boolean;
  selectionKey?: number;
  enabled: boolean;
  canStart: boolean;
  prepareSource: () => Promise<NoteSnapshot | undefined>;
  onSaved: (note: NoteSnapshot) => void;
  onCheckNotes: () => Promise<void>;
}) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [runInputs, setRunInputs] = useState<Record<string, RunInput>>({});
  const [drafts, setDrafts] = useState<NoteDraft[]>([]);
  const [recoverableRequests, setRecoverableRequests] = useState<RecoverableRequestSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [requestText, setRequestText] = useState("");
  const [requestComposerPreference, setRequestComposerPreference] = useState<boolean | null>(null);
  const [restoringRunId, setRestoringRunId] = useState<string | null>(null);

  const startingRef = useRef(false);
  const finishedDrafts = useRef(new Set<string>());
  const finishedRuns = useRef(new Set<string>());
  const runInputsRef = useRef<Record<string, RunInput>>({});
  useEffect(() => {
    runInputsRef.current = runInputs;
  }, [runInputs]);
  const pendingNoteStart = useRef<{
    key: string;
    noteId: string;
    instruction: string;
    etag: string;
  } | null>(null);
  const pendingRequestStart = useRef<{ key: string; text: string } | null>(null);
  const previousSourceId = useRef<string | null>(source?.note.id ?? null);
  const previousSelectionKey = useRef<number | undefined>(selectionKey);
  const sourceIdRef = useRef<string | null>(source?.note.id ?? null);
  const requestTextRef = useRef(requestText);
  const requestInputRef = useRef<HTMLTextAreaElement>(null);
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
      pendingNoteStart.current = null;
    } else if (nextId !== previousSourceId.current) {
      pendingNoteStart.current = null;
    }
    previousSourceId.current = nextId;
    previousSelectionKey.current = selectionKey;
  }, [source?.note.id, selectionKey]);

  const refreshRecoverableRequests = useCallback(async () => {
    if (!enabledRef.current || !client.listRecoverableRequests) return;
    try {
      const items = await client.listRecoverableRequests();
      if (alive.current) setRecoverableRequests(items);
    } catch {
      // Optional recovery endpoint: ignore unavailability so main draft recovery still succeeds.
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

  async function start(overrideInstruction?: string) {
    if (startingRef.current || !enabled || !loaded || !canStart) return;
    const activeInstruction = overrideInstruction ?? instruction;
    if (activeInstruction.length > MAX_INPUT_LENGTH) {
      setFailure("Organize instructions must be 100,000 characters or fewer.");
      return;
    }
    startingRef.current = true;
    setStarting(true);
    setFailure(null);
    setNotice(null);
    const hasInstruction = activeInstruction.trim().length > 0;
    try {
      const snapshot = await prepareSource();
      if (!snapshot || !alive.current || !enabledRef.current) return;
      let result: { runId: string; status: "accepted" | "cleanup_pending" };
      if (hasInstruction) {
        const pending =
          overrideInstruction === undefined &&
          pendingNoteStart.current &&
          pendingNoteStart.current.noteId === snapshot.note.id &&
          pendingNoteStart.current.instruction === activeInstruction &&
          pendingNoteStart.current.etag === snapshot.etag
            ? pendingNoteStart.current
            : {
                key: crypto.randomUUID(),
                noteId: snapshot.note.id,
                instruction: activeInstruction,
                etag: snapshot.etag,
              };
        pendingNoteStart.current = pending;
        result = await client.startRun(
          { kind: "note", noteId: snapshot.note.id, instruction: activeInstruction },
          pending.key,
          snapshot.etag,
        );
        pendingNoteStart.current = null;
      } else {
        result = await client.start(snapshot.note.id, snapshot.etag);
      }
      if (alive.current) {
        finishedRuns.current.delete(result.runId);
        setRunInputs((current) => ({
          ...current,
          [result.runId]: {
            kind: "note",
            noteId: snapshot.note.id,
            instruction: hasInstruction ? activeInstruction : undefined,
          },
        }));
        setRuns((current) => [
          ...current.filter((run) => run.runId !== result.runId),
          { runId: result.runId, noteId: snapshot.note.id },
        ]);
      }
    } catch (cause) {
      if (!alive.current) return;
      // 412: the saved note revision is stale. 409: an AI draft for this note already exists.
      const kind = classifyFailure(cause);
      if (cause instanceof NotesRequestError && cause.status === 429) {
        pendingNoteStart.current = null;
        setFailure("Too many organize runs are in progress. Finish or cancel one, then try again.");
      } else if (kind === "conflict") {
        pendingNoteStart.current = null;
        setFailure(
          "The saved note changed before Organize started. Reload or compare the latest note, then try again.",
        );
      } else if (kind === "creation-conflict") {
        pendingNoteStart.current = null;
        await recover();
        setFailure("Save or discard the existing AI draft before organizing this note again.");
      } else {
        if (cause instanceof NotesRequestError && [400, 404, 422, 428].includes(cause.status)) {
          pendingNoteStart.current = null;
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
      if (alive.current) setStarting(false);
    }
  }

  async function startRequest(overrideText?: string) {
    if (startingRef.current || !enabled || !loaded) return;
    const submitted = overrideText ?? requestText;
    if (submitted.trim().length === 0 || submitted.length > MAX_INPUT_LENGTH) {
      setFailure("Enter a request or rough text up to 100,000 characters.");
      return;
    }
    startingRef.current = true;
    setStarting(true);
    setFailure(null);
    setNotice(null);
    try {
      const pending =
        overrideText === undefined && pendingRequestStart.current?.text === submitted
          ? pendingRequestStart.current
          : { key: crypto.randomUUID(), text: submitted };
      pendingRequestStart.current = pending;
      const result = await client.startRun({ kind: "request", text: submitted }, pending.key);
      pendingRequestStart.current = null;
      if (alive.current) {
        finishedRuns.current.delete(result.runId);
        setRunInputs((current) => ({
          ...current,
          [result.runId]: { kind: "request", text: submitted },
        }));
        setRuns((current) => [
          ...current.filter((run) => run.runId !== result.runId),
          { runId: result.runId, noteId: null },
        ]);
        setRequestText((current) => (current === submitted ? "" : current));
        setRequestComposerPreference(false);
      }
    } catch (cause) {
      if (!alive.current) return;
      const kind = classifyFailure(cause);
      if (cause instanceof NotesRequestError && cause.status === 429) {
        pendingRequestStart.current = null;
        setFailure("Too many organize runs are in progress. Finish or cancel one, then try again.");
      } else if (kind === "creation-conflict") {
        pendingRequestStart.current = null;
        await recover();
        setFailure("Could not start a new draft with that request. Reconnect or try again.");
      } else if (cause instanceof NotesRequestError && [400, 422].includes(cause.status)) {
        pendingRequestStart.current = null;
        setFailure("Enter a request or rough text up to 100,000 characters.");
      } else {
        await recover();
        setFailure(
          "Could not confirm draft creation started. Your text is preserved; reconnect or retry.",
        );
      }
    } finally {
      startingRef.current = false;
      if (alive.current) setStarting(false);
    }
  }

  async function restoreFailedRequest(runId: string) {
    if (!enabled || restoringRunId !== null) return;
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
      pendingRequestStart.current = null;
      setRequestText(recovered.text);
      setRequestComposerPreference(true);
      setRecoverableRequests((current) => current.filter((item) => item.runId !== runId));
      setNotice("Previous request text restored. Edit or submit to try again.");
      requestAnimationFrame(() => requestInputRef.current?.focus());
    } catch {
      if (alive.current) {
        setFailure("Could not restore the previous request text. Try reconnecting.");
      }
    } finally {
      if (alive.current) setRestoringRunId(null);
    }
  }

  const handleRunFailed = useCallback(
    (runId: string) => {
      const savedInput = runInputsRef.current[runId];
      if (savedInput?.kind === "request") {
        setRequestText((current) => (current.trim().length === 0 ? savedInput.text : current));
        setRequestComposerPreference(true);
      } else if (
        savedInput?.kind === "note" &&
        savedInput.instruction &&
        sourceIdRef.current === savedInput.noteId
      ) {
        setInstruction((current) =>
          current.trim().length === 0 ? (savedInput.instruction ?? "") : current,
        );
      }
      void refreshRecoverableRequests();
    },
    [refreshRecoverableRequests],
  );

  const receiveDraft = useCallback((runId: string, draft: NoteDraft) => {
    finishedRuns.current.add(runId);
    setRunInputs((current) => {
      if (!(runId in current)) return current;
      const { [runId]: _removed, ...rest } = current;
      return rest;
    });
    setRuns((current) => current.filter((run) => run.runId !== runId));
    setRecoverableRequests((current) => current.filter((item) => item.runId !== runId));
    if (!finishedDrafts.current.has(draft.id))
      setDrafts((current) => [...current.filter((item) => item.id !== draft.id), draft]);
  }, []);

  const selectedPending =
    source &&
    (runs.some((run) => run.noteId === source.note.id) ||
      drafts.some((draft) => draft.source?.noteId === source.note.id));
  const requestComposerOpen =
    requestComposerPreference ?? (!hasEditorDraft && runs.length === 0 && drafts.length === 0);
  const instructionTooLong = instruction.length > MAX_INPUT_LENGTH;
  const requestTooLong = requestText.length > MAX_INPUT_LENGTH;
  const requestSubmittable = requestText.trim().length > 0 && !requestTooLong;

  return (
    <section className="organize-workspace space-y-4" aria-label="Organize notes">
      <div className="organize-toolbar">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            disabled={
              !enabled ||
              !canStart ||
              !loaded ||
              starting ||
              !!selectedPending ||
              instructionTooLong
            }
            onClick={() => void start()}
          >
            {starting ? "Starting..." : sourceDirty || !source ? "Save & organize" : "Organize"}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!enabled || !loaded || starting}
            aria-expanded={requestComposerOpen}
            aria-controls="organize-request-composer"
            onClick={() => {
              const next = !requestComposerOpen;
              setRequestComposerPreference(next);
              if (next) requestAnimationFrame(() => requestInputRef.current?.focus());
            }}
          >
            {requestComposerOpen ? "Hide request composer" : "New draft from request"}
          </Button>
          {selectedPending && (
            <p className="text-sm text-muted-foreground">
              Finish the current AI draft before organizing this note again.
            </p>
          )}
        </div>
        {hasEditorDraft && (
          <div className="organize-instruction-field">
            <Label htmlFor="organize-instruction">Organize instruction (optional)</Label>
            <Input
              id="organize-instruction"
              value={instruction}
              disabled={!enabled || !canStart || !loaded || starting || !!selectedPending}
              placeholder="e.g., Organize with an objective, method, and open questions"
              onChange={(event) => {
                pendingNoteStart.current = null;
                setInstruction(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void start();
                }
              }}
            />
            {instructionTooLong && (
              <p role="alert" className="text-sm">
                Use 100,000 characters or fewer for the instruction.
              </p>
            )}
          </div>
        )}
      </div>

      {requestComposerOpen && (
        <form
          id="organize-request-composer"
          className="organize-request-form space-y-3"
          aria-label="Draft from request"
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
              rows={4}
              value={requestText}
              disabled={!enabled || !loaded || starting || restoringRunId !== null}
              placeholder="Create a note from an instruction or paste rough text..."
              onChange={(event) => {
                pendingRequestStart.current = null;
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
            <Button type="submit" disabled={!enabled || !loaded || starting || !requestSubmittable}>
              {starting ? "Starting..." : "Create draft"}
            </Button>
            <p className="text-sm text-muted-foreground">
              Creates a temporary model-generated draft to review before saving.
            </p>
          </div>
        </form>
      )}

      {recoverableRequests.length > 0 && (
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
                  disabled={!enabled || restoringRunId !== null}
                  onClick={() => void restoreFailedRequest(item.runId)}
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
        const savedInput = runInputs[run.runId];
        const canRetryNote =
          run.noteId !== null &&
          source?.note.id === run.noteId &&
          canStart &&
          !starting &&
          !instructionTooLong;
        const canRetryRequest =
          run.noteId === null &&
          !starting &&
          !requestTooLong &&
          (savedInput?.kind === "request" || requestText.trim().length > 0);
        const clearRunInput = (runId: string) =>
          setRunInputs((current) => {
            if (!(runId in current)) return current;
            const { [runId]: _removed, ...rest } = current;
            return rest;
          });
        return (
          <RunPanel
            key={run.runId}
            run={run}
            client={client}
            enabled={enabled}
            onDraft={receiveDraft}
            onFailed={handleRunFailed}
            onRetry={
              canRetryNote
                ? () => {
                    const savedInstruction =
                      instruction.trim().length > 0
                        ? instruction
                        : savedInput?.kind === "note"
                          ? savedInput.instruction
                          : undefined;
                    finishedRuns.current.add(run.runId);
                    clearRunInput(run.runId);
                    setRuns((current) => current.filter((item) => item.runId !== run.runId));
                    void start(savedInstruction);
                  }
                : canRetryRequest
                  ? () => {
                      const textToRetry =
                        requestText.trim().length > 0
                          ? requestText
                          : savedInput?.kind === "request"
                            ? savedInput.text
                            : requestText;
                      finishedRuns.current.add(run.runId);
                      clearRunInput(run.runId);
                      setRuns((current) => current.filter((item) => item.runId !== run.runId));
                      void startRequest(textToRetry);
                    }
                  : undefined
            }
            onDismiss={() => {
              finishedRuns.current.add(run.runId);
              clearRunInput(run.runId);
              setRuns((current) => current.filter((item) => item.runId !== run.runId));
            }}
          />
        );
      })}
      <div className="ai-draft-list">
        {drafts.map((draft) => (
          <AIDraftPanel
            key={draft.id}
            initial={draft}
            client={client}
            enabled={enabled}
            standalone={!hasEditorDraft}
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
  onFailed?: (runId: string) => void;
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
            onFailed?.(run.runId);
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
  }, [attempt, client, enabled, onDraft, onFailed, run.runId, run.noteId]);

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
    <section aria-label="Organize progress" className="organize-progress space-y-3">
      <h2 className="font-medium">
        {run.noteId === null ? "Creating your draft" : "Organizing your note"}
      </h2>
      {/* Both live regions stay mounted so a progress-to-failure switch is announced. */}
      <div>
        <p role="status">{failing ? null : progress}</p>
        <p role="alert">{failing ? progress : null}</p>
      </div>
      {state?.status === "running" && state.stalled && (
        <p>No recent progress. You can keep waiting or cancel.</p>
      )}
      <div className="flex flex-wrap gap-3">
        {failedRead && (
          <Button
            variant="outline"
            disabled={!enabled || cancelling}
            onClick={() => setAttempt((value) => value + 1)}
          >
            Reconnect generation
          </Button>
        )}
        {terminal ? (
          <>
            <Button variant="outline" onClick={onDismiss}>
              Dismiss generation
            </Button>
            {onRetry && (
              <Button disabled={!enabled} onClick={onRetry}>
                Retry generation
              </Button>
            )}
          </>
        ) : (
          <Button variant="outline" disabled={!enabled || cancelling} onClick={() => void cancel()}>
            {cancelling ? "Cancelling..." : "Cancel generation"}
          </Button>
        )}
      </div>
    </section>
  );
}
