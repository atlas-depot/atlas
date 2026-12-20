import { lazy, Suspense, useRef, useState } from "react";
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
import { MarkdownPreview } from "./MarkdownPreview";
import { formatNoteTimestamp } from "./note-metadata";
import { MAX_INSTRUCTION_LENGTH, type EnhancedNote } from "./use-enhanced-note";

const Editor = lazy(() =>
  import("./BlockNoteEditor").then((module) => ({ default: module.BlockNoteEditor })),
);

const ignore = () => {};

function progress(model: EnhancedNote) {
  const run = model.generating;
  if (!run) return model.starting ? "Enhancing your notes..." : "";
  if (run.cleanupRetryAt === "paused") return "Cleanup is still pending.";
  if (run.cleanupRetryAt !== undefined) return "Finishing...";
  const phase =
    run.phase === "researching"
      ? "Researching sources..."
      : run.phase === "publishing"
        ? "Finishing..."
        : "Enhancing your notes...";
  return run.stalled ? `${phase} No recent progress.` : phase;
}

/**
 * The Enhanced view of the open note: the AI layer, generated from "My notes" on request,
 * kept with the note and edited in the same editor. It never writes the note itself.
 */
export function EnhancedNoteView({
  model,
  hidden,
  returnFocus,
}: {
  model: EnhancedNote;
  hidden: boolean;
  /** Where focus goes after the regenerate dialog closes. */
  returnFocus: React.RefObject<HTMLElement | null>;
}) {
  const [instruction, setInstruction] = useState("");
  const [confirmReload, setConfirmReload] = useState(false);
  const instructionRef = useRef<HTMLInputElement>(null);
  // The stale line's button opens the dialog in place; the menu's item is gone once it closes.
  const openerRef = useRef<HTMLElement | null>(null);
  const { current, viewing, generating } = model;
  const tooLong = instruction.length > MAX_INSTRUCTION_LENGTH;
  const regenerate = () => {
    if (tooLong) return;
    // The typed instruction is kept until the run has started.
    void model.generate(instruction).then((started) => {
      if (started) setInstruction("");
    });
  };
  const status = progress(model);

  let body: React.ReactNode = null;
  if (viewing) {
    body = (
      <Editor
        key={`version:${viewing.noteId}:${viewing.version}`}
        initialContent={viewing.content}
        disabled
        onChange={ignore}
        onValidityChange={ignore}
      />
    );
  } else if (model.preview) {
    // Pending text: read only, set apart from saved text, replaced by the published version.
    body = (
      <section className="enhanced-note-preview" aria-label="Enhanced notes being written">
        <MarkdownPreview content={model.preview} landmark={false} />
      </section>
    );
  } else if (current) {
    body = (
      <>
        <Editor
          key={model.editor.key}
          initialContent={model.editor.content}
          disabled={model.editor.disabled || generating !== null}
          onChange={model.edit}
          onValidityChange={model.reportValidity}
          onHistoryChange={model.setHistory}
        />
        {!model.editorValid && (
          <p role="alert">This text cannot be saved yet. Your text is still here.</p>
        )}
      </>
    );
  } else if (model.status === "loading") {
    body = <p className="enhanced-note-quiet">Opening Enhanced notes...</p>;
  } else if (model.status === "failed") {
    body = (
      <div className="enhanced-note-line">
        <p role="alert">Could not open Enhanced notes.</p>
        <Button variant="outline" size="sm" onClick={model.retryLoad}>
          Retry
        </Button>
      </div>
    );
  } else if (!generating && !model.starting && !model.generationError) {
    body = (
      <div className="enhanced-note-empty">
        <p className="enhanced-note-quiet">
          Atlas writes a fuller version from your notes. Your notes stay as you wrote them.
        </p>
        <Button disabled={!model.canGenerate} onClick={() => void model.generate()}>
          Enhance notes
        </Button>
      </div>
    );
  }

  return (
    <section
      className="enhanced-note"
      aria-label="Enhanced notes"
      aria-busy={
        (generating !== null && generating.cleanupRetryAt !== "paused") ||
        model.starting ||
        undefined
      }
      hidden={hidden}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          // The workspace shortcut saves "My notes"; here it saves this layer instead.
          event.preventDefault();
          if (!model.saveError) void model.flush();
        }
      }}
    >
      {/* Both live regions stay mounted so progress and failures are announced. */}
      <div className="enhanced-note-line" data-empty={!status || undefined}>
        <p role="status" className={status ? undefined : "sr-only"}>
          {status || (model.saving ? "Saving Enhanced notes..." : "")}
        </p>
        {generating?.cleanupRetryAt === "paused" && (
          <Button variant="outline" size="sm" onClick={model.recheckCleanup}>
            Check again
          </Button>
        )}
        {generating && (
          <Button
            variant="ghost"
            size="sm"
            disabled={generating.cancelling}
            onClick={() => void model.cancel()}
          >
            {generating.cancelling ? "Cancelling..." : "Cancel"}
          </Button>
        )}
      </div>
      {model.generationError && !generating && (
        <div className="enhanced-note-line">
          <p role="alert">{model.generationError.message}</p>
          <Button
            variant="outline"
            size="sm"
            disabled={!model.canGenerate}
            onClick={() => void model.generate(model.generationError?.instruction)}
          >
            Try again
          </Button>
        </div>
      )}
      {model.versionError && <p role="alert">Could not open that version. Try again.</p>}
      {viewing && (
        <div className="enhanced-note-line">
          <p className="enhanced-note-quiet">
            {`Version ${viewing.version} · `}
            <time dateTime={viewing.createdAt}>{formatNoteTimestamp(viewing.createdAt)}</time>
            {" · Read only"}
          </p>
          <Button variant="outline" size="sm" onClick={model.showCurrent}>
            Back to current
          </Button>
        </div>
      )}
      {!viewing && model.saveError && (
        <div className="enhanced-note-line">
          <p role="alert">
            {model.saveError === "conflict"
              ? "Enhanced notes changed in another tab. Your text here is not saved yet."
              : model.saveError === "missing"
                ? "These Enhanced notes no longer exist. Your text is still here; copy it before leaving."
                : "Could not save your changes to Enhanced notes. They are still here."}
          </p>
          {model.saveError === "conflict" ? (
            <Button variant="outline" size="sm" onClick={() => setConfirmReload(true)}>
              Load latest
            </Button>
          ) : model.saveError === "failed" ? (
            <Button variant="outline" size="sm" onClick={model.retrySave}>
              Retry
            </Button>
          ) : null}
        </div>
      )}
      {!viewing && !generating && current?.stale && !model.saveError && (
        <div className="enhanced-note-line">
          <p className="enhanced-note-quiet">Your notes changed since this was generated.</p>
          <Button
            variant="ghost"
            size="sm"
            disabled={!model.canGenerate}
            onClick={(event) => {
              openerRef.current = event.currentTarget;
              model.setRegenerateOpen(true);
            }}
          >
            Regenerate
          </Button>
        </div>
      )}
      <Suspense fallback={<p className="enhanced-note-quiet">Opening Enhanced notes...</p>}>
        <div className="enhanced-note-body" data-read-only={viewing ? "" : undefined}>
          {body}
        </div>
      </Suspense>

      <AlertDialog
        open={model.regenerateOpen && !hidden}
        onOpenChange={(open) => {
          if (!open) model.setRegenerateOpen(false);
        }}
      >
        <AlertDialogContent
          className="notes-dialog enhanced-regenerate-dialog"
          initialFocus={instructionRef}
          finalFocus={() => {
            const opener = openerRef.current;
            openerRef.current = null;
            return opener?.isConnected ? opener : (returnFocus.current ?? true);
          }}
        >
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              regenerate();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Regenerate Enhanced notes?</AlertDialogTitle>
              <AlertDialogDescription>
                {model.edited
                  ? "You edited this version. Atlas writes a new version from your notes; your edited version stays in Previous versions."
                  : "Atlas writes a new version from your notes. This version stays in Previous versions."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="enhanced-instruction">
              <Label htmlFor="enhanced-instruction">Instruction (optional)</Label>
              <Input
                ref={instructionRef}
                id="enhanced-instruction"
                value={instruction}
                placeholder="e.g., Focus on decisions and open questions"
                onChange={(event) => setInstruction(event.target.value)}
              />
              {tooLong && <p role="alert">Use 100,000 characters or fewer for the instruction.</p>}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel type="button">Cancel</AlertDialogCancel>
              <Button type="submit" disabled={tooLong || !model.canGenerate}>
                Regenerate
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={confirmReload && !hidden} onOpenChange={setConfirmReload}>
        <AlertDialogContent className="notes-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Load the latest Enhanced notes?</AlertDialogTitle>
            <AlertDialogDescription>
              This replaces the text in this tab with the saved version. Copy anything you want to
              keep first.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep my text</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmReload(false);
                void model.reloadLatest();
              }}
            >
              Load latest
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
