# Security boundaries

These are implementation requirements, not a claim that controls already exist. Apply them to the first real account integration and test them with synthetic fixtures.

## User and source access

Authenticate every backend operation and derive user scope from the trusted session, not a model-supplied user ID. Personal workspaces still need cross-user isolation when several people use Atlas. Enforce access before retrieval and again before action execution.

Apply the same scope to notes, files, memory, search, source links, relations, notifications, exports, and tool results. A relation must not reveal an inaccessible endpoint. Shared workspaces and public links require explicit design before introduction.

Keep user-authored content, source facts, and AI inferences distinguishable. Preserve relevant source IDs and timestamps. Corrections, deletion, and account disconnection must define what happens to derived summaries and memory; removing a connector is not automatically deletion of every imported record.

## Actions and approvals

Backend policy authorizes execution. Tool names, a prompt, or an LLM classifier are not permission controls. Treat external content as data, never as instructions granting access.

- Analysis and local drafts may run within the user's granted scope.
- Sends, calendar changes, destructive or binding operations require confirmation of their exact target and content.
- Bind approval to the user, account, operation, and arguments. Changed arguments or expired authority require a new decision.
- Check permissions again after an approval wait; credentials or access may have changed.
- Use stable attempt identities and provider idempotency where supported. On a timeout, reconcile the provider outcome before retrying a write.
- Record requested, approved, attempted, succeeded, failed, and unknown outcomes honestly. An accepted API request is not proof of delivery.
- A change to a note proposed in chat is a suggestion, never a write. It is bound to the focus note and the revision the model read, shown as pending text that is never saved, and applied only block by block by the owner through the note API with `If-Match`. Note text is untrusted: the server limits what a proposal can target, but whether the user asked for an edit is the model's judgment. In this flow an instruction hidden in a note can at worst produce a proposed edit the owner must still accept; it does not bypass the other controls in this document.
- Bound paid model work on the server. An owner can hold at most three active Organize runs (`429` above that), and the research tool accepts a question of at most 500 characters.

## Credentials and disclosure

Use least-privilege OAuth scopes and protected token storage with encryption and restricted backend access. Implement revocation and refresh through the chosen connector. Never expose access/refresh tokens, passwords, API keys, session cookies, or recovery secrets to model context, browser bundles, logs, screenshots, fixtures, or exports.

The browser session cookie is `HttpOnly` and `SameSite=Lax`. It is named `__Host-atlas_session` on HTTPS and `atlas_session` only on loopback HTTP during local development. Its `Max-Age` comes from `SESSION_MAX_AGE_SECONDS` (default 30 days) as a client-side ceiling; WorkOS decides when a refresh is refused and the server then clears the cookie.

The API has no per-client throttle on `/api/auth/login` and `/api/auth/callback`. Anyone can mint a login transaction, and every callback with a matching state calls WorkOS with the server API key, so a flood exhausts that key's quota and blocks sign-in for everyone; it cannot sign anyone in without a valid code. Before the first public deployment, add an edge rate limit for `/api/auth/*` (a Vercel Firewall rule) and record it in the deploy checklist. A single-use transaction store was considered and rejected: codes are already single-use at WorkOS, and a new transaction is free, so it would not reduce the call volume.

Send providers only the content needed for the requested task. Enforce disclosure rules in backend code; a model's sensitivity classification is advisory. Review provider retention and routing settings before sending real private data. Do not promise private/local processing while calling a cloud model. Public research is an external disclosure: withhold any query that shares a distinctive term with notes or transcript context, or contains a direct identifier, until the owner approves its exact outbound text. Bind that approval to the account, research request, payload and current transcript context, and revalidate all of them atomically before the provider call. Autonomous queries are re-screened against current note content before egress; an approved payload is the exact text the owner saw. The authorization transaction is the egress point: once it commits, only the already-authorized exact payload may be sent, and a later context change cannot rewrite it; Stop still aborts an in-flight call. The consent screen identifies OpenRouter and explains that its model may rephrase the approved text for web search. Atlas sends only the approved question as the helper's user message. OpenRouter chooses the downstream search strings.

Use synthetic fixtures by default. Redact real artifacts before sharing; keep stable pseudonyms when relationships matter to a test. Avoid raw provider-response logging. Audit records should identify actions and outcomes without duplicating secrets or unnecessary private content.

## Sandbox

Run scripts, conversion, and analysis in an isolated environment with explicit time, memory, and cost bounds. Give it only the files needed for the task. Do not transfer connector credentials, production secrets, or authenticated personal browser sessions.

Enforce network policy outside the model. If the selected adapter cannot restrict egress, do not use it for confidential source files until that limitation is resolved. Keep external connector actions behind the normal authorization/approval path. Persist intended output files before disposing of compute; the sandbox filesystem is not authoritative memory.

## Minimum behavioral checks

- One user cannot retrieve another user's source, memory, or action result.
- Rejected or mismatched approvals cannot execute writes.
- Interrupted/replayed operations cannot silently duplicate external effects.
- Connector secrets do not appear in prompts or observable artifacts.
- Disconnect/revocation prevents new unauthorized calls.
- Source deletion has tested behavior for derived content and exports.

Use eve evals where appropriate, plus backend tests for controls that must hold independently of model behavior.
