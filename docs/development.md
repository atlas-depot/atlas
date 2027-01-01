# Development setup

Use Node `26.13.0` and pnpm `11.23.0`, pinned in `.node-version` and `package.json`. Select the runtime with your existing version manager. Routine setup and tests need no provider credentials or paid accounts.

## Tooling

From the repository root:

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm dev
```

One root install covers the web app, the API and the private organizer, because `pnpm-workspace.yaml` lists the root and `agents/organizer`. The isolated experiment in `experiments/eve-openrouter` has its own workspace and lockfile. Root lint ignores `experiments/**`, so `pnpm check` does not need it. Install it with `pnpm --dir experiments/eve-openrouter install --frozen-lockfile` only to run its own tests, including through the optional pre-push hook. Installing it does not make model calls. If Corepack is available, `corepack pnpm <command>` can use the pinned pnpm without changing global shims.

Use `pnpm install` only when intentionally changing dependencies and commit the resulting lockfile. Subsequent installs use `--frozen-lockfile`. Vite+ owns the toolchain; retain its matching Vite alias and Vitest overrides in `pnpm-workspace.yaml`.

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Frontend development server |
| `pnpm dev:api` | Node/Hono API with watch mode |
| `pnpm start:api` | Same API entrypoint without watch mode |
| `pnpm check` | Format, lint and type checks |
| `pnpm format:check` | Formatting check without rewriting files |
| `pnpm lint` | Lint with type-aware rules and full type checking |
| `pnpm typecheck` | Type checks only |
| `pnpm test` | Unit and integration tests |
| `pnpm coverage` | Tests with V8 coverage |
| `pnpm test:e2e` | Playwright against the built frontend with intercepted HTTP |
| `pnpm test:e2e:db` | Built production editor with real API and isolated PostgreSQL |
| `pnpm test:db` | Database tests against isolated local PostgreSQL |
| `pnpm db:migrate` | Apply committed migrations to `DATABASE_URL` |
| `pnpm build` | Frontend bundle in `dist/`, not an API build or deployment |
| `pnpm preview --host 127.0.0.1 --port 4177 --strictPort` | Serve the built frontend locally |

Static checks do not auto-fix files. Run `pnpm exec vp fmt` deliberately when formatting should change. Both TypeScript configs use strict mode; the Node config also includes `server/` and `shared/`.

## Local API

In a second terminal, from the repository root:

```sh
cp -n .env.example .env
pnpm dev:api
```

The development commands read root `.env`. `API_PORT` defaults to `3001` and accepts a decimal integer from 0 to 65535. Use a fixed nonzero port for development; `0` requests an ephemeral port for entrypoint tests. The backend binds to `127.0.0.1`. Invalid configuration fails startup without echoing environment values.

Vite proxies `/api` and `/api/...` to the backend without changing the path. Browser callers use relative URLs such as `fetch('/api/health')`. Health returns `200`; authenticated notes use the configured database, or return `503` when storage is unavailable. Health is process liveness, not database or provider readiness. The Node entrypoint runs TypeScript directly, without a separate transpiler.

For WorkOS Bearer authentication, set both `WORKOS_CLIENT_ID` and `WORKOS_ISSUER` to your development environment's values. The issuer must match exactly; do not infer it from the client ID. The SDK verifies signed user access tokens against WorkOS's client-specific JWKS. No API key is needed for verification. Omit both settings to keep private routes denied during scaffold work; partial or malformed configuration prevents startup. Invalid credentials return `401` with a Bearer challenge, while verification-service failures return `500`. Signature verification runs locally against the client JWKS fetched over HTTPS; a JWKS outage is a server failure. Revocation is not detected immediately and takes effect at token expiry.

For browser sign-in, also set `APP_ORIGIN`, `WORKOS_API_KEY` and `WORKOS_COOKIE_PASSWORD` (at least 32 characters). `APP_ORIGIN` is the exact origin opened in the browser, without a trailing slash; local development normally uses `http://localhost:5173`. HTTPS is required except for HTTP on `localhost`, `127.0.0.1` or `[::1]` during local development. Other HTTP origins fail startup. Add `APP_ORIGIN` plus `/api/auth/callback` to the redirect list for the matching WorkOS environment. A sign-in opened on another host (another deployment alias, for example) is sent once to `APP_ORIGIN` to start there, because the transaction cookie is host-only and the provider always returns to `APP_ORIGIN`. The host is read from `X-Forwarded-Host`, then from a non-loopback `Host`; a request with only a loopback `Host` starts in place. The restart carries `canonical=1`, and a request with that marker is never sent again, so a proxy that hides the browser's host cannot loop. The marker is not verified: a link that already carries it starts in place, and on another host that sign-in fails at the callback. Use separate WorkOS environments, redirect URIs and cookie passwords for local, staging and production. The API key and cookie password stay server-side and must never enter a `VITE_*` value, browser bundle, log or screenshot.

Use the **environment** client ID returned by `npx workos@latest whoami --json` (`environment.clientId`) as `WORKOS_CLIENT_ID`. The client ID shown under Applications is an application-level ID and can differ; in a live staging check the application ID produced `invalid_client` at the hosted AuthKit page. For the default hosted AuthKit domain, `WORKOS_ISSUER` is `https://api.workos.com/user_management/`, not the `*.authkit.app` OAuth issuer. Verify it against the access token `iss` claim when the environment or auth domain changes.

The public browser routes are `GET /api/auth/login`, `GET /api/auth/callback`, `GET /api/auth/session` and `POST /api/auth/logout`. Login uses hosted AuthKit with PKCE and a short-lived sealed transaction cookie. The callback validates state and expiry, exchanges the code, and stores only the WorkOS sealed session in an `HttpOnly`, `SameSite=Lax` session cookie. When `APP_ORIGIN` uses HTTPS the cookie is `__Host-atlas_session` with `Secure` and `Path=/`; on loopback HTTP it is `atlas_session`. The session route returns `{ user: { id, email, firstName, lastName } }`; names remain `null` when WorkOS has none. Logout clears the local cookie and redirects through WorkOS's session logout flow when the session can be authenticated. If the session is invalid or WorkOS is unreachable, logout still clears the local cookie and redirects to `APP_ORIGIN`. Expired browser sessions refresh once; terminal failures clear the cookie and return `401`, while retryable provider failures return `500` and preserve it.

Cookie-authenticated unsafe requests, including logout, require an exact `Origin` match with `APP_ORIGIN`; a missing or mismatched origin returns `403`. Bearer requests are exempt because they do not use ambient cookie identity, and an `Authorization` header never falls back to the cookie. Do not add credentialed cross-origin CORS for this same-origin application.

Deterministic tests use a synthetic provider and never call WorkOS. A separate live development-provider smoke must record Google and email/password sign-in, signup/email verification as configured, cancelled login, the provider recovery path, session refresh, logout and account switching. Do not record keys, cookies or passwords. Recorded Staging results are in the [evidence log](process/evidence-log.md#2026-10-28-workos-staging-smoke).

When a notes, draft or Organize route turns a storage error into `503`, it writes one JSON line to stderr with event `storage_failure`, the method, the route template and the driver error's name, code and message (at most 200 characters). It never logs request bodies, headers, cookies or note content.

For concurrent worktrees, set different `API_PORT` values and frontend ports, for example `pnpm dev --host 127.0.0.1 --port 5177 --strictPort`. Stop both processes with Ctrl-C. Production routing is separate configuration.

## Note schema and migrations

The Drizzle PostgreSQL schema lives in `server/db/schema.ts`. Generate a migration after changing it with `pnpm db:generate --name=describe-change`. Generation needs no database credentials and does not apply SQL. Commit the generated SQL, snapshot and journal under `drizzle/` together with the schema. Review the SQL before applying it; never rewrite an applied migration.

Notes store a verified WorkOS owner ID, JSONB content, timestamps and a positive internal revision counter. Content is either an existing Markdown string or `{ format: "blocknote", schemaVersion: 1, blocks: [...] }`. `shared/document.ts` validates supported blocks, unique IDs, links and document bounds. Media/upload blocks are not enabled. `shared/notes.ts` owns the surrounding note contract. Owner/revision enforcement lives in the note operations; the authenticated `/api/notes` routes use these operations directly.

The JSONB migration wraps existing text with `to_jsonb`, preserving the original Markdown exactly. Reads do not parse or rewrite it. Rich editing uses BlockNote with Base UI, and every legacy Markdown note opens in it. Merely opening a note never converts its stored content; the first saved edit stores BlockNote JSON. Deploy the API and frontend together with this migration: older frontend bundles cannot read block documents, and the older API expects a text column. Do not roll back by converting JSON documents to Markdown without reviewing possible data loss.

The HTTP note contract, including creation idempotency, ETags and status codes, is in the [API contract](api.md#notes). Creation receipts hold the key, a payload hash and the note ID, but no note text. They have no automatic expiry and stay after note deletion. A future account-erasure operation must remove them with that account's notes.

Set server-only `DATABASE_URL` in your ignored `.env` to your isolated development PostgreSQL database, then run `pnpm db:migrate`. This applies pending committed migrations and closes its connection pool on success or failure. Re-running it leaves already recorded migrations alone; it does not reset data. Migration failures exit nonzero without printing driver errors or connection details. The API starts without a database setting when Organize is disabled; note requests then return `503`. A configured invalid database URL fails startup. Migrations are never applied on API startup.

The `pg` driver connects through Drizzle using a pool of at most five connections and a 15-second timeout for connecting or waiting for an available client. This leaves room for a cold compute to resume. Idle connections still expire after 10 seconds. The pool does not replay queries after a timeout. Use a pooled Neon URL for application traffic and a direct URL with `sslmode=verify-full` for migration commands, supplied through the same `DATABASE_URL` setting. The same driver can use an isolated local PostgreSQL database for credential-free verification. The connection owner must call `close()` when finished. The organizer backend owns a separate two-connection pool with a five-second row-lock timeout so slow runtime transport cannot consume the normal note API pool. Its caller closes the backend on shutdown. Efe's account is the designated staging migration operator, including an agent acting through that account. Only that operator applies reviewed migrations to staging, one run at a time. The migration command takes an advisory lock on a dedicated direct connection and checks the applied timestamps and hashes before running Drizzle. Do not run it through a transaction pooler.

### FIP Next compatibility

Keep the original migration records. Stop writers and back up the target before upgrading. Test on a disposable copy first.

- Fresh databases and existing main databases use `pnpm db:migrate`. The main journal stays unchanged through 0022. Migration 0023 backfills note history from current notes and retained enhancements. Migration 0024 adds chat draft storage.
- Only an exact FIP Next history through its own 0024 can use `pnpm db:migrate --from-fip-next`. It already has edits, history, drafts and lookup indexes. The bridge applies only the missing embedding reuse SQL in one transaction and appends its hash at the canonical 0024 timestamp. Both histories then run 0025, which checks passage references at commit so deleting an indexed note works in either cascade order. Later runs use the regular command. Unknown and partial divergent histories are rejected.
- Before resuming writes, switch all readers and workers together. The legacy Next reader cannot read newly published hash-backed vectors. After new writes, recover with a compatible build or restore a verified backup to a separate target and reconcile newer writes. Do not remove journal rows or revert just the reader.

For synthetic development data, set `DATABASE_URL` in your ignored `.env` to your own isolated local database or Neon development branch, then run:

```sh
NODE_ENV=development pnpm db:init
# Later, add missing sample rows without applying migrations:
NODE_ENV=development pnpm db:seed
```

`db:init` applies the committed migrations and then inserts two sample notes belonging to the fictional owners `synthetic-seed-alex` and `synthetic-seed-sam`. It initializes an existing empty database; it does not create a PostgreSQL database or Neon branch. These owners are not real WorkOS accounts, so their notes do not automatically appear after browser sign-in. Fixtures use fixed UUIDs and UTC timestamps. Reruns skip an existing fixture UUID without changing its content, owner, timestamps or revision, and leave unrelated notes alone. Both samples are inserted in one SQL statement; neither command truncates, resets or deletes data. If seeding fails after migrations succeed, the migrations remain applied and setup can be retried.

Setup uses the same `DATABASE_URL` as note operations and migrations. Both commands require an explicit `NODE_ENV=development`; missing, test, staging and production modes are rejected before opening a database connection. The examples use POSIX shell syntax; in PowerShell, set `$env:NODE_ENV = "development"` for the command and remove it afterward. This opt-in does not prove a remote URL points to development: select your development branch explicitly and never configure staging/production as the setup target. Use `db:migrate` alone from the designated runner for staging. Setup closes its pool and exits nonzero with a sanitized message on failure.

`server/db/notes.ts` provides Hono-independent note operations. Pass the verified server user ID separately from the note payload. Reads and writes always scope by owner; inaccessible and missing notes have the same result. Update/delete lock the owned row inside a transaction before checking the expected revision. Updates replace title/content, set the database server's edit timestamp and increment the internal revision. The returned public note excludes ownership/revision fields; single-note operations carry revision separately for the opaque ETag used by the authenticated `/api/notes` routes. Database errors propagate to those routes, which sanitize them at the public boundary.

Run real-storage tests separately from the credential-free root suite:

```sh
TEST_DATABASE_URL=postgresql://USER@127.0.0.1:55468/postgres pnpm test:db
```

Use an isolated local PostgreSQL server with pgvector installed and a test role with database creation and extension permission. CI uses `pgvector/pgvector:0.8.7-pg17`; the committed migration enables `vector` in each test database. The suite requires a loopback host, creates a randomly named database and a second database with the `_setup` suffix, replays committed migrations and drops only those generated databases after closing their pools. Connection URLs require an explicit host and database path; query parameters that override host, hostaddr, port, database or dbname are rejected before connecting. The suite never reads the developer's root `DATABASE_URL` or `.env`; it passes the generated disposable database URL as `DATABASE_URL` to setup subprocesses. Tests cover persistence across connections and application processes, owner isolation, stale writes/deletes, concurrent writes, validation, missing notes, storage failure and repeatable setup/seed. Identity is synthetic; these tests do not verify WorkOS or Neon access. Database tests have a 90-second test timeout for the sequential setup subprocesses and 30-second hook timeouts.

Drizzle Kit uses esbuild's packaged platform executable. `allowBuilds.esbuild: false` disables its dependency install scripts; migration generation must continue to work after a frozen install.

### Conversation migration cutover

Migration `0008_conversation-records` adds conversation storage and independent cleanup intents.
Use the same short write pause described below: drain old writers, apply the migration, and
reopen only on the new API. An older API can delete notes without redacting conversation
excerpts, so do not leave old note-delete entry points available once conversations are enabled.
Rolling back the API requires keeping note mutations and conversation operations disabled.
Migration `0009_conversation-delivery` adds runtime delivery receipts, the steering marker
and the per-owner send window. It only adds nullable or defaulted columns and one table, so
it needs no write pause. Deploy the API and the private runtime together: the runtime now
expects the service usernames `api` and `chat` instead of `atlas-api`, and an API from before
this change cannot reach it. The new API also cannot read or retire Organize runs pinned to
a runtime from before this change. Before the cutover, stop starting Organize runs and let
running ones finish or cancel them, then wait for the maintenance sweep to report no pending
cleanup. Runs left behind stay unreadable until their sessions expire on their own. Answers run only when the organizer settings are present, and
unattended continuation and session cleanup need `ORGANIZER_MAINTENANCE_ENABLED=true`.

### Conversation-context migration cutover

`0010_conversation-context` adds separate summary/context records and source-provenance metadata.
Legacy answers default to unknown provenance; a follow-up leaves them out of model context
instead of assuming their citations contain every source the model saw. No historical UI messages are rewritten.

Stop and drain old conversation/model writers before applying the additive migration. Switch the
API and private runtime together: the new API uses the additional `context` service principal,
and old note-delete routes do not invalidate derived context. Keep those old routes disabled.
Do not roll back to older writers with chat enabled. Apply migrations only through the existing
authorized environment/operator procedure; local tests do not apply anything to staging.

### Public-research migration cutover

`0011_conversation-public-research` adds the owner-bound research request table, makes the
citation note ID nullable for web sources, and adds a source-identity check for `kind: "web"`
records. It is additive for note-only data, but online and old writers must not overlap while
chat research is enabled.

Stop accepting new chat answers and let running turns finish or cancel them before applying the
migration. Deploy the API and the private runtime together: the new API writes and reads web
citations and settles research requests, while an older API cannot parse a `kind: "web"` citation
and will fail messages that contain one. Existing note-only citations remain readable. Do not roll
back to an older API while any conversation contains a web citation, and do not leave an older API
handling approvals or denials: it cannot clear a pending research payload on denial, expiry or
cancellation. To roll back, stop chat research first, make every research request terminal, and
confirm no chat runtime has an in-flight provider call, then keep the migrated schema. Apply
migrations only through the existing authorized environment/operator procedure; local tests do not
apply anything to staging.

### Claim citation migration cutover

`0013_claim-citations` adds a nullable mapping to conversation messages and leaves existing
history intact. Stop accepting new chat work on all old API entry points, including retries and
regeneration. Let active and queued work drain, or cancel active turns and keep their queues
paused. Keep old dispatch blocked during the switch, including dispatch triggered by reads and
maintenance. Apply the migration, then deploy the API, web app and private runtime together.
The new API rejects old result formats. Older frontend bundles reject new history responses
that carry claim mappings.

### Note-index migration cutover

`0006_note-index` requires a write-paused cutover. Its backfill runs once. Older writers do not create or refresh index intents, and maintenance cannot recover missing or outdated intents. Overlapping old and new writers are unsupported.

1. Block note mutations at every old API entry point, including direct deployment URLs and AI-draft Save. Stop other writers to this database, including development scripts. Drain in-flight writes and transactions before running the migration. Hiding the UI or moving an alias alone is insufficient.
2. The designated migration operator applies the reviewed migration with `pnpm db:migrate`. Keep writes blocked if migration or verification fails.
3. Deploy the intent-aware API and matching private indexing runtime. Enable maintenance only on the deployment responsible for this database. Verify a synthetic create and edit publish their current revisions, and deletion removes derived data, before reopening normal writes.
4. Resume writes only through the new API. Old URLs must remain unable to write. Retained private runtimes may finish their pinned runs, but this does not permit old note-writing API instances to resume.

Rolling back to an older API requires keeping writes blocked. If a legacy write slipped through after backfill, stop the affected writers and review a data repair before reopening. Re-running the recorded migration does not repair those intents. This is an operator procedure, not an automatically enforced deployment gate.

### Single-copy passage vectors (0021)

1. Schedule a maintenance window for constraint validation on populated `note_passages`. Pause writes and new dispatch, including scheduled repair. Drain old index publishers and sessions pinned to prior search runtimes. Apply `0021_note-embedding-reuse` with the reviewed migration command. No backfill or model request is needed.
2. Upgrade **all readers first** (Hono, private eve search tools and any direct deployment URLs). Keep publishing paused. Verify that legacy inline vectors still rank correctly. Older readers cannot interpret reference-only passages. If deploying one combined build, keep traffic and maintenance gated until every reader has switched.
3. Enable only the new publisher. Check a synthetic note, change one paragraph, verify the latest source positions and then delete it. Resume traffic and maintenance. After any reference-only publication, keep dual readers on rollback and pause publishing until a compatible worker is available. Never mix old and new publishers.

Each note keeps only its last successful set of distinct vectors and SHA-256 hashes of exact passage input plus profile and provider. Editing immediately invalidates searchable passages. The previous vector set survives failed attempts until replacement or note deletion. No former text or source locations are stored in that set. A legacy note's first reindex is cold. Subsequent publications refresh source locations even if no new embedding was needed.

### Note indexing

Note creation, edits, AI draft Save and development seed insertion persist an indexing intent in the same transaction. Successful API writes wake the existing private organizer runtime without waiting for embeddings. Wake failures do not fail Save. The enabled maintenance schedule recovers committed work after a process exit or dispatch outage. Source edits immediately delete old derived passages and reset the intent. Source deletion cascades to both index and intent.

`shared/embedding.ts` owns the selected Qwen3 8B / 1536-dimensional encoding profile, including the #66 projection version and evaluated query instruction. Publication checks live ownership, revision, profile and the bound claim/run under the note lock, then commits every passage and intent acknowledgement atomically. Incomplete projections are rejected. The adapter validates model identity, response ordering and finite float32 vectors before publication. Retrieval must use this same profile and enforce current ownership/revision.

`GET /api/notes/:id/index` returns the authenticated owner's current version and `pending`, `processing`, `ready` (with passage count) or `failed` (sanitized code and nullable `retryAt`). There is no public retry endpoint. Transient failures retry automatically with exponential full jitter capped at 15 minutes, then every one to two hours after six failed attempts. Unsupported content remains failed until an edit. With `ORGANIZER_MAINTENANCE_ENABLED=true`, a failed index starts bounded Workflow recovery. The hourly schedule catches missed dispatches and crashes. Both API and runtime need the reviewed migrations, database access and existing private service configuration. Applying migrations alone does not run indexing.

Claims fence duplicate runs before provider work. Recovery inspects known runs at their recorded runtime URL, never treating an unknown status as terminal. Unbound starts have a two-minute allocation grace before recovery. Only content-free identities and outcomes cross Workflow step boundaries. A crash after a provider response can still repeat a billed call, but cannot publish duplicate or stale entries. Profile changes require deliberate reindexing, not automatic model substitution. Local tests use isolated PostgreSQL/pgvector and synthetic provider responses, not live user notes or provider acceptance.

Live Neon development verification and the branch inventory from 2026-11-01 are in the [evidence log](process/evidence-log.md#2026-11-01-neon-development-verification).

### Organizer run persistence

The `organize_runs` migration adds owner-bound transient run records alongside notes. Apply it with the normal reviewed migration command. A partial unique index coalesces active work for one owner/note, including pending cleanup. The note relation deliberately does not cascade-delete cleanup references. Handoff commits a separate temporary draft and cleanup intent together before remote retirement. Successful cleanup leaves an expiring content-free run tombstone. Temporary drafts expire 24 hours after handoff, independently of run metadata. The enabled maintenance sweep physically deletes expired draft content; API reads and writes reject it at expiration even before the next sweep.

Start either Figure 4 flow with `POST /api/organize-runs` and a UUID `Idempotency-Key`.
Send `{"kind":"request","text":"Create a note titled Review checklist: check the source links."}`
for standalone input. For an existing note, send `{"kind":"note","noteId":"…","instruction":"List the open questions."}`
and copy the `Atlas-Revision` header from the note's GET response into `If-Match`, including
the quotation marks (use the strong `ETag` if `Atlas-Revision` is absent). The instruction is optional. Reuse the same key and payload
if the response is lost. Changing the payload or bound revision under that key returns 409.

`GET /api/organize-work?include=requests` includes standalone work. After failed standalone
generation, `GET /api/organize-requests` lists the owner's recoverable run IDs and expiry times.
`GET /api/organize-requests/:id` returns the exact text for 24 hours after failure.
An intentional new generation uses a fresh key. Starting a run or recovering input creates no note.

The owner can inspect `GET /api/note-drafts/:id?include=original` before Save and
`GET /api/notes/:id?include=original` afterward. Standalone originals contain the request text.
Saved-note originals contain the submitted revision, title, rich content and any instruction.
The saved copy survives later edits or deletion of its source and disappears with the new note.
Legacy records can omit provenance fields. The notes client uses `Prefer: include="request-origin"`
to distinguish notes generated from standalone requests in library results.

`pnpm test:db` also exercises run recovery, concurrency, source revision/deletion races and cleanup using separate pools and Node processes. Runtime transport is mocked in database tests. See the [organizer](../agents/organizer/README.md) for the eve/Vercel build, private service and explicitly enabled maintenance settings. Organize HTTP routes use the existing authentication middleware; note CRUD uses the same authenticated API boundary. Database tests inject synthetic authentication and mock runtime transport, so they do not establish live WorkOS or model behavior.

### Organizer configuration

Configure `DATABASE_URL`, `ORGANIZER_RUNTIME_URL` (an immutable private deployment URL) and `ORGANIZER_SERVICE_TOKEN` on the Hono API. The root install already includes the organizer workspace package. Partial settings fail startup; with no organizer settings, authenticated Organize requests return `503`. The token and optional `ORGANIZER_DEPLOYMENT_PROTECTION_SECRET` stay server-only. `ORGANIZER_RESULT_RETENTION_MS` defaults to 900000 for undelivered results, independently of the 48-hour content-free accounting retention.

Routes, status codes and draft rules are in the [API contract](api.md#organize).

## Tests and coverage

Import test APIs from `vite-plus/test`. The existing runner discovers tests under `src/`, `scripts/`, `server/` and `shared/`, with `passWithNoTests: false`. Do not add another Vitest installation. A no-tests run is not passing evidence.

Coverage includes those source directories and excludes tests, declarations, configuration, generated output, `e2e/` and `experiments/`. It prints file-level coverage and writes totals to `coverage/summary.txt`. Percentages are informational, with no threshold; assert behavior rather than aiming only to execute lines.

Test session injection does not prove WorkOS sign-in or database isolation. Keep mocked provider checks separate from live verification, and run paid model tests only with an explicit budget. See [atlas-test](../.agents/skills/atlas-test/SKILL.md) for boundary selection and regression checks.

Live WorkOS Staging smoke results and the Staging configuration from 2026-10-28 are in the [evidence log](process/evidence-log.md#2026-10-28-workos-staging-smoke).

### Browser regression

Locally, install Chromium once with `pnpm exec playwright install chromium`. CI does not download a browser: the browser and database browser jobs set `PLAYWRIGHT_CHANNEL=chrome` and use the Google Chrome preinstalled on the Ubuntu runner. Playwright builds both the demo and normal production frontend. The demo is served on `127.0.0.1:4177`; the production build is stored under `.cache/production-build` and served on `127.0.0.1:4178`. Neither reuses an existing server. Occupied ports fail the run. The intercepted suite runs fully parallel. In CI it is split into six shards that run as parallel jobs, each with three workers; it retries a failed test once and fails the run when a test passes only on retry. Run browser suites sequentially within a worktree because they build bundles and bind local ports. CI retains before/after screenshots and failure traces. For visible UI changes, also verify mobile width, desktop and keyboard behavior.

### Performance harness

`pnpm test:perf` runs the local note open/save and initial-workspace load measurement. It is intentionally outside CI because it seeds 10 load users plus one untouched initial-view user with 1,000 notes each, launches 10 concurrent browser contexts and needs a loopback database. Build the production bundle first with `VITE_NOTES_DEMO=false pnpm build`, then run it with `TEST_DATABASE_URL=postgresql://USER@127.0.0.1:55468/postgres pnpm test:perf`. The harness creates and drops a random database, uses synthetic sessions, and writes its JSON result under `test-results/perf/`.

The defaults measure 20 open/save cycles per load user after two warm-up cycles, followed by 40 cold-cache and 40 warm-cache initial loads at 10 Mbps. `PERF_USERS`, `PERF_NOTES`, `PERF_ITERATIONS`, `PERF_WARMUP`, `PERF_COLD`, `PERF_WARM`, `PERF_PORT` and `PERF_RESULT` override the run; `PERF_USERS` needs at least two users so the cross-account check has another account, and `PERF_NOTES` at least two notes so each measured open switches notes. The harness times an open from the note click to the title and owner-content assertions, and a save from `ControlOrMeta+S` to a successful read-back; `saveUi` keeps the `Saved`-status timing. The run fails when an operation errors, a sample is missing or an unexpected same-origin HTTP or network failure is recorded, after it writes the result file; latency above a target is reported as `passed: false` but does not fail the run. It is client-observed local evidence: synthetic authentication, one host running all browser contexts, zero-RTT throttling and a synthetic note size are not hosted staging or WorkOS evidence.

### Notes editor development preview

The notes workspace composes shadcn components built on Base UI, generated with the official shadcn 4.23.0 CLI using the Base Nova preset. `components.json` records the source configuration; `src/components/ui/` contains generated components. Tailwind integrates through the existing Vite+ configuration. System fonts and the preset's neutral styles are used, with Efe Mono for code. Editor controls use Phosphor icons and Base UI primitives. Radix Themes is removed. Chat answers and read-only Markdown views keep pinned react-markdown 10.1.0 and remark-gfm 4.0.1, following the [renderer security guidance](https://github.com/remarkjs/react-markdown#security) and [GFM plugin guidance](https://github.com/remarkjs/remark-gfm). Raw HTML is skipped, safe URL defaults remain enabled, and images are omitted to prevent unsolicited remote image requests.

The reusable BlockNote surface keeps persistence in its host screen. Code blocks use Catppuccin Mocha and the full Shiki language catalog, with grammar modules loaded on demand. The searchable language picker preserves unknown labels. Unlabelled pasted code is guessed locally with Highlight.js's common-language heuristics; uncertain snippets remain plain text, and a manual choice always wins. Explicit pasted Markdown code labels and saved documents are not reclassified. The source note and AI draft share these controls, but Save remains separate for each artifact. Generated Markdown is imported to block JSON on open only when its supported syntax tree survives the round trip, allowing harmless list-marker and emphasis spelling changes. Any other draft opens like a legacy note and stays a string until edited. `src/notes/legacy-markdown.ts` converts legacy Markdown one top-level remark node at a time with BlockNote's parser. Raw HTML and comments, images, titled links, links the note schema rejects and indented code pass through as their exact source text, which BlockNote would otherwise drop, and each top-level block keeps its UTF-16 source range so cited passages still highlight. Remote images are never loaded.

Run `pnpm dev` for synthetic HTTP responses stored only in tab memory. Saves are explicit (Save or Ctrl/Cmd+S); reload resets the examples. The screen labels this limitation. `?notesExample=empty`, `load-failure`, `read-failure`, `save-failure`, `slow-save`, `conflict`, `unavailable`, `unauthenticated`, `expired-save`, `forbidden-save`, `missing-read`, `missing-save`, `delete-failure` and `delete-conflict` provide development/test states. The older source-link example remains at `?example=briefing` only to preserve its existing regression while replacing the main product surface.

A normal production build excludes the fixtures and uses the same editor with the same-origin HTTP client. `NotesStore` in `src/notes/notes-store.ts` matches #45/#56: `list()`, `read(id)`, `create(CreateNote, key)`, `update(id, UpdateNote, etag)` and `delete(id, etag)`. The list response has no note content, so opening always reads the individual-note endpoint for content and ETag. The client validates JSON with shared Zod schemas, retains the exact response ETag on read/create/update and sends it as If-Match on PUT and DELETE. New notes have no invented client-side server ID. Delete requires an explicit confirmation naming the note; a dirty draft adds a warning that local changes will also be discarded. A successful 204 removes only that list entry and selects the next note, the previous note, or the last-note empty state. A 404 removes the stale entry but keeps the draft, with Refresh and Keep as new note as the available recovery. A 412 keeps the note, preserves the draft, disables deletion, and requires Compare latest and adoption before a new confirmation. An unconfirmed delete keeps the draft, does not claim the note still exists, and disables deletion and saving until list reconciliation succeeds. A refresh that omits the saved note switches to the missing-note recovery while keeping the draft. The production shell checks `GET /api/auth/session` before mounting the editor, shows the sign-in route on 401, and revalidates when the window regains focus. A changed user ID or a terminal session 401 detected by the shell replaces the workspace and clears its in-memory notes, pending reads and editor state. User-initiated sign out posts to `/api/auth/logout` as a full navigation and keeps the existing dirty beforeunload guard; the demo shell remains independent of authentication.

Create requires a UUID `Idempotency-Key` scoped to the authenticated account. The client retains one key and the exact submitted snapshot through an uncertain outcome. Retries recover the original POST before saving newer edits with PUT and the returned ETag. Acknowledging creation retains its identity if the subsequent PUT fails. Authenticated editing stores an unconfirmed draft, its base ETag, and any pending creation key and payload in account-scoped browser storage. The recovery copy can survive sign-out, account replacement or a reload. The app reads it only after it verifies the owning account. Recovery entries have no time-based expiry. They are removed after a confirmed save, explicit discard or removal of the browser site data. Leaving warns when the current changes could not be persisted on the device.

The #51 contract returns 201 with the same note and ETag for an unchanged matching replay. A changed payload, edited note or deleted note returns 409 `CONFLICT`; the editor preserves text, blocks blind retry and offers list inspection. It does not invent another key to bypass that conflict. Server metadata lasts for the account lifetime without retaining a content copy. The real API browser suite commits a POST, loses its response, retries the same key/snapshot, and verifies one persisted note plus recovery of newer local edits. Intercepted browser tests exercise the client sequence only and do not establish API or database idempotency.

Server ownership enforcement remains mandatory; production note endpoints enforce ownership through the verified session and persistence layer.

Requests time out after 30 seconds, abort the transport and ignore late responses, including stalled response bodies. Failures preserve local text. A 412 conflict leaves the original ETag intact and blocks blind save or delete resubmission. Retrying a failed note selection uses the same unsaved-change confirmation as the sidebar; a comparison retry remains read-only and never replaces the draft. Editing after a read failure also shows the unsaved status without hiding the retry action. Compare latest reads the current server version without replacing edits; adopting it requires explicit discard confirmation. Successful saves advance the server ID/ETag while newer edits typed during the request remain unsaved.

The editor distinguishes 401, 403, 404, 412, 501 and transport/server failures. A 501 is a neutral unavailable state without a retry loop. A 401 clears the list, saved identity and comparison, blocks writes and offers the existing sign-in route; current unsaved text stays visible for copying before full-page sign-in navigation. A 401 from a list refresh also takes priority over a stale read failure, so writes stay blocked and the sign-in link remains available. A 404 removes the missing list entry and offers a list refresh that preserves local text. When the missing identity belongs to the current draft, Keep as new note explicitly removes its server identity before a separate Save. A failed read of another note leaves the current draft unchanged and allows another selection. The accepted API uses 404 for absent or inaccessible notes and 403 for rejected request-origin checks. The UI does not interpret a 403 as proof of note ownership: it describes a blocked request. A failed read leaves navigation and the current draft available; a forbidden write blocks further writes until request access is restored and the page is reloaded. The write block survives note selection and local New note transitions, while reads and navigation remain available with dirty-input confirmation. A forbidden list has its own loading-access message. The production session shell replaces the whole workspace when the verified user ID changes, and a missing browser session never requests notes. These client states do not replace backend ownership checks.

Authenticated edits debounce for 650 ms before an eligible write. Untouched blank notes do not autosave. Ctrl/Cmd+S can flush an edit immediately. The in-memory development fixture still exposes Save to exercise its explicit-write scenarios. During a save the status distinguishes the submitted snapshot from newer unsaved edits. Delete confirmation warns when the same action would discard local changes. Pure state tests cover these rules and failure classification. Browser cases cover recovery and the real production bundle with session and notes HTTP intercepted by Playwright, not a live database or provider. They also cover conditional delete, 401/412 and missing or unconfirmed delete recovery, list reconciliation of a committed but unconfirmed delete, sign-out at mobile width with the dirty guard, account replacement with a pending previous-account read, and the last-note empty state with focus returned to Capture or ask. Production asset checks guard against shipping synthetic note data.

Primary controls and discard-dialog actions have at least 44px touch targets. Input text stays at 16px or larger and the sidebar starts at 1024px. Responsive checks cover 1440, 1280, 1024, 768, 767, 375 and 320px; rendered Markdown headings remain below the app heading's type scale.

Playwright explicitly enables `VITE_NOTES_DEMO=true` for its own build. The fixtures implement POST creation, individual GET with ETag, conditional PUT and DELETE with 412/428/400 errors, and 204 deletion using the same validating client as production. Tests cover list/open recovery, create versus update, successive ETags, conflicts/comparison, delete confirmation and selection, literal Markdown, safe rendering, explicit saves, save failure/retry, edits during save, dirty navigation, beforeunload, desktop and a 375px mobile viewport. The production project intercepts both `/api/auth/session` and notes HTTP; it covers the signed-out gate, mobile sign-out with the dirty beforeunload guard, account replacement with a pending previous-account read, conditional DELETE, 401/stale/missing/unconfirmed deletes, list reconciliation after an unconfirmed delete, and the last-note empty state. CI uploads one `playwright-evidence-<shard>` artifact per shard with before/after screenshots and failure traces from `test-results/`. This is simulated HTTP/storage and synthetic session data, not live API, database or provider evidence.

For the real persistence boundary, run `TEST_DATABASE_URL=postgresql://USER@127.0.0.1:55468/postgres pnpm test:e2e:db`. This separate suite requires a loopback database, builds the normal production UI, serves it with the actual Hono routes on `127.0.0.1:4185`, and drops its randomly named database after the run. Only authentication is synthetic. `e2e/notes-api.spec.ts` covers editor round trips, source opening, saved conversations and a legacy Markdown note that stays a string until its first saved edit; `e2e/notes-organize-api.spec.ts` covers organizer handoff. CI runs this suite in the database browser job, one spec file per shard, and uploads `playwright-api-evidence-<shard>`; it does not verify WorkOS or hosted Neon access.

If the managed Chromium download is unavailable locally, set `PLAYWRIGHT_CHANNEL=msedge` or `chrome` to test an already-installed browser, then run `pnpm test:e2e`. Leave the variable unset locally for the default Playwright Chromium; CI sets it to `chrome`. The browser channel is a verification choice, not a change to the supported product browsers.


### Optional pre-push hook

Enable the repository hook with `git config --local core.hooksPath .githooks`. This replaces any existing hook path in the clone; integrate it manually if another hook manager is in use. Disable it with `git config --local --unset core.hooksPath`.

The hook runs `pnpm check`, the isolated experiment tests, the full `pnpm test` suite and `pnpm build`. It does not install dependencies or run coverage, database or browser tests. It needs both the root install and the experiment install.

## Code conventions

- Use strict TypeScript, named exports and explicit dependencies. Name collection routes with plural resources, such as `/api/notes`.
- Keep shared request authentication separate from resource authorization. Authenticate once at the protected boundary, then scope every resource operation to that identity.
- Keep field contracts in Zod schemas. TSDoc explains semantic decisions that types cannot express; avoid duplicate prose, numbered-issue comments and wrappers without a consumer.
- Test observable behavior at the smallest useful boundary with independent expected results. Inspect other callers before changing a shared function.
- Keep UI states accessible and distinguish unsaved, loading, empty and failed operations. Preserve user input when saving fails.

References: [Google review guidance](https://google.github.io/eng-practices/review/reviewer/looking-for.html), [The Practical Test Pyramid](https://martinfowler.com/articles/practical-test-pyramid.html), [Testing Library principles](https://testing-library.com/docs/guiding-principles/).

## Environments and secrets

| Environment | Data and access |
| --- | --- |
| Local | Synthetic data and mocks; isolated remote Neon branch per developer when provisioned |
| PR preview | Test data and credentials, no production access |
| Staging | Shared integration database with reviewed migrations |
| Production | Separate real-user data and credentials |

Preview URLs do not isolate databases. Neon branches isolate data and resets, not migration conflicts. Keep scheduled actions and connector subscriptions off in previews unless enabled for a specific test. Match versions and migrations without copying production data.

Commit only safe `.env.example` values and validate consumed settings at startup. Real env files stay ignored. Server credentials must never enter `VITE_*`, frontend configuration, logs or browser imports. User OAuth tokens belong in protected provider storage, not a shared `.env`.

Vercel environment variables are the selected hosting approach. Project linkage, access and any seat charges still need verification. Track model, sandbox, storage and connector costs together; credits are finite and a token cap does not cap the whole product bill.

## CI and deployment status

CI runs on pull requests and pushes to `main`. Required `verify` aggregates all seven jobs: format, lint and typecheck, build, database regression, database browser regression, coverage and browser regression. The two database jobs run in parallel. Each provisions its own ephemeral PostgreSQL 17 service with pgvector 0.8.7, waits for readiness and uses a dynamically assigned loopback port: the database job runs `test:db` and the database browser job runs `test:e2e:db` as two shards, one spec file each. Tests create clean databases and replay versioned migrations before exercising note operations and setup/seed. The service uses synthetic CI-only credentials; no Neon, staging or production secrets are supplied. A ten-minute timeout bounds each job, and GitHub disposes of the service after the job. This workflow configuration requires a real Actions run before reporting remote success.

Coverage runs the full root suite and publishes its summary, with no percentage threshold. The browser job runs the intercepted Playwright suite as six parallel shards, all of which must pass; real API browser regressions run in the database browser job. Coverage and browser jobs also have ten-minute timeouts. The lint job installs the isolated experiment and runs its mocked budget-guard tests without credentials. CI uses `.node-version`. The shared setup action caches the Node.js runtime that Vite+ installs, keyed on `.node-version`, so jobs do not download it again on a hit; the Vite+ installer and `vp install --frozen-lockfile` still run in every job.

Feature previews and `main` production remain the deployment direction. Git branches and passing CI do not configure Vercel linkage, routing or credentials. After an authorized deployment, verify the revision and affected live flow. Application rollback does not roll back the database. Follow [contributing](contributing.md) for PR evidence and merge authority.

## Shared staging

Use two protected Vercel projects in Frankfurt. Build both from the same Git revision.

- **Private organizer**: set the root directory to `agents/organizer`, enable access to workspace files outside the root, and use the normal hosted `eve build`. Use the private service setup in [the organizer README](../agents/organizer/README.md#build-and-verification). Enable event recovery and the hourly repair schedule only on the dedicated staging project's production target for its staging database. Set `CRON_SECRET` as a sensitive production environment variable on the organizer project so the scheduler can authenticate its requests.
- **Web and API**: set the root to the repository root and Node to 26. The root Vercel configuration serves the production Vite build and routes `/api/*` to Atlas's Hono application on the same origin. Leave `VITE_NOTES_DEMO` unset. Use the staging database URL and WorkOS browser credentials from [.env.example](../.env.example). Set `APP_ORIGIN` to the stable HTTPS staging origin, register its `/api/auth/callback` in WorkOS, and allow the origin as a logout return URL. Point `ORGANIZER_RUNTIME_URL` at the immutable protected organizer deployment, and set the matching `ORGANIZER_SERVICE_TOKEN` and `ORGANIZER_DEPLOYMENT_PROTECTION_SECRET` on the API.

After the authorized migration, verify that a team member can open the protected web URL, sign in, and reload the same account's data. Check the deployment revision and the private organizer's successful scheduled execution. A health response alone checks only API liveness.

## Notes increment acceptance

[#54](https://github.com/atlas-depot/atlas/issues/54) tracks acceptance of the connected notes and AI-draft flow. The acceptance matrix from 2026-11-05 is in the [evidence log](process/evidence-log.md#2026-11-05-notes-increment-acceptance-54).

References: [Vite+ local CLI](https://viteplus.dev/guide/local-cli), [Vite environment variables](https://vite.dev/guide/env-and-mode), [Vercel Git integration](https://vercel.com/docs/git), [Vercel env CLI](https://vercel.com/docs/cli/env).
