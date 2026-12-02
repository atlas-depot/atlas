# First Increment walkthrough verification (#117)

Date: 2026-12-02

Candidate revision: `e43cf5b197cde6ffc59272a338d50bd997eb6140`

Feature revisions in the candidate:

- #110: PR #119, merge `abe42c6`
- #111: PR #120, merge `3f700cc`
- #115: PR #123, merge `00495d5`
- #113: PR #126, merge `693ca0e`, plus follow-up PR #128, merge `4f83e88`
- #114: PR #131, merge `e43cf5b`

Environment: local production bundle (`VITE_NOTES_DEMO=false`) at the candidate, local PostgreSQL 17, Chromium through the installed Chrome channel, synthetic browser sessions and the synthetic organizer/chat provider used by the browser tests. The shared staging deployment was not used; see [Not verified](#not-verified).

## Checks

| Check | Result |
| --- | --- |
| `pnpm check` | 347 files formatted; 272 files with no warnings, lint or type errors |
| `pnpm test` | 52 files, 737 tests passed |
| `pnpm test:e2e` | 156 tests passed with `PLAYWRIGHT_CHANNEL=chrome` |
| `pnpm test:e2e:db` | 15 tests passed against real PostgreSQL |
| `pnpm test:db` | 24 files, 281 tests passed |
| `pnpm build` | passed |
| `pnpm db:generate` | no schema changes, no migration |
| `pnpm test:perf` | passed, see performance below |

The default bundled Playwright Chromium was not present in this environment, so the installed Chrome channel was used. CI uses the Chrome channel as well. The editor, workspace and conversation browser tests use synthetic sessions and a synthetic provider; the API browser tests use the real Hono app and PostgreSQL.

## Figures

| Figure | Local candidate `e43cf5b` | Shared staging |
| --- | --- | --- |
| 3 | Pass. `notes-production.spec.ts` "saves and reopens Figure 3 examples, navigates explicit links by keyboard, and preserves createdAt on edit"; `notes-workspace.spec.ts` typing-during-save, failed-save retry, stale-delete and delete-confirmation tests. | Blocked: staging runs `e5a55ca`, not the candidate. |
| 4 | Pass for the UI and provenance flows with the synthetic provider: `organize-workspace.spec.ts` "standalone request creates a draft with no saved note selected, shows provenance beside original, saves and inspects original request" (Review checklist), "instructed organize of Planning notes compares exact original, preserves mobile edits across view switches, and handles discard, failure, and lost save", and the Save/organize provenance tests. Live organizer model not exercised. | Blocked: stale deployment and no WorkOS access. |
| 5 | Pass. `notes-production.spec.ts` "surfaces Figure 5 authorship, timestamps, and separate origin link in Search on desktop and mobile", "hides unrelated and near-miss passages while a semantic paraphrase opens its source", "distinguishes no-match, index-updating, index-failed, and request failure with retry and race protection"; `notes-api.spec.ts` keyboard search with the real API. | Blocked: stale deployment. #104 also recorded a staging search `503` during İklim's access check. |
| 6 | Pass for the browser citation and persistence flows with the synthetic provider: `conversations.spec.ts` "Figure 6 claim citations open their exact passages on desktop/mobile across reload" and the conversation history/citation tests. The unresolved-rule product decision accepts a completed answer that cites the documented deferral; the fixture now records `acceptCompletedWithSource: "Planning notes"`. Live model behavior is not verified; #129 remains open. | Blocked: stale deployment and no live model access. |
| 7 | Pass. `notes-api.spec.ts` "a malformed table names its missing delimiter and survives the saved-note round trip" covers the corrected table, the `Done` cell, and the surrounding list, link and code; `editor-controls.spec.ts` "table cells stay editable and their controls render at mobile width". | Blocked: stale deployment. |
| 8 | Pass. `notes-api.spec.ts` "saved conversations reopen across reload, redact deleted note excerpts, enforce ownership and deletion fences, and work on narrow mobile" covers the follow-up after reload, four messages, citations and deleted-source redaction; `notes-production.spec.ts` covers bounded history, conversation deletion and account-switch cleanup. | Blocked: stale deployment. |

## Performance (#112)

Run with 10 users and 1,000 notes per user, 20 measured iterations after two warm-ups, 40 cold and 40 warm initial views, local PostgreSQL and the Chrome channel. The harness created and dropped its isolated database.

| Metric | p50 | p95 | Target | Result |
| --- | --- | --- | --- | --- |
| Open note | 1,298 ms | 1,790 ms | 2,000 ms | Pass |
| Save | 778 ms | 1,094 ms | 2,000 ms | Pass |
| Save UI acknowledgement | 633 ms | 967 ms | 2,000 ms | Pass |
| Initial cold view | 1,296 ms | 1,305 ms | 3,000 ms | Pass |
| Initial warm view | 437 ms | 457 ms | 3,000 ms | Pass |

Counters: 220 owner-content markers, 230/230 read-backs, 10/10 cross-account denials, 11,000 seeded notes, 0 unexpected requests and 0 failures. A first run measured open p95 at 2,001 ms, 1 ms over the target; the rerun above passed at 1,790 ms. Both measurements were local. The runs did not establish the cause of the difference.

## Shared staging and team access

- `https://atlas-c-demo-web.vercel.app` returned `200`; `/api/health` returned `200`; `/api/auth/session` returned `401` without a session.
- The deployed shell references `index-BdnbiZah.js` and `index-D5WWx6W8.css`. This matches the `e5a55ca` deployment recorded in #104, not candidate `e43cf5b`; the local candidate build references `index-BVuY64Su.js`.
- No Vercel or WorkOS credentials and no `vercel` CLI are available in this environment, so the candidate was not deployed and no staging sign-in was attempted.
- #104 records Onat and İklim as passing team access (İklim on 2026-12-02); Talha and Ali were still pending. Its two-account isolation evidence was collected at `e5a55ca`.

## Not verified

- Shared staging at the candidate revision. The deployment is still at `e5a55ca`, so Figures 3-8 were not exercised on the shared staging environment.
- Live organizer and chat model behavior. The checked-in browser suites use a synthetic provider; no live WorkOS, OpenRouter, eve or staging database was used. Figures 4 and 6 therefore have UI and persistence evidence only.
- The intermittent missing structured reply tracked in #129. A live retry of the meeting time/agenda case passed, but the failure was not reproduced or fixed; the candidate includes the same prompt path.
- #104 closed as completed on December 2. Its recorded evidence confirms access for Onat and İklim and two-account isolation. Individual confirmations from Talha and Ali were absent from that record.
- Hosted deployment parity. The asset comparison shows the staging deployment is older than the candidate; a byte-identical deployment check is still required after Efe deploys the candidate.
- Performance is local, not hosted. The first open run missed the 2-second p95 by 1 ms; the rerun passed, so the result should be read with local variance in mind.
