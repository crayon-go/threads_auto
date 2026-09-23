# Token and Metrics Consistency

This pass protects token-refresh/profile-validation overlap and the credential consistency of an insights collection. It does not authorize a live refresh, token replacement, external read or publication during implementation/testing.

## Token Operations

- A profile request joins a matching in-flight refresh before reserving a conflicting validation intent, including the period before the refreshed token has become a persisted candidate.
- If profile validation starts first and refresh begins during its await, the profile success/failure path rechecks the same intent and credential before joining. Old metadata cannot advance the credential revision and discard the new token.
- Waiting for an older operation is not permission to send another refresh: failed joins without a candidate return their settled result. Persisted candidates can resume validation without another refresh request.
- Clear/save/account changes and ABA protections remain authoritative. A late old-token error is reported as superseded work, not as invalidity of the already installed replacement.
- Token state reads are strict. Read failures never synthesize default revision counters or trigger requests using guessed state. Candidates already persisted are retained when later reads fail. Client feedback handles failed actions without exposing details or automatically retrying.
- In-flight joining is per process; the existing single-process operating model remains required. This is not a distributed refresh lock.

## Insights Context

- Account totals, followers, media metrics and the unsupported-shares fallback use one captured token/account/credential-generation context for the collection.
- Client guards run before requests/retries, during response consumption and after completion. Scope changes cancel the current request without recording an authentication/access failure against the new account.
- The collector checks the same context inside each short write transaction. Pending account snapshots are discarded if the context changes, even when the client calls individually succeeded.
- Successful partial data is retained when another endpoint fails with the same credential context. An already committed snapshot remains if connection changes later; the rest of the work stops and the action reports interruption.
- Media inserts also check that the local post remains published and points to the same remote media. Changed mappings are skipped. Storage/local failures stop additional media requests rather than spending calls on results that cannot be saved.
- Intent-only `token_revision` changes do not invalidate unchanged credentials. Credential-generation changes do, even if a raw token happens to match.

## Scope and Verification

- Full isolated suite: **1,940 tests in 56 files passed**, plus typecheck, lint and whitespace checks.
- Red-to-green cases include both profile/refresh start orders, failures before/after candidate persistence, late old-token errors, strict-read failures without revision rewinds, account changes between successful endpoints, final-response/fallback races, transaction-time checks, mapping changes, same-credential partial success and interrupted-action feedback.
- Tests use memory SQLite and synthetic responses. No actual token refresh, provider lifetime/rotation behavior, quota reset or account migration was tested.
- No schema change or historical metrics rewrite is needed. This does not partition or migrate old analytics history between accounts; the app remains a single-account dataset, and previously committed history must not be assumed to belong to a newly connected account.
- Earlier successful model calls and publication checks remain limited to those previously tested operations. This pass does not enable the scheduler, commit or push.

## Deployment on 2026-09-23

- Confirmed zero active persisted publishing/generation/variation/Studio jobs and automatic approval OFF before stopping the single loopback server. No listener or DB holder remained before archiving.
- Cold backup: `~/threads_auto_backups/20260923-token-metrics/project.tgz`, under the existing owner-only, unencrypted local-backup policy. SHA-256: `2d6f566897e444af2a5193077cf4b5b553de3b10a45b1e1bf63cf2e2aea248c6`.
- Extracted files matched the stopped source; copied DB integrity and foreign-key checks passed. The archive includes the dirty/untracked worktree, Git history, local environment, database and media, excluding `node_modules` and `.next`. This deployment record was added after archiving.
- Production build passed. The single server restarted at `http://127.0.0.1:4830` with `ENABLE_SCHEDULER=0`; settings and analytics returned HTTP 200. Boot logs and the settings response confirmed scheduling remained disabled.
- After page checks, all 16 business tables matched the backup, including token settings and metrics. Their table definitions and schema version 19 were unchanged; live DB quick-check passed with zero foreign-key violations. Activity logs were excluded from the comparison because boot appends entries.
- No actual token refresh/replacement, external Threads/R2/AI operation, generation/publication, production restore, commit or push was performed. Automatic approval remains OFF.
