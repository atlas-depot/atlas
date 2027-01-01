import { useEffect, useMemo, useRef, useState, type FormEvent, type Ref } from "react";
import { Button } from "@/components/ui/button";
import { SparkleIcon } from "@phosphor-icons/react/dist/csr/Sparkle";
import { NotePencilIcon } from "@phosphor-icons/react/dist/csr/NotePencil";
import { createTitleSearch, groupSearchResults } from "./note-search-display";
import { Input } from "@/components/ui/input";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import type { NoteSummary } from "../../shared/notes";
import { classifyFailure } from "./editor-state";
import { NotesRequestError } from "./notes-store";
import type { NoteSearchClient } from "./note-search-store";
import { formatNoteAuthorship, formatNoteTimestamp } from "./note-metadata";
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

type SearchAttempt = { query: string; instantStarted: boolean; fullInFlight: boolean };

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
  recheckTitles,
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
  onOpenNote: (noteId: string) => void;
  onUnauthenticated: () => void;
  loadNoteSummary?: (noteId: string) => Promise<NoteSummary | null>;
  recheckTitles: (ids: string[]) => Promise<void>;
}) {
  const findTitles = useMemo(() => (enabled ? createTitleSearch(notes) : null), [enabled, notes]);
  const [recentFirst, setRecentFirst] = useState(false);
  const [query, setQuery] = useState("");
  const [focusedTitle, setFocusedTitle] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [outcome, setOutcome] = useState<SearchOutcome | null>(null);
  /** An instant outcome holds word matches only; its empty state is not an answer yet. */
  const [outcomeMode, setOutcomeMode] = useState<"instant" | "full">("full");
  /** A meaning-based search started by typing is scheduled or running for this query. */
  const [pendingFullQuery, setPendingFullQuery] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    message: string;
    query: string;
  } | null>(null);
  const [resultTitles, setResultTitles] = useState<Record<string, string>>({});
  const activeSearch = useRef<SearchAttempt | null>(null);
  const enabledRef = useRef(enabled);
  const instantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fullTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
      activeSearch.current = null;
      void Promise.resolve().then(() => {
        setSearching(false);
        setPendingFullQuery(null);
      });
    }
  }, [enabled]);

  useEffect(() => {
    return () => {
      cancelScheduledSearches();
      activeSearch.current = null;
    };
  }, []);

  // Both requests belong to one attempt. Editing the query invalidates both, even
  // when the next request is still debouncing. Only a successful full result wins.
  async function runSearch(attempt: SearchAttempt, mode: "instant" | "full") {
    if (!enabledRef.current || activeSearch.current !== attempt) return;
    if (mode === "instant") {
      if (attempt.instantStarted) return;
      attempt.instantStarted = true;
    } else {
      if (attempt.fullInFlight) return;
      attempt.fullInFlight = true;
    }
    const trimmed = attempt.query;
    const titles = Object.fromEntries(
      notes.map((note) => [note.id, note.title.trim() || "Untitled note"]),
    );

    try {
      const response = await client.search(trimmed, undefined, mode);
      if (activeSearch.current !== attempt || !enabledRef.current) {
        return;
      }
      const result = describeSearchOutcome(trimmed, response);
      setOutcome(result);
      setOutcomeMode(mode);
      fullOutcomeQueryRef.current = mode === "full" ? trimmed : null;
      setResultTitles(titles);
      if (mode === "full") {
        activeSearch.current = null;
        setSearching(false);
        setPendingFullQuery(null);
        // A title without a passage may be a legitimate local match or stale in this tab.
        const unmatched = findTitles?.(trimmed).filter(
          ({ id }) => !result.candidates.some(({ source }) => source.noteId === id),
        );
        if (unmatched?.length) void recheckTitles(unmatched.map(({ id }) => id));
      }

      const knownNoteIds = new Set(notes.map((note) => note.id));
      const missingNoteIds = [
        ...new Set(result.candidates.map((candidate) => candidate.source.noteId)),
      ].filter((noteId) => !knownNoteIds.has(noteId));
      if (missingNoteIds.length > 0 && loadNoteSummary) {
        void Promise.allSettled(missingNoteIds.map((noteId) => loadNoteSummary(noteId)));
      }
    } catch (error) {
      if (activeSearch.current !== attempt) {
        return;
      }
      if (classifyFailure(error) === "unauthenticated") {
        activeSearch.current = null;
        fullOutcomeQueryRef.current = null;
        setOutcome(null);
        setFailure(null);
        setPendingFullQuery(null);
        setSearching(false);
        onUnauthenticated();
        return;
      }
      if (mode === "instant") return;
      attempt.fullInFlight = false;
      setSearching(false);
      setPendingFullQuery(null);
      setFailure({ message: searchFailureMessage(error), query: trimmed });
    }
  }

  function submitSearch() {
    const trimmed = query.trim();
    if (!enabledRef.current || !trimmed) return;
    cancelScheduledSearches();
    const attempt = activeSearch.current ?? {
      query: trimmed,
      instantStarted: false,
      fullInFlight: false,
    };
    activeSearch.current = attempt;
    setFailure(null);
    setSearching(true);
    if (fullOutcomeQueryRef.current !== trimmed) void runSearch(attempt, "instant");
    void runSearch(attempt, "full");
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitSearch();
  }

  function handleQueryChange(value: string) {
    setQuery(value);
    const trimmed = value.trim();
    // Surrounding whitespace does not change the search already scheduled or shown.
    if (trimmed === activeSearch.current?.query) return;
    cancelScheduledSearches();
    setSearching(false);
    // A failure belongs to the query that produced it, not to the edited one.
    setFailure(null);
    if (!trimmed || trimmed === fullOutcomeQueryRef.current) {
      activeSearch.current = null;
      setPendingFullQuery(null);
      // Returning to the query whose full result is still shown keeps that result.
      if (!trimmed) {
        fullOutcomeQueryRef.current = null;
        setOutcome(null);
      }
      return;
    }
    const attempt = { query: trimmed, instantStarted: false, fullInFlight: false };
    activeSearch.current = attempt;
    setPendingFullQuery(trimmed);
    instantTimerRef.current = setTimeout(() => {
      void runSearch(attempt, "instant");
    }, INSTANT_SEARCH_DELAY_MS);
    fullTimerRef.current = setTimeout(() => {
      void runSearch(attempt, "full");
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
  const isSearching = searching && enabled;
  const keepsWordMatches =
    failure !== null &&
    outcomeMode === "instant" &&
    outcome?.query === failure.query &&
    outcome.candidates.length > 0;
  const showOutcome = outcome !== null && (failure === null || keepsWordMatches);
  // Keep shortcuts without a matching passage and never remove a focused button mid-action.
  const titles = findTitles
    ? findTitles(trimmedQuery).filter(
        ({ id }) =>
          id === focusedTitle ||
          !showOutcome ||
          outcome.query !== trimmedQuery ||
          !outcome.candidates.some(({ source }) => source.noteId === id),
      )
    : [];
  // No word matched yet, but the meaning-based search for the same query has not answered.
  const awaitingFullSearch =
    enabled &&
    failure === null &&
    outcomeMode === "instant" &&
    outcome?.query === trimmedQuery &&
    outcome.candidates.length === 0 &&
    pendingFullQuery === trimmedQuery;

  const groups = groupSearchResults(outcome?.candidates ?? [], outcome?.query);
  if (recentFirst) {
    const edited = new Map(notes.map((note) => [note.id, Date.parse(note.updatedAt)]));
    groups.sort((a, b) => (edited.get(b.noteId) ?? 0) - (edited.get(a.noteId) ?? 0));
  }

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

      {titles.length > 0 && (
        <ul aria-label="Matching titles" className="grid min-w-0 gap-1">
          {titles.map(({ id, title }) => (
            <li key={id} className="grid min-w-0">
              <Button
                type="button"
                variant="ghost"
                className="note-list-button"
                onFocus={() => setFocusedTitle(id)}
                onBlur={() => setFocusedTitle(null)}
                disabled={!canOpenSource}
                onClick={() => {
                  handleQueryChange("");
                  onOpenNote(id);
                }}
              >
                {title}
              </Button>
            </li>
          ))}
        </ul>
      )}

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
          <Button type="button" variant="outline" disabled={!enabled} onClick={submitSearch}>
            Retry search
          </Button>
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
                <Button type="button" variant="outline" disabled={!enabled} onClick={submitSearch}>
                  Retry search
                </Button>
              ) : null}
            </div>
          ) : null}

          {outcome.emptyMessage &&
          outcomeMode === "full" &&
          (outcome.kind !== "no-match" || titles.length === 0) ? (
            <div className="note-search-feedback">
              <p role="note" className="note-search-empty">
                {outcome.emptyMessage}
              </p>
              {outcome.canRetry ? (
                <Button type="button" variant="outline" disabled={!enabled} onClick={submitSearch}>
                  Retry search
                </Button>
              ) : null}
            </div>
          ) : null}

          {groups.length > 1 ? (
            <select
              className="justify-self-end bg-background text-xs text-muted-foreground py-1"
              aria-label="Sort matching notes"
              value={recentFirst ? "recent" : "relevance"}
              onChange={(event) => setRecentFirst(event.target.value === "recent")}
            >
              <option value="relevance">Relevance</option>
              <option value="recent">Last edited</option>
            </select>
          ) : null}
          {groups.length > 0 ? (
            <ul className="note-search-candidate-list" aria-label="Search results">
              {groups.map(({ noteId, passages }) => {
                const noteTitle = resolveNoteTitle(noteId);
                const summary = notes.find((item) => item.id === noteId);
                const Icon = summary?.origin ? SparkleIcon : NotePencilIcon;
                return (
                  <li key={noteId} className="note-search-card">
                    {passages.map((candidate, index) => {
                      const { source } = candidate;
                      const headingPath = formatHeadingPath(source.headingPath);
                      const revisionLabel = formatSourceRevision(source.version);
                      const isActive =
                        activeSourceTarget?.source.noteId === noteId &&
                        activeSourceTarget.source.version === source.version &&
                        formatSourceLocation(activeSourceTarget.source) ===
                          formatSourceLocation(source);
                      return (
                        <button
                          key={candidate.text}
                          type="button"
                          className="note-search-passage"
                          disabled={!enabled || !canOpenSource}
                          aria-label="Open source"
                          aria-description={[
                            noteTitle,
                            summary && formatNoteAuthorship(summary),
                            headingPath,
                            revisionLabel,
                            candidate.text,
                          ]
                            .filter(Boolean)
                            .join(", ")}
                          aria-current={isActive ? "location" : undefined}
                          onClick={() =>
                            onOpenSource({
                              ...createSearchSourceTarget(candidate, outcome.query),
                              noteTitle,
                            })
                          }
                        >
                          {index === 0 && (
                            <span className="note-search-heading">
                              {summary && (
                                <span title={formatNoteAuthorship(summary)}>
                                  <Icon aria-hidden="true" />
                                  <span className="sr-only">{formatNoteAuthorship(summary)}</span>
                                </span>
                              )}
                              <strong>{noteTitle}</strong>
                              {summary && (
                                <time
                                  dateTime={summary.updatedAt}
                                  title={formatNoteTimestamp(summary.updatedAt)}
                                >
                                  <span className="sr-only">Last edited </span>
                                  {new Date(summary.updatedAt).toLocaleDateString(undefined, {
                                    month: "short",
                                    day: "numeric",
                                  })}
                                </time>
                              )}
                            </span>
                          )}
                          <span className="note-search-excerpt">{candidate.text}</span>
                        </button>
                      );
                    })}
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
