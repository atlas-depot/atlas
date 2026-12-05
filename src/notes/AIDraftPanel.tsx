import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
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
import type { NoteDraft } from "../../shared/drafts";
import { noteContentSchema, type UpdateNote } from "../../shared/notes";
import { classifyFailure, sameContent } from "./editor-state";
import { NotesRequestError, type NoteSnapshot } from "./notes-store";
import type { OrganizeClient } from "./organize-store";
import { formatNoteTimestamp } from "./note-metadata";
import { MarkdownPreview } from "./MarkdownPreview";
import { NoteContentView } from "./NoteContentView";

const Editor = lazy(() =>
  import("./BlockNoteEditor").then((module) => ({ default: module.BlockNoteEditor })),
);

/** Rich editors keep invalid visible input unpublished, so both checks are needed. */
function submittable(editorValid: boolean, value: UpdateNote) {
  return editorValid && noteContentSchema.safeParse(value).success;
}

/** Drafts have one conflict state: a 409 replay and a 412 stale revision both changed elsewhere. */
function draftFailure(cause: unknown): "conflict" | "missing" | "failed" {
  const kind = classifyFailure(cause);
  if (kind === "creation-conflict" || kind === "conflict") return "conflict";
  return kind === "missing" ? "missing" : "failed";
}

