import { lazy, Suspense, useState } from "react";
import { InfoIcon } from "@phosphor-icons/react/dist/csr/Info";
import { Dialog } from "@base-ui/react/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { noteCreationIssue } from "../../shared/notes";
import type { ChatNoteDraft, ChatNoteDraftUpdate } from "../../shared/chat-drafts";
import { NoteContentView } from "./NoteContentView";
import { buildInternalNoteHref, formatNoteTimestamp } from "./note-metadata";
import { classifyFailure } from "./editor-state";

const Editor = lazy(() =>
  import("./BlockNoteEditor").then(({ BlockNoteEditor }) => ({ default: BlockNoteEditor })),
);
type EditableDraft = Extract<ChatNoteDraft, { status: "draft" }>;

export function ChatNoteDraftCard({
  draft,
  notes,
  disabled,
  onCommit,
  onOpen,
}: {
  draft: ChatNoteDraft;
  notes: readonly { id: string; title: string }[];
  disabled: boolean;
  onCommit: (update: ChatNoteDraftUpdate) => Promise<void>;
  onOpen?: (noteId: string) => void;
}) {
  // Keep the revision the editor opened on, even if polling brings a newer draft.
  const [editing, setEditing] = useState<EditableDraft | null>(null);
  const [valid, setValid] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const generation = draft.status === "draft" ? draft.generation : undefined;
  const locked = disabled || busy;
  const source =
    draft.status === "draft" && draft.sourceNoteId
      ? notes.find((note) => note.id === draft.sourceNoteId)
      : undefined;
  async function commit(value: EditableDraft, save: boolean, discard = false) {
    if (locked) return;
    setBusy(true);
    setError(null);
    try {
      const { title, content, revision } = value;
      await onCommit({ title, content, revision, save, ...(discard ? { discard: true } : {}) });
      setEditing(null);
    } catch (cause) {
      const kind = classifyFailure(cause);
      setError(
        kind === "creation-conflict" || kind === "conflict"
          ? "This draft changed elsewhere. Copy any edits before reopening the chat."
          : kind === "missing"
            ? "This draft is no longer available."
            : "Could not confirm the change. Please retry.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="chat-note-draft"
      aria-label={draft.status === "draft" ? "Note draft" : "Saved note"}
    >
      {draft.status === "draft" ? (
        <>
          <strong>{draft.title || "Untitled note"}</strong>
          <span className="text-xs text-muted-foreground">
            {generation ? "AI-generated draft" : "Note draft"}
            {source && (
              <>
                {" "}
                ·{" "}
                <a
                  href={buildInternalNoteHref(source.id)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-2 break-words"
                >
                  {source.title || "Untitled note"}
                </a>
              </>
            )}
            {generation && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="ml-1 align-middle"
                aria-label="Draft info"
                title="Draft info"
                aria-expanded={showInfo}
                onClick={() => setShowInfo((open) => !open)}
              >
                <InfoIcon aria-hidden="true" />
              </Button>
            )}
          </span>
          {generation && showInfo && (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {generation.runtimeModelId && (
                <>
                  <dt>Model</dt>
                  <dd className="break-all">{generation.runtimeModelId}</dd>
                </>
              )}
              <dt>Generated</dt>
              <dd>
                <time dateTime={generation.generatedAt}>
                  {formatNoteTimestamp(generation.generatedAt)}
                </time>
                {generation.durationMs !== undefined && (
                  <> in {(generation.durationMs / 1000).toFixed(2)} s</>
                )}
              </dd>
            </dl>
          )}
          <div className="chat-note-draft-preview" tabIndex={0}>
            <NoteContentView content={draft.content} />
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={locked}
              onClick={() => void commit(draft, false, true)}
            >
              Discard
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={locked}
              onClick={() => {
                setValid(true);
                setError(null);
                setEditing(draft);
              }}
            >
              Edit draft
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={locked || !!noteCreationIssue(draft)}
              onClick={() => void commit(draft, true)}
            >
              Save as new note
            </Button>
          </div>
        </>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span>Saved as a new note</span>
          {onOpen && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => onOpen(draft.noteId)}
            >
              Open note
            </Button>
          )}
        </div>
      )}
      {error && !editing && <p role="alert">{error}</p>}
      {editing && (
        <Dialog.Root
          open
          disablePointerDismissal
          onOpenChange={(open) => {
            if (!open && !busy) {
              setEditing(null);
              setError(null);
            }
          }}
        >
          <Dialog.Portal>
            <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/25" />
            <Dialog.Popup className="chat-dialog chat-draft-editor">
              <Dialog.Title className="text-sm font-medium">Edit draft</Dialog.Title>
              <Input
                aria-label="Draft title"
                value={editing.title}
                maxLength={256}
                disabled={locked}
                onChange={(e) => setEditing({ ...editing, title: e.target.value })}
              />
              <div className="min-h-0 overflow-auto">
                <Suspense fallback={<p>Opening editor...</p>}>
                  <Editor
                    initialContent={editing.content}
                    disabled={locked}
                    onChange={(content) =>
                      setEditing((current) => current && { ...current, content })
                    }
                    onValidityChange={setValid}
                  />
                </Suspense>
              </div>
              <div>
                {!valid && <p role="alert">Fix unsupported or oversized content before saving.</p>}
                {error && <p role="alert">{error}</p>}
                <div className="flex justify-end gap-2">
                  <Dialog.Close render={<Button type="button" variant="ghost" disabled={busy} />}>
                    Cancel
                  </Dialog.Close>
                  <Button
                    type="button"
                    disabled={locked || !valid}
                    onClick={() => void commit(editing, false)}
                  >
                    {busy ? "Saving..." : "Keep draft"}
                  </Button>
                </div>
              </div>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </section>
  );
}
