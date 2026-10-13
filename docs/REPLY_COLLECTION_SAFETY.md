# Resumable Reply Collection

This follow-up addresses conversations beyond the former three-page cap. It does not authorize live Threads reads, paid classification, replies, or scheduler activation during implementation/testing.

## Collection Contract

- `getConversation` now returns one page: `{ replies, nextCursor }`. It requests the fixed root conversation endpoint with `reverse=false`, never follows a provider-supplied next URL, and validates page/cursor/root metadata.
- The caller snapshots the access token, credential generation and account ID. Both the client and write transaction recheck that context. Intent-only token revisions do not invalidate it.
- Migration **19** adds `reply_sync_state`. It stores the next opaque cursor, visited-cursor hashes, progress, status and revision, together with a credential fingerprint, not the bearer token or next URL.
- Each successful page commits its comments, ownership/cancellation reconciliation and cursor advancement in one short IMMEDIATE transaction. A later-page error does not discard earlier committed pages. Stale/reset/competing workers cannot overwrite newer progress.
- Completed scans restart from page one on a later check to discover new replies and refresh old edited/hidden comments. Pending scans resume where they stopped, including scans that cross the fourteen-day initial lookback boundary.

## Limits and Recovery

- Initial targets are recent fourteen-day published root posts plus already pending/blocked scans. Up to 30 roots are considered, ordered by oldest check so newly excluded roots get a later turn.
- One invocation admits at most 30 page attempts and three pages per root, with a 120-second page-request admission budget. An already in-flight bounded request may finish afterward; subsequent classification has its own existing limits. These are not a 120-second deadline for the whole action.
- Each page is at most 50 replies. Repeated cursors, malformed checkpoints/pages, terminal 400/404/410 errors and the 1,000-page scan safety cap block that root rather than falsely reporting completion. Very large conversations reaching that cap require further investigation; reset is not a way to read beyond the cap.
- Transient failures keep the last cursor for a later check. Stable blocked roots are not automatically queried again. Changed credentials/media bindings start a fresh scoped scan; this is cursor protection, not a migration of historical comments between accounts or roots.
- An explicit, revision-checked reset clears only collection progress. It preserves collected comments and does not make an API call. The next user check or enabled scheduler cycle begins at page one.

## Reply Safety and UI

- A root with an incomplete checkpoint cannot proceed through automatic classification, reply drafting, approval or publication. Already approved replies wait without losing approval solely because collection is incomplete.
- Collection waiting is distinct from permanent cancellation for ignored/hidden/spam/already-answered targets. A newly discovered owned answer still cancels only safe, undispatched direct drafts. Existing uncertainty protections remain intact.
- Historical comments without a checkpoint keep their existing behavior until a new scan installs a pending checkpoint. The migration does not invent completeness or rewrite old comments.
- The check result separates committed pages, completed roots, remaining roots and errors. Remaining counts describe roots not completed by that invocation, including budget-deferred and blocked targets; they are not a count of unread comments.
- The page shows up to 30 incomplete/blocked checkpoints without exposing cursor/token values. Opening the page does not collect data. Automatic continuation only runs when the scheduler is enabled.

## Verification

- Full isolated suite: **1,704 tests in 54 files passed**, with full typecheck, lint and whitespace checks.
- Coverage includes a 151-reply conversation across two checks, with an owned answer on page four; prior pages survive failure/reload; root/credential/intent changes; actor resets and competing collectors; atomic rollback; cursor loops across invocations; root fairness and budgets; completed-scan refresh; and partial collection waiting without cancelling approved replies.
- The client tests use synthetic HTTP responses; service tests use in-memory SQLite. Actual provider cursor lifetime, deletion/reordering during a remote scan, and live high-volume behavior were not tested.
- A completed scan is not a permanent snapshot of the remote conversation. Replies added or edited afterward are handled by a later sweep; already-dispatched publications cannot be recalled.
- No commit/push or real provider operation is part of this follow-up.

## Deployment on 2026-09-23

- Confirmed zero active persisted publishing/generation/variation/Studio jobs and automatic approval OFF, then stopped the single loopback server.
- Cold backup: `~/threads_auto_backups/20260923-reply-collection/project.tgz`, using the previously approved owner-only, unencrypted local-backup policy. SHA-256: `a3bb3f51d2dfa0c308f71bec25df41632373d5867239b5abcd7cac497b34556c`.
- Extracted files matched the stopped source; copied DB integrity and foreign-key checks passed at schema 18.
- Production build passed. Restarted one server at `127.0.0.1:4830` with `ENABLE_SCHEDULER=0`; startup applied schema 19.
- All 15 original business tables matched the backup. The new checkpoint table was empty; no existing comments were marked complete or recollected by deployment. Live DB quick/foreign-key checks passed and `/replies` returned HTTP 200.
- No real Threads read/write, model call, historical-data migration, production restore, token/configuration change, commit or push occurred. Additive schema and expected boot logs were the only deployment data changes.
