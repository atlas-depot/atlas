import { lazy, Suspense, useEffect, useRef, useState } from "react";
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
import { MAX_INSTRUCTION_LENGTH, type EnhancedNote } from "./use-enhanced-note";

const Editor = lazy(() =>
  import("./BlockNoteEditor").then((module) => ({ default: module.BlockNoteEditor })),
);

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
  startRequest,
  sourceDirty,
  sourceSaving,
  returnFocus,
}: {
  model: EnhancedNote;
  hidden: boolean;
  /**
   * Counts presses of the Enhanced tab. A press starts a generation when the note has no
   * Enhanced text, or when My notes changed since the text was generated.
   */
  startRequest: number;
  /** My notes holds changes that are not saved yet. */
  sourceDirty: boolean;
  /** A save of My notes is in flight. */
  sourceSaving: boolean;
  /** Where focus goes after the regenerate dialog closes. */
  returnFocus: React.RefObject<HTMLElement | null>;
}) {
  const [instruction, setInstruction] = useState("");
  const [confirmReload, setConfirmReload] = useState(false);
  const instructionRef = useRef<HTMLInputElement>(null);
  // The stale line's button opens the dialog in place; the menu's item is gone once it closes.
  const openerRef = useRef<HTMLElement | null>(null);
  const { current, generating } = model;
  const tooLong = instruction.length > MAX_INSTRUCTION_LENGTH;
  const regenerate = () => {
    if (tooLong) return;
    // The typed instruction is kept until the run has started.
    void model.generate(instruction).then((started) => {
      if (started) setInstruction("");
    });
  };
  const status = progress(model);
  // Choosing Enhanced is the request to write it, once: a later press writes again only when
  // My notes changed since. The press waits here for the layer to load and for a save of
  // My notes to settle, and is dropped once the view is left.
  const handledRequest = useRef(startRequest);
  const sectionRef = useRef<HTMLElement>(null);
  // A failed run is idle. Only a new press can retry it; rerenders consume no requests.
  const idle = !generating && !model.starting;
  const empty = !current && idle;
  // Hand edits to Enhanced are the user's text: those wait for the Regenerate button.
  const replaceable = current !== null && idle && !model.edited && !model.saveError;
  const outdated = replaceable && (sourceDirty || current.stale);
  useEffect(() => {
    if (handledRequest.current === startRequest) return;
    // A press made while a draft review covers this view asks for nothing here.
    const shown = sectionRef.current?.checkVisibility() ?? false;
    if (hidden || !shown || model.status === "failed" || !(empty || replaceable)) {
      handledRequest.current = startRequest;
      return;
    }
    if (model.status === "loading") return;
    // A save of My notes in flight decides whether this version is out of date.
    if (replaceable && !sourceDirty && (sourceSaving || !model.stalenessKnown)) return;
    if (!empty && !outdated) {
      handledRequest.current = startRequest;
      return;
    }
    if (!model.canGenerate) return;
    handledRequest.current = startRequest;
    void model.generate();
  }, [empty, hidden, model, outdated, replaceable, sourceDirty, sourceSaving, startRequest]);

  let body: React.ReactNode = null;
  if (model.preview) {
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
      <p className="enhanced-note-quiet">
        Nothing here yet. Select Enhanced again and Atlas writes a fuller version from your notes.
        Your notes stay as you wrote them.
      </p>
    );
  }

  return (
    <section
      ref={sectionRef}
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
      {model.saveError && (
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
      {!generating && current?.stale && !model.saveError && (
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
        <div className="enhanced-note-body">{body}</div>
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
                  ? "You edited this version. Atlas writes a new version from your notes; your edits stay in Version history."
                  : "Atlas writes a new version from your notes. This version stays in Version history."}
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
