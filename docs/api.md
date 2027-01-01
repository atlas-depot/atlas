# API contract

The Hono API serves JSON under `/api`. The Zod schemas in `shared/` are the source of truth for every payload. This page summarizes them. If it disagrees with the code, the code wins.

- [Note schemas](../shared/notes.ts): note fields, list rows and the REST summary.
- [HTTP schemas](../shared/http.ts): the error body and `If-Match` rules.
- [Organize schemas](../shared/organize.ts): run states, the start response and note provenance.
- [Draft schemas](../shared/drafts.ts): temporary drafts and reconnect state.
- [Session schemas](../shared/auth.ts): the identity returned by `GET /api/auth/session`. The browser sign-in routes are described in [development](development.md#local-api).
- [Conversation schemas](../shared/conversations.ts): persistent conversation, history and citation responses.
- [Research approval schemas](../shared/research.ts): owner-scoped pending disclosures and hash-bound decisions.

## Common rules

- `GET /api/health` is public and returns `200 { status: "ok" }`. It reports process liveness, not database or provider readiness.
- Every other route outside `/api/auth` needs a verified WorkOS Bearer token or browser session. Without one it returns `401` with a Bearer challenge.
- Cookie-authenticated unsafe requests need an exact `Origin` match with `APP_ORIGIN`. A missing or mismatched origin returns `403`. Bearer requests are exempt.
- Errors use `{ error: { code, message } }`. Messages never include provider details, credentials or submitted content.
- IDs are UUIDs. An invalid ID or JSON body returns `400`. Absent and inaccessible resources return the same `404`. Storage and organizer failures return a sanitized `503`, except for the run status timeout below.
- Versioned note and draft responses carry an opaque strong origin tag in `Atlas-Revision` and `ETag`. Compression can weaken the transport `ETag`. Copy `Atlas-Revision` into `If-Match`; older servers provide a strong `ETag` instead. A missing `If-Match` is `428`, a malformed one is `400` and a stale one is `412`. Weak tags, lists and `*` are rejected.
- Every response carries Hono's default `secureHeaders` security headers and `Cache-Control: no-store`.
- JSON bodies are limited to 1 MiB and five seconds of upload time. Organize run requests and `DELETE` requests take no body and reject a non-empty one with `400`.

## Notes

| Request | Response |
| --- | --- |
| `GET /api/notes` | `200 { notes: NoteSummary[] }`, newest edit first. Rows have `id`, `title`, `createdAt`, `updatedAt` and `origin` when present. They have no `content` and no ETag |
| `POST /api/notes`, `{ title, content, createdAt }` plus `Idempotency-Key` | `201` note and ETag |
| `GET /api/notes/:id` | `200` note and ETag |
| `PUT /api/notes/:id`, `{ title, content }` plus `If-Match` | `200` note and new ETag |
| `DELETE /api/notes/:id`, empty body plus `If-Match` | `204` |

The list distinguishes authorship from source availability. A generated note may have no source, a link to an owned note or web source, or a reference to an unavailable note. Open a note with `GET /api/notes/:id` to get its content and the ETag for later writes.

New notes require a nonblank title and content. A blank field returns `400 VALIDATION_ERROR` identifying the missing input before any write. Block documents are checked by their text, including table cells. Incomplete drafts can still be kept locally.

Titles are at most 256 UTF-16 code units. Content is a legacy Markdown string or a versioned BlockNote document validated by [document schemas](../shared/document.ts). Create and update reject lone UTF-16 surrogates and NUL in title or content with `400`. `createdAt` is a UTC time in year 0001 or later and never changes. `PUT` replaces title and content.

`POST /api/notes` requires a UUID `Idempotency-Key`, normalized to lowercase and scoped to the verified account. A missing or invalid key returns `400`. After an uncertain response, retry with the original key and the exact submitted payload. Creation stores the note and a key/payload-hash/note-ID record atomically. A matching replay returns the same `201` body and ETag while the note is unchanged. A different payload, a later edit or a deletion returns `409 CONFLICT` without creating a second note.

Responses never include the owner ID or the internal revision. `origin` appears only on notes saved from an AI draft. It holds the source note ID, source revision and research sources. Note writes cannot set or replace it.

Version history is private to the note owner. Use `plain` for My notes and `enhanced` for Enhanced.

- `GET /api/notes/:id/history/:layer` returns up to 50 version summaries, newest first.
- `GET /api/notes/:id/history/:layer/:versionId` returns one preview with content.
- `POST /api/notes/:id/history/:layer/:versionId/restore` requires the current layer's `If-Match` tag. It returns the newly saved layer and its new tag.

Each successful save persists immediately. Within five seconds of the previous edit, another manual save updates the newest edit snapshot and replaces its ID. Initial, AI and restored snapshots start separate entries. Deleting the note removes its history. Restoring My notes requests indexing. Restoring Enhanced protects the restored text as a manual edit.

## Note search

`POST /api/note-search` accepts `{ query, limit?, mode? }` for a verified user. After trimming,
query must contain 1-500 characters; limit defaults to 5 and must be 1-10. The server derives note
ownership from authentication and uses the same Qwen query encoding profile as the note index.
Client-supplied owner, note, vector and model fields are rejected.

`200` returns `{ candidates: [{ text, source, score }], coverage: { ready, pending, failed } }`.
Array order is rank. Manual search breaks close semantic matches using distinct query terms within a semantic-only group. It preserves lexical boundaries and original similarity scores. Chat retrieval keeps the original ranking. `score` is cosine similarity for ranking, not confidence that a passage
answers the query. `source` is the existing revision-bound block or Markdown passage reference.
Only live owned passages whose revision, text and source still match are returned. A bounded
overfetch can result in fewer than the requested limit. Empty candidates do not prove semantic
no-support. Coverage counts only current revisions of the user's notes: a ready empty note has
zero passages but contributes one ready count; processing/unindexed notes are pending; current
index failures are failed. Embedding and storage failures return distinct sanitized `503` errors.

Before embedding, PostgreSQL atomically admits at most 20 search requests per verified user in
the preceding 60 seconds across API processes. Rejected requests return `429 RATE_LIMITED` with
`Retry-After` and make no provider call. Provider failures consume admission. Missing or failed
admission storage returns `503` rather than allowing an uncounted call. Expired owner counters
are removed in bounded batches as subsequent requests arrive.

`mode: "instant"` returns word matches only, with `semantic: "skipped"`, for search while typing.
It never calls the embedding provider and uses a separate budget of 30 requests per user in the
preceding 10 seconds, admitted the same way. The client keeps its last results when a typing
search is rejected.

## Conversations

| Request | Response |
| --- | --- |
| `POST /api/conversations`, `{}` plus UUID `Idempotency-Key` | `201` server-generated conversation |
| `GET /api/conversations?limit=50&cursor=...` | `200 { conversations, nextCursor }`, newest creation first |
| `GET /api/conversations/:id` | `200 { conversation, activeTurn, recovery }`, including the current checkpoint when running |
| `GET /api/conversations/:id/stream` | `200 text/event-stream` of `preview` and `end` events for the running answer; `429` when the account already holds four open streams |
| `GET /api/conversations/:id/research-requests` | `200 { requests }` with open exact queries, status (`pending`/`approved`), each request's `queryHash`, and expiry |
| `POST /api/conversations/:id/research-requests/:requestId/approve`, `{ queryHash }` | `200 { status: "approved" }` for the current owner's open (`pending` or `approved`) exact request; replay is idempotent |
| `POST /api/conversations/:id/research-requests/:requestId/deny`, `{ queryHash }` | `200 { status: "denied" }`, revoking an approved request before execution starts and clearing its payload |
| `GET /api/conversations/:id/messages?limit=50&cursor=...` | `200 { messages, nextCursor }`, ascending immutable sequence |
| `DELETE /api/conversations/:id`, empty body | `204` after content deletion and durable cleanup-intent recording |
| `POST /api/conversations/:id/messages`, `{ text, policy?, focusNoteId?, selection? }` plus UUID `Idempotency-Key` | `202 { message, conversation, activeTurn, recovery }` |
| `PUT /api/conversations/:id/messages/:messageId/note-edit`, `{ status, accepted, rejected }` | `200` with the assistant message; `400` for counts that do not fit the proposal; `404` for a foreign or missing conversation, message or proposal |
| `POST /api/conversations/:id/stop`, empty body | `200 { conversation, activeTurn, recovery }` with the queue paused |
| `POST /api/conversations/:id/resume`, empty body | `200 { conversation, activeTurn, recovery }` |
| `POST /api/conversations/:id/turns/:turnId/retry`, empty body plus UUID `Idempotency-Key` | `202 { conversation, activeTurn, recovery }` |
| `POST /api/conversations/:id/turns/:turnId/regenerate`, empty body plus UUID `Idempotency-Key` | `202 { conversation, activeTurn, recovery }` |

For recognized English note requests with no fields, Atlas asks for a title and content. If only one field is supplied, Atlas preserves it in an editable draft and asks for the missing field. These cases skip model generation. Both fields are required to save.

An explicit request to create a note can produce a [chat draft](../shared/chat-drafts.ts) on an assistant message. Send `PUT /api/conversations/:id/messages/:messageId/note-draft` with `{ title, content, revision, save }`. With `save: false`, the draft stays in the chat. With `save: true`, the server creates a separate note and replaces the draft with a receipt. Retrying the same save cannot duplicate the note. Conflicting edits return `409`. Chat drafts have no timer. Deleting the conversation removes the request and any unsaved draft. Saved notes survive. To discard an unsaved draft, submit `{ title, content, revision, save: false, discard: true }`.

Pages default to 50 and allow at most 100 records. Use the returned cursor unchanged.
Creation accepts no owner, ID or title. Identical owner/key replay returns the current
conversation. Replaying creation after deletion returns `409` without recreating content.
The content-free key/hash/ID receipt lasts until account erasure, like note creation receipts.

Message and checkpoint text is bounded to 100,000 UTF-16 code units, with NUL and malformed
Unicode rejected. Accepted inputs remain separate and ordered. Final answers carry the IDs
of all consumed inputs and distinguish `completed`, `no-support`, and `incomplete` with a
`failed` or `cancelled` reason. Partial history is not verified context for later answers.
Each answer may reference at most 100 accepted inputs and 100 citations. Additional queued
inputs stay available for later answers. Citation excerpts are at most 1,000 UTF-16 code units.
Note citations identify revision-bound block or Markdown sources. Web citations identify a separate
provider-returned HTTP(S) URL/title/retrieval-time record; they have no note ID or note-stale state.
Note deletion clears only that note citation's stored excerpt, retaining delivered answer text and
deleted-source reference. It does not remove a web citation. Changed note source versions are
marked stale. No previous full note revision is archived.

Sending a message accepts one input and returns before the answer exists. `policy` is
`queue` (default) or `steer`. A queued input waits for the running answer. Up to 100 waiting inputs
and 10,000 UTF-8 bytes of their text can be answered together; any beyond that stay queued
for the next answer. An oversized first input remains saved but may require context budget
recovery. The answer lists
every input it consumed. A
steer joins the running answer and redirects it; with no answer running it starts one. A
steer is never turned into a queued message: when the running answer cannot take it the
request returns `409`. Repeat an uncertain send with the same key and body. It returns the
same message and may continue its accepted work. A changed body returns `409`.

Each owner may send 20 new messages in any 60 seconds. New queued attempts wait while three
answers are running for that owner. An explicit retry counts as a running answer too: above the limit it returns `409`.
Above the first limit the request returns `429 RATE_LIMITED` with `Retry-After`; a replay is
not counted. Once a slot opens, a read or the maintenance sweep can start the queued work.

`focusNoteId` names the note open beside chat; it is kept only when the owner can read that
note. `selection` is `{ blockIds }`, 1 to 50 top-level blocks of that note the user selected as
the scope of a requested change, and requires `focusNoteId`.

A completed answer may carry `noteEdit`: `{ noteId, baseVersion, operations, state, accepted,
rejected }`, a proposal to change the focus note. Atlas never applies it. `operations` holds 1
to 20 changes to top-level blocks, each `replace` or `delete` of a `blockId`, `insertAfter` a
`blockId` (`null` for the start of the note) or `append` to the end, with new text as Markdown
(8,000 code units per change, 24,000 per proposal). `baseVersion` is the note's ETag when the
model read it. The server accepts a proposal only for the turn's focus note, only against
blocks returned by the model's own read of that note in the same attempt, and only inside the
selection when the message carried one; any other proposal fails the attempt. `state` is
`pending`, `stale` once the note's ETag differs from `baseVersion`, or the reviewed outcome
`applied` or `dismissed`. The client shows a pending proposal inside the note and saves accepted
blocks through `PUT /api/notes/:id` with `If-Match`, like any other edit. The `note-edit` route
only records how the review ended for the chat history. `accepted + rejected` never exceeds the
number of operations, `applied` needs `accepted > 0`, `dismissed` means every change was
rejected (`rejected` equals the number of operations), and `pending` with zero counts reopens a
review whose accepted changes were undone. It grants nothing, proves nothing about the note and
the last write wins. Deleting the note deletes its proposals.

`GET /api/conversations/:id` continues existing work: it reads the private runtime once,
saves progress or publishes the finished answer, and starts the next queued inputs. It never
starts a second run for the same inputs. Runtime trouble does not fail the read.

`GET /api/conversations/:id/stream` relays the running answer's model text as it is written.
It applies the same authentication and ownership checks as a read and returns `404` for a
foreign or missing conversation. One account can hold four streams open at once on a server
instance; another returns `429 RATE_LIMITED` until one ends. Instances do not share this count.
The stream is read-only: it never saves progress, publishes
or starts work, so clients keep polling the read route, which stays the source of truth.
Events use the server-sent events format:

```text
event: preview
data: {"turnId":"<uuid>","offset":0,"text":"Meeting at"}

event: end
data: {"reason":"finished"}
```

A preview with `offset` 0 replaces the turn's preview text; any other offset continues the
text the client already holds at that length. A gap means an event was lost: reconnect. The
`end` reason is `finished` when the runtime settled the answer (read the stored answer now),
`idle` when no answer is running, or `closed` when the relay stopped early, for example after
55 seconds, when the answer is not yet bound to a runtime or the runtime cannot stream.
Comment lines arrive every 15 seconds. The preview is plain model text and never evidence: the
published answer, its claims and citations replace it. The stream stores nothing; as before,
completed model text reaches the read's checkpoint, and a stopped or failed answer keeps that
text as `incomplete`. While previews are relayed,
the turn's source access is rechecked at least once per second; if it fails, an empty preview
withdraws the text before the stream ends.

New completed answers include `claimCitations`. Each item gives a half-open UTF-16 range in
`text` and zero-based indexes into that message's `citations` array. These mappings survive
replay, including when an existing citation becomes stale or its excerpt is redacted. Older
answers omit the field and retain message-level citations.

Every claim must cite note or web evidence returned by a tool for this attempt and quote its
returned text exactly. The server derives source identities from the tool results. Malformed
results remain `incomplete` with reason `failed`. For an unknown source, a fabricated excerpt
or a cited answer that loses source access before publication, Atlas discards the generated
reply and stores a fixed `no-support` message without citations. Loss of access still pauses
the queue. A source edited meanwhile keeps its old-revision citation, marked `stale`.

`no-support` means the attempt lacked verifiable evidence. Search returns a bounded candidate
set and some notes may not be indexed yet. Runtime validation checks citation mapping, source
access and provenance. The standalone answer-support evaluation assesses semantic support.

Stop cancels the running answer as `incomplete` with reason `cancelled`, ends its runtime
session and pauses the queue. Queued inputs stay until resume. Retry starts a new attempt
over the same inputs and keeps the incomplete answer in history. With no private runtime
configured these four routes return `503`. Runtime identities never appear in a response.

Chat research uses the existing OpenRouter helper only after a fail-closed disclosure screen. A
query that shares any distinctive term with the turn's version-bound note context, recent history,
the summary or this turn's inputs, contains a direct identifier, or cannot be screened against
current context requires approval. The pending request exposes the exact proposed query to the authenticated conversation
owner and blocks the running tool until approval; the query is never rewritten or redacted.
Approval is bound to `queryHash`, owner, conversation, turn and a digest of the turn's transcript
context; it expires after two minutes. A mismatched hash, transcript context changed before the claim,
expired request,
Stop, terminal research decision in the same turn or another account cannot authorize a provider
call. The claim transaction is the egress authorization point for the exact payload, and Stop still
aborts an in-flight provider call. Denial remains available after approval until execution starts,
and the listing keeps approved requests visible for that reason. Every research attempt, including
denied, expired and autonomous ones, counts toward the per-turn limit. The helper receives only the zero-overlap query or the exact
approved query, never the full note or transcript. Pending query text is cleared on denial, expiry,
cancellation, staleness or when a provider call starts. The conversation shows the exact text and explains that OpenRouter may rephrase it before searching with Exa. Chat uses Exa through OpenRouter to obtain source excerpts. Organize uses the default OpenRouter search engine. An ordinary edit to a source note preserves approval. Removing a source or losing access prevents a claim. A failed research call leaves a visible notice on an otherwise supported answer, and web citations require recorded provider evidence. Without an answer runtime, the approval routes return `503`.

`recovery` is normally `null`. `{ turnId, reason }` identifies an incomplete attempt whose
context could not be used: `history_unavailable`, `context_budget`, `summary_failed`,
`source_changed` or `runtime_expired`. Recovery pauses the queue, as Stop does: later messages
are saved and wait for `resume`, and `retry` returns `409` until then. A retry counts against
the send limit and can return `429` with `Retry-After`. A read never blindly retries that
question or unpauses the queue. Explicit retry uses the original accepted input identities and a new operation key.
When the model stops without its structured reply (the runtime fails the turn with
`OUTPUT_SCHEMA_NOT_FULFILLED` and no delivery is still pending), the failed answer is
published as incomplete and the server starts one retry of it by itself, through the same path
and with the same queue, capacity and rate limits. No other failure is retried automatically. Its operation key is derived from the failed
attempt, so only one automatic retry is created. From the moment that retry exists, `GET /api/conversations/:id/messages` leaves the failed answer out; the retry's answer is listed in its place once it publishes, so while the retry runs the response holds neither answer and the retry appears only as the active turn. A page can then hold fewer messages than its limit. A retry is never retried automatically, and one that
cannot start (paused queue, capacity or rate limit reached, another turn or the user's own retry started first) leaves the incomplete answer for the user's own retry.
Regeneration is available on a completed turn when a cited note still belongs to the user and its revision changed.
It uses the original input IDs and steers in a fresh attempt with current source checks. Both answers remain in history.
It shares retry's queue, capacity and rate limits. Replaying the same regeneration key returns the current conversation
without creating a second attempt. An ineligible turn or key reused for a different operation returns `409`.

An unavailable transport is not proof of expiry and does not authorize a replacement runtime.

Follow-ups use authorized recent messages and a bounded summary, not the full UI history or
the prior runtime's hidden history. Source dependencies include uncited retrieval and inherited
context. Deleting a source invalidates affected derived context without erasing delivered answers.
An answer of unknown legacy provenance, a single message above 40,000 bytes and older history
beyond the compaction budget are left out of model context whole; they stay in the UI history.
Missing or corrupt history reports recovery rather than an unvalidated history fallback. See the [context contract](proposals/72-conversation-context.md).

## Organize

All Organize and draft routes use the same authentication and cookie-origin checks. Start requires the saved source ETag in `If-Match`, checked while locking that source revision. With no organizer settings, these routes return `503`.

| Request | Response |
| --- | --- |
| `POST /api/notes/:id/organize`, empty body plus `If-Match` | `202 { runId, status: "accepted" }`, or `cleanup_pending` for existing work awaiting retirement. A note with an active run returns that run |
| `GET /api/organize-runs/:id` | `200 { runId, ...state }`, including progress or a separate Markdown draft, sources and source revision/staleness |
| `GET /api/organize-runs/:id/stream` | `200 text/event-stream` of `preview` and `end` events for the running run; `429` when the account already holds four open run streams |
| `POST /api/organize-runs/:id/cancel` | `200` terminal state, or `202` while cleanup is pending |
| `POST /api/organize-runs/:id/handoff` | `200` temporary draft and ETag; retries return the same draft without extending its lifetime. `409` when the run has no draft to deliver |
| `POST /api/organize-runs/:id/acknowledge` | Legacy. `200` terminal state, or `202` while cleanup is pending. `409` while the run is running |
| `GET /api/organize-work` | `200 { runs, drafts }`: owner-scoped active run handles and unexpired drafts for reconnect/reload |
| `GET /api/note-drafts/:id` | `200` draft and ETag, including stale/deleted source flags |
| `PUT /api/note-drafts/:id`, `{ title, content }` plus `If-Match` | `200` full draft and ETag, with expiry unchanged |
| `DELETE /api/note-drafts/:id`, empty body plus `If-Match` | `204` after discarding the temporary draft |
| `POST /api/note-drafts/:id/save`, `{ title, content }` plus `If-Match` | `201` separate permanent note and ETag |

Start returns `412` when the source changed since the supplied ETag and `409` while an unresolved draft or run blocks a new one. An owner can have at most three active runs. A start above that limit returns `429 RATE_LIMITED` with no `Retry-After` header. A run stays active while it is running, while its result waits for handoff and while cleanup is pending.

For a standalone request, Atlas checks for missing input before allocating a model session.
An explicit empty request returns `clarification`. A title or body alone opens an editable draft. Saving a draft with either field
blank returns `400 VALIDATION_ERROR` and leaves the temporary draft available for editing.
If checking the run times out, the status endpoint returns `504`. Retry the same GET with
the original run ID to avoid submitting a second request.

The browser hands off a completed result before editing it. Handoff records the temporary copy and cleanup intent in one transaction; cleanup failure cannot erase the copy and maintenance retries retirement. A source can have only one unresolved draft. Another Organize returns `409` until Save or Discard resolves it. A changed source is flagged stale; source deletion after handoff does not prevent saving the draft separately.

Save derives provenance from the server-owned draft, not client fields. A draft-ID/payload-hash/note-ID receipt makes concurrent and uncertain-response retries return one unchanged note. Reuse the exact Save payload after a lost response. Changed/deleted saved notes or a changed retry payload return `409`; stale temporary edits return `412`. Content-free receipts survive draft/source/note deletion until account erasure, like note creation receipts.

A lost start response can safely retry the same owned source revision or recover through `organize-work`. `cleanup_pending` must be polled instead of launching another run. The older `acknowledge` endpoint retires a completed result that has not been handed off, without saving it. The editor uses handoff. No raw eve handles, runtime URLs, credentials or accounting records enter these responses.

### Enhanced notes

Enhanced notes are the AI layer of a saved note ([proposal](proposals/enhanced-notes.md)). Publishing a run never writes the note itself; deleting the note deletes its versions.

| Request | Response |
| --- | --- |
| `POST /api/organize-runs/:id/enhance`, empty body | `200` the note's next Enhanced version and ETag; retries return the same version while it is retained, including after the run's metadata expires. `409` for a request run or a run with no result to deliver |
| `GET /api/notes/:id/enhanced` | `200 { current, versions }`: the current version (or `null`) with ETag, and retained versions newest first. `404` for a note the owner lacks |
| `GET /api/notes/:id/enhanced/versions/:version` | `200` one retained version; `?include=original` adds the run's input snapshot |
| `PUT /api/notes/:id/enhanced`, `{ content }` plus `If-Match` | `200` the edited current version with `editedAt` set. `412` when the ETag is not the current version's |

`GET /api/organize-runs/:id/stream` relays the text a running run writes before its structured
reply, in the same event format as the conversation stream with the run ID as `turnId`. It
returns `404` for a foreign or missing run. One account can hold four run streams open at once
on a server instance, counted apart from conversation streams; another returns
`429 RATE_LIMITED` until one ends. Instances do not share this count. It reads only the stored run, to check its owner
and whether it is still running, and unlike the read route never inspects the runtime,
advances, settles or cleans up the run. The text is a preview only: it is not stored, and the published version or draft replaces it. While
the stream is open the server rechecks at least once a second, also while the model writes
nothing, and again when the runtime stream ends early, that the run is still the owner's active
run; when it is not, an empty preview withdraws the text and the stream ends `closed`. A run
with nothing running ends `idle`. Clients keep polling the read route. If the model stops
after that text without its structured reply, the organizer reads the complete text as a draft
body without a proposed title, for either kind of run. The API decides when it settles the run:
a saved-note run keeps that draft, but a request run needs a title to become a note, so the API
fails it as `invalid_draft` and keeps the request text recoverable, as for other failed
requests. Text that is the reply itself written as a JSON object is read as that reply, and the
stream shows nothing while text can still become one. A JSON object the model leaves unfinished
fails as `invalid_draft`; a complete JSON object without the reply's fields stays a body.

A version is `stale` when the note's revision differs from `basedOnRevision`. A note keeps its last 10 versions. A publish drops a leading level 1 or 2 heading that repeats the note's title or the proposed title, since Enhanced is shown under the note's title; a heading that is the whole content is kept. Regenerating over a hand-edited version is allowed because the edited version stays in history; the client asks before doing it.
