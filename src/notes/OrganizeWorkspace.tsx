import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { NoteDraft } from "../../shared/drafts";
import type { OrganizeRunResponse } from "../../shared/organize";
import { type OrganizeClient, type RecoverableRequestSummary } from "./organize-store";
import { NotesRequestError, type NoteSnapshot } from "./notes-store";
import { classifyFailure } from "./editor-state";
import { AIDraftPanel } from "./AIDraftPanel";
import "./organize-workspace.css";
import { visibleTimeout } from "../lib/visible-polling.ts";

type Run = { runId: string };

/** Resume work started before new-note requests moved into chat. */
export function OrganizeWorkspace({
  source,
  mode = "enhanced",
  enabled,
  onSaved,
  onCheckNotes,
  client,
}: {
  client: OrganizeClient;
  source: NoteSnapshot | null;
  mode?: "plain" | "enhanced";
  enabled: boolean;
  onSaved: (note: NoteSnapshot) => void;
  onCheckNotes: () => Promise<void>;
}) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [drafts, setDrafts] = useState<NoteDraft[]>([]);
  const [showOtherDraftsAt, setShowOtherDraftsAt] = useState<string | null | undefined>(undefined);
  const [recoverableRequests, setRecoverableRequests] = useState<RecoverableRequestSummary[]>([]);
  const [recoveryListFailed, setRecoveryListFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [recovered, setRecovered] = useState<{ runId: string; text: string } | null>(null);
  const [restoringRunId, setRestoringRunId] = useState<string | null>(null);

  const finishedDrafts = useRef(new Set<string>());
  const finishedRuns = useRef(new Set<string>());
  const recoveryListVersion = useRef(0);
  const alive = useRef(true);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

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
      // Runs of a saved note are Enhanced generations; the note's Enhanced layer follows them.
      setRuns((current) => [
        ...current,
        ...result.runs
          .filter(
            (run) =>
              run.noteId === null &&
              !finishedRuns.current.has(run.runId) &&
              !current.some((item) => item.runId === run.runId),
          )
          .map(({ runId }) => ({ runId })),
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

  async function showFailedRequest(runId: string) {
    if (!enabled || restoringRunId !== null) return;
    if (recovered?.runId === runId) {
      setRecovered(null);
      return;
    }
    setRestoringRunId(runId);
    setFailure(null);
    try {
      const { text } = await client.recoverRequest(runId);
      if (alive.current) setRecovered({ runId, text });
    } catch {
      if (alive.current) setFailure("Could not load the previous request.");
    } finally {
      if (alive.current) setRestoringRunId(null);
    }
  }

  const receiveDraft = useCallback((runId: string, draft: NoteDraft) => {
    finishedRuns.current.add(runId);
    setRuns((current) => current.filter((run) => run.runId !== runId));
    setRecoverableRequests((current) => current.filter((item) => item.runId !== runId));
    if (!finishedDrafts.current.has(draft.id))
      setDrafts((current) => [...current.filter((item) => item.id !== draft.id), draft]);
  }, []);

  const currentNoteId = source?.note.id ?? null;
  const visibleDraftIds = new Set(
    drafts
      .filter((draft) => {
        const draftNoteId = draft.source?.noteId ?? null;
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
      {!reviewingDraft && recoverableRequests.length > 0 && (
        <section
          aria-label="Recoverable failed requests"
          className="organize-recoverable-banner space-y-2"
        >
          <p className="text-sm">Copy a failed request to retry it in chat.</p>
          <ul className="organize-recoverable-list">
            {recoverableRequests.map(({ runId }, index) => (
              <li key={runId}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-expanded={recovered?.runId === runId}
                  disabled={!enabled || restoringRunId !== null}
                  onClick={() => void showFailedRequest(runId)}
                >
                  {restoringRunId === runId
                    ? "Loading..."
                    : recovered?.runId === runId
                      ? "Hide request"
                      : "Show failed request"}
                  {recoverableRequests.length > 1 && ` ${index + 1}`}
                </Button>
                {recovered?.runId === runId && (
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap select-text">
                    {recovered.text}
                  </pre>
                )}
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
      {failure && (
        <div className="space-y-2">
          <p role="alert">{failure}</p>
          <Button variant="outline" disabled={!enabled} onClick={() => void recover()}>
            Reconnect
          </Button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {runs.map((run) => (
        <RunPanel
          key={run.runId}
          run={run}
          client={client}
          enabled={enabled}
          onDraft={receiveDraft}
          onFailed={refreshRecoverableRequests}
          onDismiss={() => {
            finishedRuns.current.add(run.runId);
            setRuns((current) => current.filter((item) => item.runId !== run.runId));
          }}
        />
      ))}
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
  onFailed,
}: {
  run: Run;
  client: OrganizeClient;
  enabled: boolean;
  onDraft: (runId: string, draft: NoteDraft) => void;
  onDismiss: () => void;
  onFailed: () => void;
}) {
  const [state, setState] = useState<OrganizeRunResponse | null>(null);
  const [failedRead, setFailedRead] = useState<false | "timeout" | "interrupted">(false);
  const [attempt, setAttempt] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const cancelLock = useRef(false);
  const reportedFailure = useRef(false);
  const cleanupRetryUsed = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let cancelNext = () => {};
    const recoveredDraft = async () => {
      const work = await client.list({ includeRequests: true });
      const found = work.drafts.find((item) => item.id === run.runId);
      if (active && found) onDraft(run.runId, found);
      return found !== undefined;
    };
    const poll = async () => {
      if (cancelLock.current) {
        cancelNext = visibleTimeout(() => void poll(), 1_000);
        return;
      }
      try {
        const result = await client.readRun(run.runId);
        if (!active) return;
        setState(result);
        setFailedRead(false);
        if (result.status === "draft") {
          const draft = await client.handoff(run.runId);
          if (active) onDraft(run.runId, draft);
          return;
        }
        // Reading retries cleanup on the server. Leave persistent failures to hourly repair.
        if (result.status === "failed" && result.reason === "cleanup_failed") {
          if (cleanupRetryUsed.current) return;
          cleanupRetryUsed.current = true;
          cancelNext = visibleTimeout(() => void poll(), 60_000);
        } else if (result.status === "running" || result.status === "cleaning")
          cancelNext = visibleTimeout(() => void poll(), 1_500);
        else {
          if (
            (result.status === "failed" || result.status === "clarification") &&
            !reportedFailure.current
          ) {
            reportedFailure.current = true;
            onFailed();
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
        if (active)
          setFailedRead(
            cause instanceof NotesRequestError && cause.status === 504 ? "timeout" : "interrupted",
          );
      }
    };
    void poll();
    return () => {
      active = false;
      cancelNext();
    };
  }, [attempt, client, enabled, onDraft, onFailed, run.runId]);

  async function cancel() {
    if (cancelLock.current || !enabled) return;
    cancelLock.current = true;
    setCancelling(true);
    try {
      setState(await client.cancel(run.runId));
      setAttempt((value) => value + 1);
    } catch {
      setFailedRead("interrupted");
    } finally {
      cancelLock.current = false;
      setCancelling(false);
    }
  }

  const cleanupPending = state?.status === "failed" && state.reason === "cleanup_failed";
  const progress =
    failedRead === "timeout"
      ? "Checking draft generation timed out. This check did not change saved notes. Reconnect to the same run."
      : failedRead
        ? "Connection interrupted. Reconnect to the same work."
        : !state
          ? "Reconnecting..."
          : state.status === "clarification"
            ? state.prompt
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
                      ? "This draft is no longer available."
                      : cleanupPending
                        ? "Cleanup is pending. Your original is unchanged."
                        : "Generation failed. Your request text is preserved.";
  const failing = failedRead || state?.status === "failed";
  const terminal =
    state?.status === "clarification" ||
    state?.status === "cancelled" ||
    state?.status === "expired" ||
    (state?.status === "failed" && !cleanupPending);
  return (
    <section aria-label="Organize progress" className="organize-progress">
      {/* Both live regions stay mounted so a progress-to-failure switch is announced. */}
      <div>
        <p role="status">{failing ? null : progress}</p>
        <p role="alert">{failing ? progress : null}</p>
      </div>
      {state?.status === "running" && state.stalled && (
        <p>No recent progress. You can keep waiting or cancel.</p>
      )}
      <div className="organize-progress-actions">
        {(failedRead || cleanupPending) && (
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
          <Button variant="ghost" size="sm" onClick={onDismiss}>
            Dismiss generation
          </Button>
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