export function AIDraftPanel({
  initial,
  hidden,
  client,
  enabled,
  onSaved,
  onDiscarded,
  onClosed,
  onCheckNotes,
}: {
  initial: NoteDraft;
  hidden?: boolean;
  client: OrganizeClient;
  enabled: boolean;
  onSaved: (note: NoteSnapshot) => void;
  onDiscarded: () => void;
  onClosed: () => void;
  onCheckNotes: () => Promise<void>;
}) {
  const [remote, setRemote] = useState(initial);
  const [metadataState, setMetadataState] = useState<"loading" | "ready" | "error">(
    initial.original !== undefined && initial.generation !== undefined ? "ready" : "loading",
  );
  const [metadataAttempt, setMetadataAttempt] = useState(0);
  const [reviewView, setReviewView] = useState<"draft" | "original">("draft");
  const [content, setContent] = useState<UpdateNote>({
    title: initial.title,
    content: initial.content,
  });
  const [valid, setValid] = useState(true);
  const [mode, setMode] = useState<"loading" | "source" | "rich">("loading");
  const [saving, setSaving] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [action, setAction] = useState<"save" | "discard" | null>(null);
  const [error, setError] = useState<"conflict" | "missing" | "failed" | "save-conflict" | null>(
    null,
  );
  const [confirm, setConfirm] = useState<"discard" | "reload" | "close" | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const current = useRef(content);
  const latest = useRef(remote);
  const enabledRef = useRef(enabled);
  const editorValidity = useRef(true);
  const alive = useRef(true);
  const metadataFetched = useRef(
    initial.original !== undefined && initial.generation !== undefined,
  );
  const reviewRef = useRef<HTMLElement>(null);
  const reviewScroll = useRef<{ draft: number | null; original: number | null }>({
    draft: null,
    original: null,
  });
  const flight = useRef<Promise<NoteDraft | undefined> | null>(null);
  const actionLock = useRef(false);
  const pendingSave = useRef<{ id: string; input: UpdateNote; etag: string } | null>(null);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);
  const reportEditorValidity = useCallback((editorValid: boolean) => {
    // Rich editors retain invalid visible input without publishing onChange.
    // Update this guard before React renders or any pending refresh resolves.
    editorValidity.current = editorValid;
    setValid(submittable(editorValid, current.current));
  }, []);
  function edit(value: UpdateNote) {
    current.current = value;
    setValid(submittable(editorValidity.current, value));
    setContent(value);
  }
  const dirty = !valid || !sameContent(content, remote);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const accept = useCallback((value: NoteDraft) => {
    // PUT and default GET responses omit original/generation; retain already-loaded provenance.
    const merged: NoteDraft = {
      ...value,
      original: value.original ?? latest.current.original,
      generation: value.generation ?? latest.current.generation,
    };
    latest.current = merged;
    if (alive.current) setRemote(merged);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (
      metadataFetched.current ||
      (latest.current.original !== undefined && latest.current.generation !== undefined)
    ) {
      metadataFetched.current = true;
      setMetadataState("ready");
      return;
    }
    let cancelled = false;
    void client
      .readDraft(initial.id, { includeOriginal: true })
      .then((value) => {
        if (cancelled || !alive.current) return;
        const merged: NoteDraft = {
          ...latest.current,
          original: value.original ?? latest.current.original,
          generation: value.generation ?? latest.current.generation,
        };
        latest.current = merged;
        metadataFetched.current = true;
        setRemote(merged);
        setMetadataState("ready");
      })
      .catch(() => {
        // Keep transient provenance retrieval failures distinct from confirmed legacy drafts.
        if (!cancelled && alive.current) setMetadataState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [client, enabled, initial.id, metadataAttempt]);

  const persist = useCallback((): Promise<NoteDraft | undefined> => {
    if (flight.current) return flight.current;
    if (!enabledRef.current || !submittable(editorValidity.current, current.current))
      return Promise.resolve(undefined);
    if (sameContent(current.current, latest.current)) return Promise.resolve(latest.current);
    setSaving(true);
    const run = async () => {
      try {
        while (
          enabledRef.current &&
          submittable(editorValidity.current, current.current) &&
          !sameContent(current.current, latest.current)
        ) {
          const submitted = current.current;
          const before = latest.current;
          let updated: NoteDraft;
          try {
            updated = await client.updateDraft(before.id, submitted, before.etag);
          } catch (cause) {
            // A lost PUT response may already have committed. Read before retrying
            // with an old ETag; never overwrite another tab's different contents.
            if (!(cause instanceof NotesRequestError) || cause.status === 412) {
              const recovered = await client.readDraft(before.id);
              if (!sameContent(submitted, recovered)) throw cause;
              updated = recovered;
            } else throw cause;
          }
          accept(updated);
        }
        if (alive.current) setError(null);
        return latest.current;
      } catch (cause) {
        if (alive.current) setError(draftFailure(cause));
        return undefined;
      } finally {
        flight.current = null;
        if (alive.current) setSaving(false);
      }
    };
    const promise = run();
    flight.current = promise;
    return promise;
  }, [accept, client]);

  useEffect(() => {
    if (!dirty || !enabled || !valid || error || action !== null) return;
    const timer = setTimeout(() => void persist(), 600);
    return () => clearTimeout(timer);
  }, [content, dirty, enabled, valid, error, action, persist]);

  useEffect(() => {
    if (!dirty && action === null && !savePending) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, action, savePending]);

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      if (!alive.current || flight.current || actionLock.current || pendingSave.current) return;
      const requestedETag = latest.current.etag;
      void client
        .readDraft(latest.current.id)
        .then((value) => {
          if (
            !alive.current ||
            flight.current ||
            actionLock.current ||
            pendingSave.current ||
            requestedETag !== latest.current.etag
          )
            return;
          // Refresh source deletion/staleness without silently replacing local edits.
          if (value.etag === latest.current.etag) accept(value);
          else if (
            submittable(editorValidity.current, current.current) &&
            sameContent(current.current, latest.current)
          ) {
            current.current = { title: value.title, content: value.content };
            setContent(current.current);
            accept(value);
            setEditorKey((key) => key + 1);
          } else setError("conflict");
        })
        .catch((cause) => {
          if (
            alive.current &&
            !pendingSave.current &&
            cause instanceof NotesRequestError &&
            cause.status === 404
          )
            setError("missing");
        });
    };
    const timer = setInterval(refresh, 10_000);
    const onFocus = () => {
      void Promise.resolve().then(refresh);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [accept, client, enabled]);

  async function finish(kind: "save" | "discard") {
    if (actionLock.current || !enabled) return;
    actionLock.current = true;
    setAction(kind);
    setConfirm(null);
    try {
      if (kind === "save") {
        if (!pendingSave.current) {
          const value = await persist();
          if (
            !value ||
            !submittable(editorValidity.current, current.current) ||
            !alive.current ||
            !enabledRef.current
          )
            return;
          pendingSave.current = { id: value.id, input: current.current, etag: value.etag };
          setSavePending(true);
        }
        const submitted = pendingSave.current;
        const result = await client.save(submitted.id, submitted.input, submitted.etag);
        pendingSave.current = null;
        setSavePending(false);
        if (alive.current) onSaved(result);
      } else {
        if (flight.current) await flight.current;
        try {
          await client.discard(latest.current.id, latest.current.etag);
        } catch (cause) {
          if (!(cause instanceof NotesRequestError && cause.status === 404)) {
            // A successful DELETE can lose its response. Confirm absence before
            // asking the user to repeat an already completed discard.
            try {
              await client.readDraft(latest.current.id);
            } catch (readError) {
              if (readError instanceof NotesRequestError && readError.status === 404) {
                if (alive.current) onDiscarded();
                return;
              }
            }
            throw cause;
          }
        }
        if (alive.current) onDiscarded();
      }
    } catch (cause) {
      if (kind === "save" && cause instanceof NotesRequestError && cause.status === 409) {
        // The receipt may already refer to a created note that changed or was
        // deleted. Keep the exact attempt, never fall back to draft autosave.
        if (alive.current) setError("save-conflict");
        return;
      }
      if (
        kind === "save" &&
        cause instanceof NotesRequestError &&
        [400, 404, 412, 422, 428].includes(cause.status)
      ) {
        pendingSave.current = null;
        if (alive.current) setSavePending(false);
      }
      if (alive.current) setError(draftFailure(cause));
    } finally {
      actionLock.current = false;
      if (alive.current) setAction(null);
    }
  }

  async function reload() {
    if (actionLock.current || !enabled) return;
    setConfirm(null);
    actionLock.current = true;
    try {
      let value: NoteDraft;
      try {
        value = await client.readDraft(remote.id, { includeOriginal: true });
      } catch {
        value = await client.readDraft(remote.id);
      }
      if (!alive.current) return;
      current.current = { title: value.title, content: value.content };
      setContent(current.current);
      accept(value);
      reportEditorValidity(true);
      pendingSave.current = null;
      setSavePending(false);
      setError(null);
      setEditorKey((key) => key + 1);
    } catch {
      if (alive.current) setError("failed");
    } finally {
      actionLock.current = false;
    }
  }

  function switchReviewView(next: "draft" | "original") {
    if (next === reviewView) return;
    const scrollArea =
      reviewRef.current?.closest(".workspace-content") ?? document.scrollingElement;
    if (scrollArea) reviewScroll.current[reviewView] = scrollArea.scrollTop;
    setReviewView(next);
    const savedScroll = reviewScroll.current[next];
    if (savedScroll !== null) {
      requestAnimationFrame(() => {
        scrollArea?.scrollTo({ top: savedScroll, behavior: "instant" });
      });
    }
  }

  const disabled = !enabled || action !== null;
  const editingDisabled = disabled || savePending;
  const sourceSummary =
    remote.original?.kind === "note"
      ? `${remote.original.title.trim() || "Untitled note"} (Revision ${remote.original.revision})`
      : remote.source
        ? `Saved note (Revision ${remote.source.revision})`
        : "Request";
  const modelLabel = remote.generation?.runtimeModelId
    ? remote.generation.runtimeModelId
    : metadataState === "loading"
      ? "Loading..."
      : metadataState === "error"
        ? "Could not load"
        : "Model unavailable";

  return (
    <section
      ref={reviewRef}
      className="ai-draft-panel space-y-4"
      aria-label="AI draft"
      hidden={hidden}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          event.stopPropagation();
          if (!error && !actionLock.current) void persist();
        }
      }}
    >
      <header className="ai-draft-heading">
        <div>
          <h2 className="ai-draft-title">AI draft</h2>
          <p className="ai-draft-source">{sourceSummary}</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <Button
            size="sm"
            disabled={disabled || !valid || error !== null}
            onClick={() => void finish("save")}
          >
            Save as new note
          </Button>
          {error === "save-conflict" ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => setConfirm("close")}
            >
              Close panel
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || savePending}
              onClick={() => setConfirm("discard")}
            >
              Discard draft
            </Button>
          )}
        </div>
      </header>

      <div className="ai-draft-meta">
        <details>
          <summary>Details</summary>
          <dl aria-label="Draft provenance" className="ai-draft-provenance">
            <div className="ai-draft-provenance-item">
              <dt>Model</dt>
              <dd>{modelLabel}</dd>
            </div>
            <div className="ai-draft-provenance-item">
              <dt>Generated</dt>
              <dd>
                {remote.generation?.generatedAt ? (
                  <time dateTime={remote.generation.generatedAt}>
                    {formatNoteTimestamp(remote.generation.generatedAt)}
                  </time>
                ) : metadataState === "loading" ? (
                  "Loading..."
                ) : metadataState === "error" ? (
                  "Could not load"
                ) : (
                  "Generation time unavailable"
                )}
              </dd>
            </div>
            <div className="ai-draft-provenance-item">
              <dt>Expires</dt>
              <dd>
                <time dateTime={remote.expiresAt}>{formatNoteTimestamp(remote.expiresAt)}</time>
              </dd>
            </div>
          </dl>
        </details>
        <span
          role="status"
          className={
            action === "save" || savePending || saving || dirty ? "ai-draft-save-status" : "sr-only"
          }
        >
          {action === "save"
            ? "Saving as a new note..."
            : savePending
              ? "Save not confirmed"
              : saving
                ? "Saving draft..."
                : dirty
                  ? "Draft changes not saved"
                  : "Draft saved"}
        </span>
      </div>

      {remote.source?.deleted ? (
        <p role="note">
          The source note was deleted. You can still save this draft as a separate note.
        </p>
      ) : remote.source?.stale ? (
        <p role="note">The source note has changed. This draft belongs to an older version.</p>
      ) : null}
      {error && (
        <div className="space-y-2">
          <p role="alert">
            {error === "save-conflict"
              ? "This draft may already have been saved. The saved note may have changed or been deleted. Check your notes before closing this panel. Your text is still here."
              : error === "conflict"
                ? "This draft changed elsewhere. Your edits are preserved."
                : error === "missing"
                  ? "This draft expired or was removed. Your text is still here; copy it before leaving."
                  : savePending
                    ? "Could not confirm the new note was saved. Retry to recover the same note."
                    : "Could not save the draft. Your edits are preserved."}
          </p>
          {error === "save-conflict" ? (
            <Button variant="outline" disabled={disabled} onClick={() => void onCheckNotes()}>
              Check saved notes
            </Button>
          ) : error === "conflict" ? (
            <Button variant="outline" disabled={disabled} onClick={() => setConfirm("reload")}>
              Reload saved draft
            </Button>
          ) : error === "failed" ? (
            <Button
              variant="outline"
              disabled={disabled}
              onClick={() => void (pendingSave.current ? finish("save") : persist())}
            >
              {savePending ? "Retry saving note" : "Retry draft save"}
            </Button>
          ) : null}
        </div>
      )}

      <div className="ai-draft-view-switcher" role="group" aria-label="Draft comparison view">
        <Button
          type="button"
          variant={reviewView === "draft" ? "secondary" : "outline"}
          aria-pressed={reviewView === "draft"}
          onClick={() => switchReviewView("draft")}
        >
          Editable draft
        </Button>
        <Button
          type="button"
          variant={reviewView === "original" ? "secondary" : "outline"}
          aria-pressed={reviewView === "original"}
          onClick={() => switchReviewView("original")}
        >
          Original
        </Button>
      </div>

      {/* Keep both panes mounted so switching views in a narrow pane preserves edits and scroll position. */}
      <div className="ai-draft-comparison" data-review-view={reviewView}>
        <section aria-label="Submitted original" className="ai-draft-original-pane space-y-3">
          <h3 className="ai-draft-pane-heading">Submitted original</h3>
          {remote.original?.kind === "request" ? (
            <pre className="ai-draft-original-text">{remote.original.text}</pre>
          ) : remote.original?.kind === "note" ? (
            <div className="space-y-3">
              <p className="ai-draft-original-title">
                <span>{remote.original.title.trim() || "Untitled note"}</span>{" "}
                <span className="text-muted-foreground">(Revision {remote.original.revision})</span>
              </p>
              {remote.original.instruction && (
                <div className="ai-draft-original-instruction space-y-1">
                  <span className="ai-draft-meta-label">Instruction</span>
                  <pre className="ai-draft-original-text">{remote.original.instruction}</pre>
                </div>
              )}
              {typeof remote.original.content === "string" ? (
                <pre className="ai-draft-original-text">{remote.original.content}</pre>
              ) : (
                <NoteContentView content={remote.original.content} />
              )}
            </div>
          ) : metadataState === "loading" ? (
            <p className="text-sm text-muted-foreground">Loading original input...</p>
          ) : metadataState === "error" ? (
            <div className="space-y-2">
              <p role="note" className="text-sm text-muted-foreground">
                Could not load the original input.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!enabled}
                onClick={() => {
                  setMetadataState("loading");
                  setMetadataAttempt((value) => value + 1);
                }}
              >
                Retry loading original
              </Button>
            </div>
          ) : (
            <p role="note" className="text-sm text-muted-foreground">
              Original input is unavailable for this legacy draft.
            </p>
          )}
        </section>

        <div className="ai-draft-editor-pane space-y-3">
          <h3 className="ai-draft-pane-heading">Editable draft</h3>
          <div className="space-y-1.5">
            <Label htmlFor={`draft-title-${initial.id}`} className="sr-only">
              Draft title
            </Label>
            <Input
              id={`draft-title-${initial.id}`}
              value={content.title}
              maxLength={256}
              disabled={editingDisabled}
              onChange={(event) => edit({ ...current.current, title: event.target.value })}
            />
          </div>
          <Suspense fallback={<p>Opening draft editor...</p>}>
            <Editor
              importGeneratedMarkdown
              key={editorKey}
              initialContent={content.content}
              disabled={editingDisabled}
              onChange={(value) => edit({ ...current.current, content: value })}
              onModeChange={setMode}
              onValidityChange={reportEditorValidity}
            />
          </Suspense>
          {mode === "source" && typeof content.content === "string" && (
            <MarkdownPreview content={content.content} />
          )}
          {!valid && <p role="alert">This content cannot be saved yet. Your text is preserved.</p>}
        </div>
      </div>

      {remote.sources.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-medium">Sources</h3>
          <ul className="space-y-2">
            {remote.sources.map((source) => (
              <li key={source.id}>
                <a
                  className="break-all underline underline-offset-4"
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {source.title || source.url}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <AlertDialogContent className="notes-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm === "close"
                ? "Close this draft panel?"
                : confirm === "reload"
                  ? "Replace local draft edits?"
                  : "Discard AI draft?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "close"
                ? "This closes your local copy and ends save recovery. Copy any text you need first. Saved notes will not be changed."
                : confirm === "reload"
                  ? "Reloading replaces your local edits with the saved draft."
                  : remote.source
                    ? "This removes the generated draft and your edits. Your original note stays unchanged."
                    : "This removes the generated draft and your edits. Saved notes stay unchanged."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {confirm === "close" ? "Keep panel open" : "Keep editing"}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (confirm === "close") onClosed();
                else void (confirm === "reload" ? reload() : finish("discard"));
              }}
            >
              {confirm === "close"
                ? "Close panel"
                : confirm === "reload"
                  ? "Reload draft"
                  : "Discard permanently"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
