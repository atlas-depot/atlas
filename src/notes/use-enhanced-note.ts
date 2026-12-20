import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { canonicalNoteContent, type NoteContent } from "../../shared/document";
import type { NoteEnhancement, NoteEnhancements } from "../../shared/enhancements";
import type { NoteEditorHistory } from "./BlockNoteEditor";
import { classifyFailure } from "./editor-state";
import { NotesRequestError, type NoteSnapshot } from "./notes-store";
import type { OrganizeClient } from "./organize-store";

const POLL_MS = 1_500;
const CLEANUP_RETRY_MS = 60_000;
const SAVE_DELAY_MS = 650;
/** Server failures in a row after which publishing a finished run stops and reports. */
const PUBLISH_ATTEMPTS = 4;
export const MAX_INSTRUCTION_LENGTH = 100_000;

type Version = NoteEnhancements["versions"][number];

/** One generation of a note's Enhanced layer, from its start until its version is published. */
type Generation = {
  noteId: string;
  runId: string;
  /** The current version when the run started; a newer one after expiry means it published. */
  baseVersion: number;
  phase: "starting" | "researching" | "writing" | "publishing";
  stalled: boolean;
  cancelling: boolean;
  cleanupRetryAt?: number | "paused";
  /** Kept so Try again after a failure repeats the same request. */
  instruction: string;
};

type Layer = {
  noteId: string;
  status: "loading" | "ready" | "failed";
  current: NoteEnhancement | null;
  versions: Version[];
};

/** Local text of the current version; `content` differs from the saved version once edited. */
type Local = { noteId: string; version: number; content: NoteContent };

export type EnhancedSaveError = "conflict" | "missing" | "failed";

const same = (left: NoteContent, right: NoteContent) =>
  canonicalNoteContent(left) === canonicalNoteContent(right);

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/**
 * The Enhanced layer of the open note: the model's version, kept with the note and never
 * written into it. Generation starts only from `generate`; hand edits autosave to the
 * current version with If-Match and stop on a conflict instead of replacing local text.
 */
