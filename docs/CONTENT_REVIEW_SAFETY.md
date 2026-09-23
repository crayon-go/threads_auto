# Content Review Follow-Up

This second-batch subset improves AI self-thread context and manually edited content metadata. Earlier model, publication, reply, media and Studio safety changes remain intact. It does not enable automatic publishing or perform paid generation.

## AI Self-Threads

- Require a confirmed published parent with a media ID, without uncertain publication or an active generation lease, before invoking AI.
- Supply the original publication timestamp and generation-start time with an Asia/Seoul time-zone indication. Missing or implausible publication time is flagged for review, never replaced by a fabricated recent date.
- Quote the original body and existing continuations as JSON reference data. Remove the assumptions that the original was just published or this is necessarily the second piece. Do not request invented hidden events, dialogue, numbers or experiences.
- Request `needs_review` and `review_reason` with the text. Missing metadata, model warnings, unsupported numeric claims and repeated wording produce a saved review warning.
- Limit generated continuations to **200 Unicode codepoints**. Truncation produces a review warning, without another paid rewrite. The existing general 500-character limit remains the default for other content and manual composition.
- Compare the exact parent/persona snapshot before any retry, after generation and inside the final IMMEDIATE save transaction. Changed context prevents draft creation. Server-only snapshot data is not returned in the action response.
- Recheck duplicate continuation text at final save. Store warnings and the new draft atomically. Generated self-threads remain pending even when automatic approval is enabled; mocks retain their provenance and approval protection.

## Manual Body Editing

- When the actual persisted body changes, clear derived `point`, `angle`, `voice` and `generated_by`. The previous AI summary and classification no longer describe the rewritten body.
- When the body is identical, preserve those fields. Schedule/tag/link-only edits do not remove the mock marker or certify mock text as human-authored.
- Preserve `검토 필요:` body-review warnings when the body is unchanged. An actual rewrite clears outdated warnings; other existing mutation, version, container and reapproval rules remain.
- The approval card reflects the saved row. Analytics no longer attributes a rewritten body to its old AI angle/voice, while retaining the unchanged-body classifications and latest-metric semantics. Metric records themselves are not deleted.
- No historical backfill is attempted: old records cannot reliably distinguish a body rewrite from a schedule-only edit under previous behavior.

## Verification

- Red-to-green checks reproduced incorrect chronology, missing review metadata, long continuations, stale generation context and stale summary/classification behavior.
- Full isolated suite: **1,553 tests in 52 files passed**, plus full typecheck, lint and whitespace checks.
- Tests include 201-character Korean/emoji output, missing publication time, explicit/omitted review fields, unsupported numbers, unsafe parents, changes during backoff or between generation and saving, concurrent matching drafts and warning-save rollback.
- Metadata tests submit through the real action and reload the DB row for card rendering and analytics. No production data or external model calls are used by these tests.

## Limits

Review signals and prompt instructions do not prove every claim or guarantee natural writing. Actual model-output quality still needs separately approved sampling. This pass does not add new self-thread request receipts, change comment pagination/scheduling/account-switch behavior, or enable automatic publication.

## Deployment on 2026-09-23

- Confirmed no active persisted publication/generation/variation/Studio jobs and automatic approval OFF before stopping the single loopback server.
- Cold backup: `~/threads_auto_backups/20260923-content-review/project.tgz`, under the previously approved owner-only, unencrypted local-backup policy. SHA-256: `28df05b00ce32738f30c85987f6377c32ed7680bc4c03be1a7818b281f6c7c53`.
- Extracted files matched the stopped source (excluding node_modules/.next); copied DB integrity and foreign-key checks passed. No schema migration was needed; schema remains 18.
- Production build passed and the server restarted on `127.0.0.1:4830` with `ENABLE_SCHEDULER=0`. Posts and queue returned HTTP 200. All 15 original business tables matched the backup; boot logs are expected to differ.
- No real model call, publication, token/configuration change, production restore, commit or push occurred. Existing records were not backfilled or reclassified.
