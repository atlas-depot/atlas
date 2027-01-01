import { Dialog } from "@base-ui/react/dialog";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { HistoryLayer, HistorySnapshot, HistoryVersion } from "../../shared/history";
import { NoteContentView } from "./NoteContentView";
import { NotesRequestError, type NoteSnapshot, type NotesStore } from "./notes-store";
import type { EnhancedNote } from "./use-enhanced-note";

const labels = { initial: "Original", edit: "Edited", ai: "AI edit", restore: "Restored" };
const timestamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
  hourCycle: "h23",
});

export function VersionHistory({
  store,
  note,
  layer,
  enhanced,
  blocked,
  onRestore,
  onClose,
}: {
  store: NotesStore;
  note: NoteSnapshot;
  layer: HistoryLayer;
  enhanced: EnhancedNote;
  blocked: boolean;
  onRestore: (snapshot: NoteSnapshot) => void;
  onClose: () => void;
}) {
  const noteId = note.note.id;
  const [versions, setVersions] = useState<HistoryVersion[]>([]);
  const [selected, setSelected] = useState<string>();
  const [preview, setPreview] = useState<HistorySnapshot>();
  const [loadError, setLoadError] = useState("");
  const [restoreError, setRestoreError] = useState("");
  const error = restoreError || loadError;
  const mounted = useRef(false);
  const [restoring, setRestoring] = useState(false);
  const etag = layer === "plain" ? note.etag : enhanced.current?.etag;
  const [base] = useState(etag);
  const changed = etag !== base;
  const current = versions[0]?.id === selected;
  const unsafe =
    blocked ||
    enhanced.dirty ||
    enhanced.saving ||
    enhanced.starting ||
    !!enhanced.generating ||
    !!enhanced.saveError;

  useEffect(() => {
    mounted.current = true;
    let active = true;
    store.history(noteId, layer).then(
      (rows) => {
        if (!active) return;
        setVersions(rows);
        if (rows.length) setSelected(rows[0]?.id);
        else setLoadError("No saved versions yet.");
      },
      () => {
        if (active) setLoadError("Could not load version history. Reopen to try again.");
      },
    );
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [store, noteId, layer]);

  useEffect(() => {
    if (!selected) return;
    let active = true;
    store.readHistory(noteId, layer, selected).then(
      (value) => {
        if (active) setPreview(value);
      },
      () => {
        if (active) setLoadError("This version is unavailable. Reopen history to refresh.");
      },
    );
    return () => {
      active = false;
    };
  }, [store, noteId, layer, selected]);

  async function restore() {
    if (
      !base ||
      !preview ||
      preview.id !== selected ||
      current ||
      changed ||
      unsafe ||
      restoring ||
      error
    )
      return;
    setRestoring(true);
    try {
      const result = await store.restoreHistory(noteId, layer, preview.id, base);
      if (!mounted.current) return;
      if ("note" in result) onRestore(result);
      else enhanced.applyRestored(result);
      onClose();
    } catch (cause) {
      setRestoring(false);
      setRestoreError(
        cause instanceof NotesRequestError && cause.status === 412
          ? "This note changed elsewhere. Reload before restoring."
          : "Could not confirm the restore. Reload to check the latest version.",
      );
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !restoring) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 flex h-[min(85dvh,42rem)] w-[min(94vw,56rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-border bg-background text-sm text-foreground shadow-lg">
          <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
            <Dialog.Title className="font-semibold">Version history</Dialog.Title>
            <Dialog.Close
              disabled={restoring}
              aria-label="Close history"
              render={<Button size="icon" variant="ghost" />}
            >
              <XIcon aria-hidden="true" />
            </Dialog.Close>
          </header>
          <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
            <nav
              aria-label="Saved versions"
              className="flex max-h-[24dvh] shrink-0 flex-col gap-1 overflow-y-auto border-b border-border p-2 sm:max-h-none sm:w-56 sm:border-r sm:border-b-0"
            >
              {versions.map((version, index) => (
                <Button
                  key={version.id}
                  variant="ghost"
                  disabled={restoring}
                  aria-pressed={selected === version.id}
                  className="h-auto justify-between gap-1 px-3 py-2 text-left whitespace-normal aria-pressed:border-border aria-pressed:bg-muted sm:flex-col sm:items-start"
                  onClick={() => {
                    if (version.id === selected) return;
                    setPreview(undefined);
                    setLoadError("");
                    setSelected(version.id);
                  }}
                >
                  <time dateTime={version.createdAt} className="tabular-nums">
                    {timestamp.format(new Date(version.createdAt))}
                  </time>
                  <span className="text-xs font-normal">
                    {index === 0 ? "Current" : labels[version.kind]}
                  </span>
                </Button>
              ))}
            </nav>
            <section
              aria-label="Version preview"
              className="min-h-0 min-w-0 flex-1 overflow-auto p-5 wrap-anywhere sm:p-8"
            >
              {preview ? (
                <>
                  <h3 className="mb-4 text-xl font-semibold">{preview.title || "Untitled note"}</h3>
                  <NoteContentView key={preview.id} content={preview.content} />
                </>
              ) : (
                !error && <p role="status">Loading version...</p>
              )}
            </section>
          </div>
          <footer className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
            {error || changed ? (
              <p role="alert">{error || "Note changed. Reopen history to refresh."}</p>
            ) : (
              <Dialog.Description>{layer === "plain" ? "My notes" : "Enhanced"}</Dialog.Description>
            )}
            <Button
              onClick={() => void restore()}
              disabled={!preview || current || changed || unsafe || restoring || !!error}
            >
              {restoring ? "Restoring..." : "Restore version"}
            </Button>
          </footer>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
