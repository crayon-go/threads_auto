# First Follow-Up Safety Pass

Approved scope: the five highest-priority findings from the whole-project reassessment. This pass does not authorize real publication, paid model calls, token changes, or automatic publishing. Earlier Bedrock/Sunburst changes in the worktree are preserved.

## Changes

1. **Composition receipts:** manual composition submits a stable request UUID. The server records a payload fingerprint and post ID in the same transaction as creation. Replay resolves the current record without creating or publishing again. Changed-payload reuse is rejected. Receipts survive post deletion. After an unknown response, the form retains inputs and request identity; starting a different request requires successful resolution or an explicit new-composition confirmation.
2. **Settings/persona conflicts:** server-generated SHA-256 edit versions cover the exact editable values (and persona ID), not token state or second-resolution timestamps. IMMEDIATE transactions compare the captured version before saving. Missing/duplicate fields and stale versions are rejected. Forms retain their captured inputs/version across refresh and advance only after confirmed success.
3. **External replies and context:** persisted owned child replies count as evidence of an existing answer. Reconciliation is independent of API ordering, preserves explicit ignored states and published/uncertain linkage, and cancels only undispatched direct drafts. Generation and final publication also check this evidence. Generated replies use captured history/persona and reject obsolete results before saving.
4. **Dispatch evidence:** `publish_checked_at` remains queue inspection bookkeeping. New `publish_dispatched_at` is written only at the durable pre-send claim. Recovery uses actual dispatch time when present, otherwise creation time, never a later queue inspection. Legacy dispatch times are not invented.
5. **Claude outcome policy:** explicit HTTP rejection, unknown outcome and invalid successful output are distinct. Unknown/invalid output does not trigger the client's retry wrapper. Automatic post/reply generation retains a pending inspection record, so subsequent generation ticks do not retry it. Reservations and leases are released only by their current owner. Explicit HTTP retry behavior remains bounded.

## Schema and Compatibility

Migration **17**, `addReviewSafety`, adds a nullable `posts.publish_dispatched_at` and a `compose_requests` receipt table. Existing post content/status and legacy timestamps are preserved; dispatch stays NULL. Receipts deliberately have no cascading foreign key to posts.

Old form instances lack the required composition UUID or edit version and must be refreshed; they cannot silently use a compatibility path that bypasses the new protections. These are application-local forms, not a published external API. Existing stored Studio/upload receipts and media bindings are unchanged.

## Verification

- Reproductions were written before fixes for compose replay, configuration conflicts, external reply/context changes, recovery chronology, and uncertain generation outcomes.
- Full isolated suite: **1,406 tests in 47 files passed**. Typecheck, full lint and whitespace checks passed.
- Composition coverage includes lost responses, overlapping submits, deferred publication, payload conflicts, deleted receipts, revised drafts, uncertain publication and transaction rollback.
- Conflict tests cover stale forms, missing/duplicate fields, unrelated credential changes and preserved inputs after errors.
- Reply tests cover child-before-parent ingestion, external answers during generation, explicit ignored ancestors, stale history/persona, pending unknown-output holds and manual recovery.
- Recovery tests include scheduler inspection followed by legacy quarantine and successful earlier publication evidence. Migration tests check idempotence, NULL legacy dispatch and receipt survival.

## Remaining Boundaries

- Separate scheduled spam/photo classification rechecks retain their existing periodic policy. This pass stops immediate unknown-outcome retries in the Claude client and automatic retries of held post/reply **generation**; it is not a global halt on every later classification query.
- Owned-answer evidence is available only after collection. An answer added remotely after the last collection can still race an already-dispatched local request; requests already sent cannot be reliably recalled.
- Pagination beyond the current cap, broader media/file lifecycle findings, token/profile refresh coordination and analytics credential snapshots remain outside this approved first pass.
- Real external-provider tests and actual publication were not repeated for these changes. Existing model-call successes remain evidence only for the requests previously exercised.
- The existing explicit one-time rewrite of an overlong, successfully generated post remains a separate length-repair policy; it is not a retry of an unknown transport outcome.
- Deployment requires a stopped backup and application restart so migration 17 and new form contracts activate together. Do not activate the scheduler just to apply schema changes.

## Deployment on 2026-09-22

- Confirmed zero active publication/generation/variation/Studio jobs, stopped the single server, and created a cold backup under `~/threads_auto_backups/20260922-first-followup` using the previously approved owner-only, unencrypted local-backup policy.
- Archive SHA-256: `8f57057c7c9004babeeb63e3cea3b903bb390e5a6ff7329a34b0a42141959295`. Extracted files matched the stopped source; copied DB integrity and foreign-key checks passed at schema 16.
- Production build passed and the application restarted with `ENABLE_SCHEDULER=0` on `127.0.0.1:4830`. Migration 17 applied; no historical dispatch time was filled in, and the new receipt table remained empty.
- Compared all 13 original business tables against the backup using their original columns: no changes. Additive schema and boot logs are expected differences. Live DB quick/foreign-key checks passed.
- Settings/posts/replies/persona returned HTTP 200. The final UI also distinguishes an externally answered comment from a cancelled local draft rather than labeling that draft as sent.
- No real publication, paid provider request, token change, automatic publishing activation, production restore, commit or push occurred in this follow-up. The app is not registered as an auto-restarting service.
- Refresh old browser forms before further edits; preserve any unsaved input first. Old forms cannot bypass the new request/version requirements.