export function useEnhancedNote({
  client,
  note,
  visible,
  enabled,
  canStart,
  prepareSource,
}: {
  client: OrganizeClient | undefined;
  note: NoteSnapshot | null;
  /** The Enhanced view is on screen; reads happen only then. */
  visible: boolean;
  enabled: boolean;
  canStart: boolean;
  /** Saves the user's own notes first and returns the revision the run is bound to. */
  prepareSource: () => Promise<NoteSnapshot | undefined>;
}) {
  const noteId = note?.note.id ?? null;
  const noteEtag = note?.etag ?? null;
  const [layer, setLayer] = useState<Layer | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [runs, setRuns] = useState<Generation[]>([]);
  const [starting, setStarting] = useState(false);
  const [generationError, setGenerationError] = useState<{
    noteId: string | null;
    message: string;
    instruction: string;
  } | null>(null);
  const [local, setLocal] = useState<Local | null>(null);
  const [editorValid, setEditorValid] = useState(true);
  const [editorKey, setEditorKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<EnhancedSaveError | null>(null);
  const [viewing, setViewing] = useState<NoteEnhancement | null>(null);
  const [versionError, setVersionError] = useState(false);
  const [history, setHistory] = useState<NoteEditorHistory | null>(null);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [livePreview, setLivePreview] = useState<{ runId: string; text: string } | null>(null);

  const alive = useRef(true);
  const enabledRef = useRef(enabled);
  const noteIdRef = useRef(noteId);
  const layerRef = useRef(layer);
  const localRef = useRef(local);
  const validRef = useRef(true);
  const runsRef = useRef(runs);
  const polling = useRef(new Set<string>());
  const finishedRuns = useRef(new Set<string>());
  const cancelRequested = useRef(new Set<string>());
  const flight = useRef<Promise<boolean> | null>(null);
  // Counts accepted saves and publishes, so a read that began before one cannot replace it.
  const accepted = useRef(0);
  const versionRequest = useRef(0);
  const startingRef = useRef(false);
  const recovered = useRef(false);
  // A keyed start keeps its key until the outcome is known, so a retry cannot start twice.
  const startKeys = useRef(new Map<string, { key: string; text: string; etag: string }>());
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    enabledRef.current = enabled;
    noteIdRef.current = noteId;
    layerRef.current = layer;
    localRef.current = local;
    runsRef.current = runs;
  });

  const current = layer?.noteId === noteId ? layer.current : null;
  const dirty =
    !editorValid ||
    (local !== null &&
      current !== null &&
      local.noteId === current.noteId &&
      local.version === current.version &&
      !same(local.content, current.content));

  /** Accept a server version as the saved state of the layer it belongs to. */
  const acceptCurrent = useCallback((value: NoteEnhancement, versions?: Version[]) => {
    // The ref moves now: the save loop compares against it before React renders again.
    const previous = layerRef.current;
    const known = previous?.noteId === value.noteId ? previous.versions : [];
    const entry = { version: value.version, editedAt: value.editedAt, createdAt: value.createdAt };
    const merged = versions ?? [entry, ...known.filter((item) => item.version !== value.version)];
    const next: Layer = {
      noteId: value.noteId,
      status: "ready",
      current: value,
      versions: merged.toSorted((left, right) => right.version - left.version),
    };
    layerRef.current = next;
    accepted.current += 1;
    setLayer(next);
  }, []);

  /** Replace the editor's text with a server version: a new version, a reload or another note. */
  const resetLocal = useCallback((value: NoteEnhancement | null) => {
    const next = value && { noteId: value.noteId, version: value.version, content: value.content };
    localRef.current = next;
    validRef.current = true;
    setLocal(next);
    setEditorValid(true);
    setSaveError(null);
    setEditorKey((key) => key + 1);
  }, []);

  // Read the layer while it is on screen; a saved change to "My notes" re-reads its staleness.
  useEffect(() => {
    if (!client || !visible || !enabled || noteId === null) return;
    let active = true;
    const began = accepted.current;
    client.readEnhanced(noteId).then(
      (value) => {
        if (!active || !alive.current || noteIdRef.current !== noteId) return;
        const known = layerRef.current?.noteId === noteId ? layerRef.current.current : null;
        // A save or publish accepted since this read began is newer than what it saw.
        if (known && accepted.current !== began) return;
        const edited =
          localRef.current !== null &&
          known !== null &&
          localRef.current.version === known.version &&
          !same(localRef.current.content, known.content);
        if (value.current && known && value.current.etag === known.etag) {
          acceptCurrent(value.current, value.versions);
        } else if (edited || (flight.current && layerRef.current?.noteId === noteId)) {
          // Keep unsaved hand edits on their base revision; the next save reports a conflict.
          // A save still in flight for the note just left does not hold this note's read back.
          setLayer((previous) =>
            previous && previous.noteId === noteId
              ? { ...previous, status: "ready", versions: value.versions }
              : previous,
          );
        } else {
          setLayer({ noteId, status: "ready", current: value.current, versions: value.versions });
          layerRef.current = {
            noteId,
            status: "ready",
            current: value.current,
            versions: value.versions,
          };
          resetLocal(value.current);
        }
      },
      () => {
        if (!active || !alive.current || noteIdRef.current !== noteId) return;
        setLayer((previous) =>
          previous?.noteId === noteId && previous.status === "ready"
            ? previous
            : { noteId, status: "failed", current: null, versions: [] },
        );
      },
    );
    return () => {
      active = false;
    };
  }, [acceptCurrent, client, enabled, loadAttempt, noteEtag, noteId, resetLocal, visible]);

  // Another note: leave its old version view and keep pending hand edits on their way.
  const previousNote = useRef(noteId);
  useEffect(() => {
    if (previousNote.current === noteId) return;
    const left = localRef.current;
    const leftLayer = layerRef.current;
    if (
      client &&
      left &&
      leftLayer?.current &&
      left.noteId === leftLayer.current.noteId &&
      left.version === leftLayer.current.version &&
      validRef.current &&
      !same(left.content, leftLayer.current.content) &&
      !flight.current
    ) {
      // Best effort: the debounce had not fired yet. Errors stay with the left note.
      void client.updateEnhanced(left.noteId, left.content, leftLayer.current.etag).catch(() => {});
    }
    previousNote.current = noteId;
    versionRequest.current += 1;
    setViewing(null);
    setVersionError(false);
    setRegenerateOpen(false);
    setSaveError(null);
    setHistory(null);
  }, [client, noteId]);

  /** Autosave of hand edits: one PUT at a time, always against the last saved revision. */
  const persist = useCallback((): Promise<boolean> => {
    if (flight.current) return flight.current;
    if (!client) return Promise.resolve(false);
    const run = async () => {
      setSaving(true);
      try {
        for (;;) {
          // Text the editor rejects is not saved, and is not reported as saved either.
          if (!validRef.current) return false;
          const submitted = localRef.current;
          const base = layerRef.current?.current;
          if (
            !submitted ||
            !base ||
            !enabledRef.current ||
            submitted.noteId !== base.noteId ||
            submitted.version !== base.version ||
            same(submitted.content, base.content)
          )
            return true;
          let saved: NoteEnhancement;
          try {
            saved = await client.updateEnhanced(submitted.noteId, submitted.content, base.etag);
          } catch (cause) {
            // A lost response may already have committed this text. Read before reporting
            // a conflict; never overwrite a different version from another tab.
            if (cause instanceof NotesRequestError && cause.status !== 412) throw cause;
            const latest = await client.readEnhanced(submitted.noteId);
            if (
              !latest.current ||
              latest.current.version !== submitted.version ||
              !same(latest.current.content, submitted.content)
            )
              throw cause;
            saved = latest.current;
          }
          if (!alive.current) return false;
          if (layerRef.current?.noteId === saved.noteId) acceptCurrent(saved);
        }
      } catch (cause) {
        if (!alive.current) return false;
        const kind = classifyFailure(cause);
        setSaveError(kind === "conflict" ? "conflict" : kind === "missing" ? "missing" : "failed");
        return false;
      } finally {
        if (alive.current) setSaving(false);
      }
    };
    // Cleared here, after the assignment below: a run with nothing to save ends before it.
    const promise = run().then((result) => {
      flight.current = null;
      if (result && alive.current) setSaveError(null);
      return result;
    });
    flight.current = promise;
    return promise;
  }, [acceptCurrent, client]);

  useEffect(() => {
    if (!dirty || !enabled || !editorValid || saveError || viewing) return;
    const timer = setTimeout(() => void persist(), SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [dirty, editorValid, enabled, local, persist, saveError, viewing]);

  useEffect(() => {
    if (!dirty && !saving) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, saving]);

  const finishRun = useCallback((runId: string) => {
    finishedRuns.current.add(runId);
    polling.current.delete(runId);
    setRuns((previous) => previous.filter((run) => run.runId !== runId));
  }, []);

  const publishFailures = useRef(new Map<string, number>());
  const failRun = useCallback(
    (run: Generation, message: string) => {
      finishRun(run.runId);
      setGenerationError({ noteId: run.noteId, message, instruction: run.instruction });
    },
    [finishRun],
  );

  const pollOnce = useCallback(
    async (run: Generation) => {
      if (!client || polling.current.has(run.runId) || finishedRuns.current.has(run.runId)) return;
      polling.current.add(run.runId);
      const update = (patch: Partial<Generation>) =>
        setRuns((previous) =>
          previous.map((item) => (item.runId === run.runId ? { ...item, ...patch } : item)),
        );
      try {
        const state = await client.readRun(run.runId);
        if (!alive.current || finishedRuns.current.has(run.runId)) return;
        if (state.status === "running") {
          update({ phase: state.phase, stalled: state.stalled === true });
        } else if (state.status === "draft") {
          update({ phase: "publishing", stalled: false });
          let published: NoteEnhancement;
          try {
            published = await client.enhance(run.runId);
          } catch (cause) {
            // A publish the server cannot complete would otherwise show "Finishing..." forever.
            const failures = (publishFailures.current.get(run.runId) ?? 0) + 1;
            publishFailures.current.set(run.runId, failures);
            const exhausted =
              cause instanceof NotesRequestError &&
              cause.status >= 500 &&
              failures >= PUBLISH_ATTEMPTS;
            if (!exhausted) throw cause;
            if (alive.current)
              failRun(run, "Atlas could not enhance these notes. Your notes are unchanged.");
            return;
          }
          if (!alive.current) return;
          // The run ends, and the editor unlocks, only after a pending save of hand edits:
          // text typed in between would be replaced by the published version.
          const leftEdits = flight.current;
          if (leftEdits) await leftEdits;
          if (!alive.current) return;
          finishRun(run.runId);
          if (noteIdRef.current === published.noteId) {
            acceptCurrent(published);
            resetLocal(published);
            setViewing(null);
          }
        } else if (
          state.status === "cancelled" ||
          (cancelRequested.current.has(run.runId) &&
            (state.status === "expired" || state.status === "failed"))
        ) {
          // A run the user cancelled ends quietly, whatever cleanup reports.
          finishRun(run.runId);
        } else if (state.status === "expired") {
          // Another tab may have published this run already; that is not a failure.
          const latest = await client.readEnhanced(run.noteId).catch(() => null);
          if (!alive.current) return;
          if (latest?.current && latest.current.version > run.baseVersion) {
            finishRun(run.runId);
            if (noteIdRef.current === run.noteId) {
              acceptCurrent(latest.current, latest.versions);
              resetLocal(latest.current);
            }
          } else failRun(run, "This generation expired before it finished. Try again.");
        } else if (state.status === "failed" && state.reason !== "cleanup_failed") {
          failRun(run, "Atlas could not enhance these notes. Your notes are unchanged.");
        } else if (state.status === "failed") {
          // Each read retries cleanup on the server. Allow one delayed attempt per run.
          update({
            cleanupRetryAt:
              run.cleanupRetryAt === undefined ? Date.now() + CLEANUP_RETRY_MS : "paused",
          });
        }
      } catch (cause) {
        if (!alive.current) return;
        if (classifyFailure(cause) === "missing")
          failRun(run, "This generation is no longer available. Try again.");
        else if (cause instanceof NotesRequestError && cause.status === 409)
          failRun(run, "Atlas could not enhance these notes. Your notes are unchanged.");
        else if (run.cleanupRetryAt !== undefined) update({ cleanupRetryAt: "paused" });
        // Other transport failures retry on the next tick with the same run.
      } finally {
        polling.current.delete(run.runId);
      }
    },
    [acceptCurrent, client, failRun, finishRun, resetLocal],
  );

  const tabVisible = useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "visible",
  );
  const pollableCount = runs.filter((run) => run.cleanupRetryAt !== "paused").length;
  useEffect(() => {
    if (!enabled || !tabVisible || pollableCount === 0) return;
    const tick = () => {
      for (const run of runsRef.current) {
        const retry = run.cleanupRetryAt;
        if (retry === undefined || (retry !== "paused" && retry <= Date.now())) void pollOnce(run);
      }
    };
    tick();
    const timer = window.setInterval(tick, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, pollOnce, pollableCount, tabVisible]);

  // Hiding the tab disconnects the preview and its reconnect timer, not the generation.
  const generating = runs.find((run) => run.noteId === noteId) ?? null;
  const followedRunId =
    enabled && visible && tabVisible && generating?.cleanupRetryAt === undefined
      ? (generating?.runId ?? null)
      : null;
  useEffect(() => {
    if (followedRunId === null || !client?.stream) return;
    const runId = followedRunId;
    const controller = new AbortController();
    let retry: number | undefined;
    let failures = 0;
    const open = async () => {
      let received = false;
      let reason = "closed";
      try {
        reason =
          (await client.stream?.(runId, {
            signal: controller.signal,
            onPreview: ({ turnId, text }) => {
              received = true;
              if (turnId === runId) setLivePreview({ runId, text });
            },
          })) ?? "closed";
      } catch {
        reason = "closed";
      }
      // Finished or idle: the next poll publishes or reports the run.
      if (controller.signal.aborted || reason !== "closed") return;
      failures = received ? 0 : failures + 1;
      if (failures > 4) return;
      retry = window.setTimeout(open, received ? 1_000 : 3_000 * 2 ** (failures - 1));
    };
    void open();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
      setLivePreview((previous) => (previous?.runId === runId ? null : previous));
    };
  }, [client, followedRunId]);

  const track = useCallback((noteIdOfRun: string, runId: string, instruction = "") => {
    if (finishedRuns.current.has(runId)) return;
    setRuns((previous) => {
      if (previous.some((run) => run.runId === runId)) return previous;
      const base =
        layerRef.current?.noteId === noteIdOfRun ? (layerRef.current.current?.version ?? 0) : 0;
      return [
        ...previous,
        {
          noteId: noteIdOfRun,
          runId,
          baseVersion: base,
          phase: "starting",
          stalled: false,
          cancelling: false,
          instruction,
        },
      ];
    });
  }, []);

  /** Runs started in another tab or before a reload continue here. Returns their notes. */
  const recover = useCallback(async (): Promise<string[]> => {
    if (!client || !enabledRef.current) return [];
    try {
      const work = await client.list();
      if (!alive.current) return [];
      const tracked: string[] = [];
      for (const run of work.runs)
        if (run.noteId && !finishedRuns.current.has(run.runId)) {
          track(run.noteId, run.runId);
          tracked.push(run.noteId);
        }
      return tracked;
    } catch {
      /* A later start or reload reconnects. */
      return [];
    }
  }, [client, track]);

  useEffect(() => {
    if (!enabled || !client || recovered.current) return;
    recovered.current = true;
    void Promise.resolve().then(recover);
  }, [client, enabled, recover]);

  /** Resolves true once a run for the note is tracked, so the caller can drop its instruction. */
  async function generate(instruction = ""): Promise<boolean> {
    if (!client || startingRef.current || !enabled || !canStart || generating) return false;
    const text = instruction.trim() ? instruction : "";
    if (text.length > MAX_INSTRUCTION_LENGTH) return false;
    startingRef.current = true;
    setStarting(true);
    setGenerationError(null);
    setRegenerateOpen(false);
    let boundNote = noteId;
    try {
      // Hand edits reach the current version first, so they stay in Previous versions.
      if (dirty && !(await persist())) return false;
      const snapshot = await prepareSource();
      if (!snapshot || !alive.current) return false;
      boundNote = snapshot.note.id;
      let started: { runId: string };
      if (text) {
        const pending = startKeys.current.get(boundNote);
        const key =
          pending && pending.text === text && pending.etag === snapshot.etag
            ? pending.key
            : crypto.randomUUID();
        startKeys.current.set(boundNote, { key, text, etag: snapshot.etag });
        started = await client.startRun(
          { kind: "note", noteId: boundNote, instruction: text },
          key,
          snapshot.etag,
        );
      } else started = await client.start(boundNote, snapshot.etag);
      startKeys.current.delete(boundNote);
      if (alive.current) track(boundNote, started.runId, text);
      return true;
    } catch (cause) {
      if (!alive.current) return false;
      const kind = classifyFailure(cause);
      let message = "Could not confirm that Enhance started. Try again.";
      if (cause instanceof NotesRequestError && cause.status === 429) {
        message = "Too many generations are running. Wait for one to finish, then try again.";
      } else if (kind === "conflict") {
        message = "Your notes changed before Enhance started. Try again.";
      } else if (kind === "creation-conflict") {
        message = "Finish or discard the earlier AI draft of this note, then try again.";
      }
      if (kind === "conflict" || kind === "creation-conflict" || kind === "missing")
        startKeys.current.delete(boundNote ?? "");
      // The start may have reached the server: reconnect to it rather than starting twice.
      // Its answer is used directly: the tracked run is not in the rendered list yet.
      const reconnected = boundNote !== null && (await recover()).includes(boundNote);
      if (!alive.current) return false;
      if (reconnected || runsRef.current.some((run) => run.noteId === boundNote)) return true;
      setGenerationError({ noteId: boundNote, message, instruction: text });
      return false;
    } finally {
      startingRef.current = false;
      if (alive.current) setStarting(false);
    }
  }

  async function cancel() {
    if (!client || !generating || generating.cancelling) return;
    const run = generating;
    setRuns((previous) =>
      previous.map((item) => (item.runId === run.runId ? { ...item, cancelling: true } : item)),
    );
    cancelRequested.current.add(run.runId);
    try {
      const state = await client.cancel(run.runId);
      if (state.status === "cancelled") finishRun(run.runId);
    } catch {
      // Polling continues; the user can cancel again.
      cancelRequested.current.delete(run.runId);
    } finally {
      if (alive.current)
        setRuns((previous) =>
          previous.map((item) =>
            item.runId === run.runId ? { ...item, cancelling: false } : item,
          ),
        );
    }
  }

  async function openVersion(version: number) {
    if (!client || noteId === null) return;
    setVersionError(false);
    if (version === current?.version) {
      versionRequest.current += 1;
      setViewing(null);
      return;
    }
    // Only the latest choice is shown; an earlier, slower response is dropped.
    const request = ++versionRequest.current;
    try {
      const value = await client.readEnhancedVersion(noteId, version);
      if (alive.current && request === versionRequest.current && noteIdRef.current === value.noteId)
        setViewing(value);
    } catch {
      if (alive.current && request === versionRequest.current) setVersionError(true);
    }
  }

  /** After a conflict: replace local text with the saved version, only once confirmed. */
  async function reloadLatest() {
    if (!client || noteId === null) return;
    try {
      const value = await client.readEnhanced(noteId);
      if (!alive.current || noteIdRef.current !== noteId) return;
      setLayer({ noteId, status: "ready", current: value.current, versions: value.versions });
      layerRef.current = {
        noteId,
        status: "ready",
        current: value.current,
        versions: value.versions,
      };
      resetLocal(value.current);
    } catch {
      if (alive.current) setSaveError("failed");
    }
  }

  const status: "unsaved" | "loading" | "failed" | "ready" =
    noteId === null
      ? "unsaved"
      : layer?.noteId !== noteId || layer.status === "loading"
        ? "loading"
        : layer.status;
  const versions = layer?.noteId === noteId ? layer.versions : [];
  return {
    status,
    current,
    versions,
    generating,
    recheckCleanup: () => {
      if (enabled && generating?.cleanupRetryAt === "paused") void pollOnce(generating);
    },
    /** The running generation's text so far. Pending: shown apart from saved text, never stored. */
    preview:
      generating && livePreview?.runId === generating.runId && !generating.cancelling
        ? livePreview.text
        : "",
    starting,
    generationError: generationError?.noteId === noteId ? generationError : null,
    // Text the editor rejects cannot reach history, so it is fixed before a new version.
    canGenerate: Boolean(client) && enabled && canStart && !starting && !generating && editorValid,
    /** The current version carries hand edits, saved or not yet saved. */
    edited: Boolean(current?.editedAt) || dirty,
    dirty,
    saving,
    saveError,
    editorValid,
    editor: {
      key: `${noteId}:${current?.version ?? 0}:${editorKey}`,
      content:
        local && current && local.noteId === current.noteId && local.version === current.version
          ? local.content
          : (current?.content ?? ""),
      disabled: !enabled || saveError === "missing",
    },
    viewing,
    versionError,
    history,
    regenerateOpen,
    setRegenerateOpen,
    generate,
    cancel,
    openVersion,
    showCurrent: () => {
      versionRequest.current += 1;
      setViewing(null);
      setVersionError(false);
    },
    retryLoad: () => {
      setLayer(null);
      setLoadAttempt((value) => value + 1);
    },
    retrySave: () => {
      setSaveError(null);
      void persist();
    },
    reloadLatest,
    flush: persist,
    edit: (content: NoteContent) => {
      if (!current) return;
      const next = { noteId: current.noteId, version: current.version, content };
      localRef.current = next;
      setLocal(next);
    },
    reportValidity: (valid: boolean) => {
      validRef.current = valid;
      setEditorValid(valid);
    },
    setHistory,
  };
}

export type EnhancedNote = ReturnType<typeof useEnhancedNote>;
