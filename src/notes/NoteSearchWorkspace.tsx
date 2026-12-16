import { useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import type { NoteSummary } from "../../shared/notes";
import { classifyFailure } from "./editor-state";
import { NotesRequestError } from "./notes-store";
import type { NoteSearchClient } from "./note-search-store";
import {
  buildInternalNoteHref,
  formatNoteAuthorship,
  formatNoteTimestamp,
  getNoteAuthorship,
  resolveOriginSource,
} from "./note-metadata";
import {
  createSearchSourceTarget,
  describeSearchOutcome,
  formatHeadingPath,
  formatSourceLocation,
  formatSourceRevision,
  type SearchOutcome,
  type SourceTarget,
} from "./source-location";

/** Word matches follow each keystroke; the meaning-based search waits for a pause. */
const INSTANT_SEARCH_DELAY_MS = 150;
const FULL_SEARCH_DELAY_MS = 700;

function searchFailureMessage(error: unknown): string {
  if (error instanceof NotesRequestError) {
    if (error.status === 429) {
      return "Search rate limit reached. Wait a moment and retry your search.";
    }
    if (error.status === 403) {
      return "Search request was blocked. Restore request access and retry your search.";
    }
  }
  const kind = classifyFailure(error);
  if (kind === "unavailable") {
    return "Note search is not available yet. Retry your search in a moment.";
  }
  return "Search could not be completed. Your query is preserved so you can retry.";
}

export function NoteSearchWorkspace({
  client,
  notes,
  enabled,
  canOpenSource,
  activeSourceTarget,
  onOpenSource,
  onOpenNote,
  onUnauthenticated,
  loadNoteSummary,
  inputRef,
}: {
  /** Lets a touch layout's Search button put the cursor straight into the query field. */
  inputRef?: Ref<HTMLInputElement>;
  client: NoteSearchClient;
  notes: NoteSummary[];
  enabled: boolean;
  canOpenSource: boolean;
  activeSourceTarget: SourceTarget | null;
  onOpenSource: (target: SourceTarget) => void;
  onOpenNote?: (noteId: string) => void;
  onUnauthenticated: () => void;
  loadNoteSummary?: (noteId: string) => Promise<NoteSummary | null>;
}) {
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [outcome, setOutcome] = useState<SearchOutcome | null>(null);
  /** An instant outcome holds word matches only; its empty state is not an answer yet. */
  const [outcomeMode, setOutcomeMode] = useState<"instant" | "full">("full");
  /** A meaning-based search started by typing is scheduled or running for this query. */
  const [pendingFullQuery, setPendingFullQuery] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    message: string;
    query: string;
    /** Started by typing, so word matches already shown for the query stay visible. */
    background: boolean;
  } | null>(null);
  const [resultTitles, setResultTitles] = useState<Record<string, string>>({});
  const requestIdRef = useRef(0);
  const inFlightIdRef = useRef(0);
  const enabledRef = useRef(enabled);
  const instantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fullTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The trimmed query the last typed or submitted search is for; null once cancelled. */
  const targetQueryRef = useRef<string | null>("");
  /** The query whose full result is on screen, so returning to it needs no new request. */
  const fullOutcomeQueryRef = useRef<string | null>(null);

  function cancelScheduledSearches() {
    if (instantTimerRef.current) clearTimeout(instantTimerRef.current);
    if (fullTimerRef.current) clearTimeout(fullTimerRef.current);
    instantTimerRef.current = null;
    fullTimerRef.current = null;
  }

  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      // A search scheduled while typing must not start once requests are allowed again.
      cancelScheduledSearches();
      targetQueryRef.current = null;
      requestIdRef.current += 1;
      inFlightIdRef.current = 0;
      void Promise.resolve().then(() => {
        setSearching(false);
        setPendingFullQuery(null);
      });
    }
  }, [enabled]);

  useEffect(() => {
    return () => {
      cancelScheduledSearches();
      requestIdRef.current += 1;
      inFlightIdRef.current = 0;
    };
  }, []);

  useEffect(() => {
    if (!loadNoteSummary) return;
    const missingOriginIds = new Set<string>();
    for (const candidate of outcome?.candidates ?? []) {
      const summary = notes.find((note) => note.id === candidate.source.noteId);
      const originId = summary?.origin?.sourceNoteId;
      if (originId && !notes.some((note) => note.id === originId)) {
        missingOriginIds.add(originId);
      }
    }
    for (const noteId of missingOriginIds) void loadNoteSummary(noteId);
  }, [loadNoteSummary, notes, outcome]);

  /**
   * The latest request wins. A failed word-only search keeps the visible results, since the
   * full search follows. A failed full search reports a retryable error; when typing started
   * it, word matches already shown for the query stay visible below the error. A failure for
   * a query the user has since edited is dropped.
   */
  async function runSearch(
    rawQuery: string,
    mode: "instant" | "full" = "full",
    background = false,
  ) {
    const trimmed = rawQuery.trim();
    if (!enabledRef.current || trimmed.length === 0) return;

    const titles = Object.fromEntries(
      notes.map((note) => [note.id, note.title.trim() || "Untitled note"]),
    );
    const requestId = ++requestIdRef.current;
    inFlightIdRef.current = requestId;
    setSubmittedQuery(trimmed);
    setSearching(!background);
    if (!background) {
      targetQueryRef.current = trimmed;
      setFailure(null);
      setPendingFullQuery(null);
    }

    try {
      const response = await client.search(trimmed, undefined, mode);
      if (requestId !== requestIdRef.current || !enabledRef.current) {
        return;
      }
      const result = describeSearchOutcome(trimmed, response);
      setOutcome(result);
      setOutcomeMode(mode);
      fullOutcomeQueryRef.current = mode === "full" ? trimmed : null;
      setResultTitles(titles);
      setFailure(null);
      if (mode === "full") setPendingFullQuery(null);

      const knownNoteIds = new Set(notes.map((note) => note.id));
      const missingNoteIds = [
        ...new Set(result.candidates.map((candidate) => candidate.source.noteId)),
      ].filter((noteId) => !knownNoteIds.has(noteId));
      if (missingNoteIds.length > 0 && loadNoteSummary) {
        void Promise.allSettled(missingNoteIds.map((noteId) => loadNoteSummary(noteId)));
      }
    } catch (error) {
      if (requestId !== requestIdRef.current) {
        return;
      }
      if (classifyFailure(error) === "unauthenticated") {
        setOutcome(null);
        setFailure(null);
        setPendingFullQuery(null);
        setSearching(false);
        onUnauthenticated();
        return;
      }
      if (mode === "instant" || trimmed !== targetQueryRef.current) return;
      setPendingFullQuery(null);
      setFailure({ message: searchFailureMessage(error), query: trimmed, background });
    } finally {
      if (inFlightIdRef.current === requestId) {
        inFlightIdRef.current = 0;
        setSearching(false);
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    cancelScheduledSearches();
    void runSearch(query);
  }

  function handleQueryChange(value: string) {
    setQuery(value);
    const trimmed = value.trim();
    // Surrounding whitespace does not change the search already scheduled or shown.
    if (trimmed === targetQueryRef.current) return;
    cancelScheduledSearches();
    targetQueryRef.current = trimmed;
    // A failure belongs to the query that produced it, not to the edited one.
    setFailure(null);
    if (!trimmed || trimmed === fullOutcomeQueryRef.current) {
      requestIdRef.current += 1;
      inFlightIdRef.current = 0;
      setSearching(false);
      setPendingFullQuery(null);
      // Returning to the query whose full result is still shown keeps that result.
      if (!trimmed) {
        fullOutcomeQueryRef.current = null;
        setOutcome(null);
      }
      return;
    }
    setPendingFullQuery(trimmed);
    instantTimerRef.current = setTimeout(() => {
      void runSearch(trimmed, "instant", true);
    }, INSTANT_SEARCH_DELAY_MS);
    fullTimerRef.current = setTimeout(() => {
      void runSearch(trimmed, "full", true);
    }, FULL_SEARCH_DELAY_MS);
  }

  function resolveNoteTitle(noteId: string): string {
    const found = notes.find((item) => item.id === noteId);
    if (found) return found.title.trim() || "Untitled note";
    // Keep the label from the search that produced this result after its note disappears,
    // but never reuse cached authorship or provenance metadata.
    return resultTitles[noteId] ?? "Saved note";
  }

  const trimmedQuery = query.trim();
  const retryQuery = trimmedQuery.length > 0 ? trimmedQuery : submittedQuery;
  const isSearching = searching && enabled;
  const keepsWordMatches =
    failure?.background === true &&
    outcome?.query === failure.query &&
    outcome.candidates.length > 0;
  const showOutcome = outcome !== null && (failure === null || keepsWordMatches);
  // No word matched yet, but the meaning-based search for the same query has not answered.
  const awaitingFullSearch =
    enabled &&
    failure === null &&
    outcomeMode === "instant" &&
    outcome?.query === trimmedQuery &&
    outcome.candidates.length === 0 &&
    pendingFullQuery === trimmedQuery;

  return (
    <section aria-label="Search notes" className="note-search-workspace">
      <form className="note-search-form" onSubmit={handleSubmit}>
        <Input
          ref={inputRef}
          type="search"
          aria-label="Search saved notes"
          placeholder="Search notes"
          value={query}
          maxLength={500}
          disabled={!enabled}
          onChange={(event) => handleQueryChange(event.target.value)}
        />
        <Button
          type="submit"
          variant="ghost"
          size="icon"
          aria-label="Search"
          title="Search"
          disabled={!enabled || trimmedQuery.length === 0}
        >
          <MagnifyingGlassIcon aria-hidden="true" />
        </Button>
      </form>

      {isSearching ||
      awaitingFullSearch ||
      (!failure && outcome && outcome.query !== trimmedQuery) ? (
        <p className="note-search-query-summary" aria-live="polite">
          {isSearching || awaitingFullSearch ? "Searching…" : `Results for “${outcome?.query}”`}
        </p>
      ) : null}

      {failure ? (
        <div className="note-search-feedback">
          <p role="alert" className="note-search-error">
            {failure.message}
          </p>
          {retryQuery ? (
            <Button
              type="button"
              variant="outline"
              disabled={!enabled}
              onClick={() => void runSearch(retryQuery)}
            >
              Retry search
            </Button>
          ) : null}
        </div>
      ) : null}

      {showOutcome ? (
        <div className="note-search-results" data-search-outcome={outcome.kind} aria-live="polite">
          {outcome.coverageNotice && !failure ? (
            <div className="note-search-feedback">
              <p role="note" className="note-search-notice">
                {outcome.coverageNotice}
              </p>
              {outcome.canRetry ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={!enabled}
                  onClick={() => void runSearch(retryQuery || outcome.query)}
                >
                  Retry search
                </Button>
              ) : null}
            </div>
          ) : null}

          {outcome.emptyMessage && outcomeMode === "full" ? (
            <div className="note-search-feedback">
              <p role="note" className="note-search-empty">
                {outcome.emptyMessage}
              </p>
              {outcome.canRetry ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={!enabled}
                  onClick={() => void runSearch(retryQuery || outcome.query)}
                >
                  Retry search
                </Button>
              ) : null}
            </div>
          ) : null}

          {outcome.candidates.length > 0 ? (
            <ul className="note-search-candidate-list" aria-label="Search results">
              {outcome.candidates.map((candidate, index) => {
                const { source } = candidate;
                const headingPath = formatHeadingPath(source.headingPath);
                const locationLabel = formatSourceLocation(source);
                const revisionLabel = formatSourceRevision(source.version);
                const noteTitle = resolveNoteTitle(source.noteId);
                const summary = notes.find((item) => item.id === source.noteId);
                const originSource = resolveOriginSource(summary?.origin, notes);
                const isActive =
                  activeSourceTarget?.source.noteId === source.noteId &&
                  activeSourceTarget?.source.version === source.version &&
                  formatSourceLocation(activeSourceTarget.source) === locationLabel;
                const candidateKey =
                  source.kind === "block"
                    ? `${source.noteId}:${source.version}:${source.blockId}:${source.part ?? 0}:${index}`
                    : `${source.noteId}:${source.version}:${source.startOffset}-${source.endOffset}:${source.part ?? 0}:${index}`;

                return (
                  <li key={candidateKey} className="note-search-candidate-item">
                    <Card
                      size="sm"
                      className={isActive ? "note-search-card is-active" : "note-search-card"}
                    >
                      <CardHeader>
                        <CardTitle>{noteTitle}</CardTitle>
                        <CardDescription>
                          <span>
                            {/* Block IDs and offsets identify a passage; people read headings. */}
                            {headingPath ? `${headingPath} - ` : ""}
                            {revisionLabel}
                          </span>
                          {summary ? (
                            <span className="note-search-meta">
                              <span
                                className="note-authorship-badge"
                                data-authorship={getNoteAuthorship(summary)}
                              >
                                {formatNoteAuthorship(summary)}
                              </span>
                              <span className="note-meta-timestamp">
                                Last edited{" "}
                                <time dateTime={summary.updatedAt}>
                                  {formatNoteTimestamp(summary.updatedAt)}
                                </time>
                              </span>
                            </span>
                          ) : null}
                        </CardDescription>
                        <CardAction>
                          <Button
                            type="button"
                            variant="outline"
                            disabled={!enabled || !canOpenSource}
                            aria-current={isActive ? "location" : undefined}
                            onClick={() =>
                              onOpenSource({
                                ...createSearchSourceTarget(candidate, outcome.query),
                                noteTitle,
                              })
                            }
                          >
                            Open source
                          </Button>
                        </CardAction>
                      </CardHeader>
                      <CardContent className="space-y-2">
                        <blockquote className="note-search-excerpt">{candidate.text}</blockquote>
                        {originSource ? (
                          <div
                            className="note-search-origin"
                            data-source-state={originSource.status}
                          >
                            <span className="note-meta-label">Source note:</span>
                            {originSource.status === "available" ? (
                              <>
                                <a
                                  href={buildInternalNoteHref(originSource.noteId)}
                                  className="note-source-link"
                                  aria-disabled={!enabled || !canOpenSource || undefined}
                                  tabIndex={!enabled || !canOpenSource ? -1 : undefined}
                                  onClick={(event) => {
                                    if (
                                      !onOpenNote ||
                                      event.metaKey ||
                                      event.ctrlKey ||
                                      event.shiftKey ||
                                      event.altKey ||
                                      event.button !== 0
                                    ) {
                                      return;
                                    }
                                    event.preventDefault();
                                    if (!enabled || !canOpenSource) return;
                                    onOpenNote(originSource.noteId);
                                  }}
                                >
                                  {originSource.title}
                                </a>
                                <span className="note-meta-revision">
                                  (Revision {originSource.revision})
                                </span>
                              </>
                            ) : (
                              <span className="note-source-unavailable">
                                Source note unavailable (Revision {originSource.revision})
                              </span>
                            )}
                          </div>
                        ) : null}
                      </CardContent>
                    </Card>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
