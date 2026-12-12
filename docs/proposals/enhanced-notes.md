# Enhanced notes: one note, two layers (proposal)

Status: Efe approved starting on 2026-12-10; team review pending. Implementation: storage and
API first (PR 4a), then the editor view (PR 4b). Not an accepted decision. Issue number to be assigned.

## Problem

Today "Enhanced" is an organizer draft (`note_drafts`) shown over the note. Keeping it means
"Save as new note", which creates a second note. Result in the demo:

- The user ends up with two notes on one topic; the AI title repeats as the first heading.
- The draft expires after 24 h; Save and Discard hide in the "..." menu.
- There is no way to regenerate in place, and no way to see that the Enhanced text is stale.
- AI controls sit above the title, and the mode toggle is an unlabeled sparkle icon.

The intended model (Granola-like): the user writes their own notes before, during or after a
meeting. Enhanced is an AI layer of the same note, built from those notes (and later a
transcript), kept with the note, and regenerated on request.

## Model

```ts
// A note keeps exactly one user layer and an optional AI layer.
type Note = {
  id: string;
  title: string;
  content: NoteContent;          // "My notes": only the user writes here
  revision: number;
  enhanced: EnhancedSummary | null;
};

type EnhancedSummary = {
  version: number;               // current version, increases on each generation
  stale: boolean;                // note.revision > basedOnRevision
  edited: boolean;               // the user changed the Enhanced text by hand
};

type EnhancedVersion = {
  noteId: string;
  version: number;
  content: NoteContent;          // model output, with provenance in `generation`
  basedOnRevision: number;       // the "My notes" revision it was generated from
  generation: DraftGeneration;   // existing provenance shape (model, run id)
  editedAt: string | null;
  createdAt: string;
};
```

Table `note_enhancements (note_id FK notes ON DELETE CASCADE, version, run_id unique, content,
based_on_revision, sources, generation, original, revision, edited_at, created_at)`, primary key `(note_id, version)`.
The current version is the highest. Keep the last 10 versions per note; older ones are pruned.

Invariants:

- `notes.content` is never written by a generation. AI text lives only in `note_enhancements`.
- One generation run publishes at most one version (idempotent on the organize run id).
- Deleting a note deletes its Enhanced versions.

## Flow

```
User clicks Enhance (or regenerate)
  POST /api/notes/:id/organize (existing start)
    start organize run (existing pipeline, noteId + sourceRevision)
    (the client asks first when the current version was edited by hand)
  run completes, client calls POST /api/organize-runs/:id/enhance
    publish note_enhancements(version = current + 1, based_on_revision = run.sourceRevision)
Client
  toggle My notes / Enhanced = view switch only, no note is created
  Enhanced view shows "Your notes changed since this was generated" when stale
  edits in Enhanced: PUT /api/notes/:id/enhanced (If-Match) -> sets edited_at
  menu: Regenerate, Previous versions
```

## Regenerate rule

Versioned, and ask before replacing hand edits (options B + C from the discussion). The ask is a
client step: the server allows it because the edited version stays in history.

| Current Enhanced | Regenerate does |
|---|---|
| none | generates version 1 |
| unedited | generates the next version, old one stays in history |
| edited by hand | asks first; on confirm generates the next version, edited one stays in history |

## Migration and what retires

- Additive migration: create `note_enhancements`. No backfill.
- Notes already saved from an AI draft (`notes.generation` not null) stay as normal notes.
- The "Save as new note" path and `note_drafts` for source notes retire after this ships.
  Request-only drafts ("New draft from request") are a separate question, see below.
- Existing open drafts expire on their own (24 h).

## Out of scope

- Transcript capture and meeting detection. Enhanced uses only the user's notes for now.
- Templates (no column yet; added with the feature).
- Automatic generation; generation starts only from the user's click.

## Later sources

Efe: Enhanced may later draw on documents the user attached, earlier chats and similar
material, not only "My notes". `generation` already records provenance; a future input list
extends it with typed source references. `basedOnRevision` stays the staleness rule for the
note itself; other sources get their own staleness signal when they exist.

## Defaults taken for the first increment

1. Enhanced text is not indexed for search or chat yet. Indexing later needs passages labeled
   as model-generated so answers never present them as the user's own notes.
2. "New draft from request" (no source note) stays unchanged.
3. Keep the last 10 versions per note.

## UI notes (for the later UI pass)

From the Granola references: serif title, one control row under the title (mode, date,
folder), only Share at top right, hierarchy from indent and gray tones, one "Ask anything"
input at the bottom. The mode toggle shows text labels "My notes" and "Enhanced".

## Verification plan

- DB: publish is idempotent per run; generation never writes `notes.content`; stale flag
  follows note revision; edited version needs confirmation; cascade on note delete.
- Browser: toggle switches views without creating a note; regenerate on an edited version
  asks first; stale notice appears after editing My notes.
