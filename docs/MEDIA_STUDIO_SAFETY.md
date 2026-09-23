# Image and Studio Reliability Pass

This is the image/Studio subset of the second recommended improvement batch. It preserves the prior model and first safety-pass changes. It does not authorize real generation, publication, object deletion, token changes or automatic publishing during validation.

## Resource Bounds

- Image inspection/preparation explicitly limits Sharp inputs to **50,000,000 pixels**, allowing 48 MP phone photos. Dimension and multipage checks happen before full decoding. Full validation uses `stats()` instead of returning a giant raw pixel buffer.
- Each process admits **two active image operations**, with at most **eight waiting** operations. Waiting is capped at **30 seconds** and starts no file read or native decode. Expired queued operations are removed and never executed later.
- Active permits are held until actual work and cleanup settle. A timeout is not evidence that native work ended. Sharp conversions have a 30-second native timeout per attempt; metadata/statistics work is not covered by that native timeout.
- Temporary decode pressure is distinguished from invalid media. Scan/recheck do not mark valid assets rejected or invalidate approvals just because admission is busy. Publishing waits instead of revoking approval or deleting needed uploads.
- Studio source save/inspection admits two operations and returns a timeout after **60 seconds**. Its admission stays occupied until the underlying work and cleanup settle. Late open/write/decode results cannot create a job or start a paid request. This deadline starts after the action buffers its validated upload, not during HTTP multipart receipt.

## Verified Downloads

Studio downloads require a valid job signature, selected-image membership, a stored SHA-256, lexical and realpath containment, a regular file, and a hash of the exact response bytes. Reads are bounded to 8 MiB per image, eight images and 64 MiB total. JPEG/PNG MIME types follow verified buffer signatures.

A missing, changed, oversized or unverifiable file fails the whole selection instead of silently returning a partial ZIP or a different single file. Historical rows without hashes return a review error; the handler neither invents hashes nor automatically regenerates paid images. This is file identity validation, not another full image decode.

## Shared Studio Sources

Deletion claims coordinate on the shared source path through SQLite, not only job ID. New source-sharing jobs cannot be inserted while deletion intent exists. An active deletion blocks siblings; interrupted idle intents can resume deterministically by the lowest pending ID. Fresh deletions wait behind existing intent.

The last completed deletion removes the source. Published/imported copies remain separate and are not deleted. Existing lease and receipt guards remain in force; filesystem errors retain deletion intent for explicit retry.

## Retained R2 Objects

Migration **18** creates `post_hosted_objects`, recording object keys and their originating post. It performs no object deletion or historical inference. The ledger deliberately outlives attachment changes and draft deletion.

Before overwriting bindings, publishing records legacy keys; fresh keys and bindings commit atomically before container creation. Repeated failed batches remain traceable across later attempts and module restarts. A fresh batch that cannot be registered before use receives an immediate best-effort cleanup attempt.

Terminal media failures invalidate the old container before cleanup, so an explicit reapproval cannot reuse a container whose hosting objects are being removed. Registered uploads are retained for retry, review, deferral or uncertain publication. Confirmed publication keeps the existing ten-minute cleanup delay. Cleanup targets are captured keys, not later DB bindings.

Deletion remains best-effort. `deleteObject` swallows/logs errors, so successful callback resolution is not proof of remote deletion; ledger rows remain historical evidence. No durable cleanup worker was added. If both new-key registration and its immediate cleanup fail, that unregistered batch may still be orphaned. Process exit can also lose a delayed cleanup timer.

## Verification and Scope

- Added failing reproductions before fixes for source deadlines, shared deletion, resource limits, download identity and cleanup ownership.
- Full isolated suite: **1,526 tests in 50 files passed**, with full typecheck, lint and whitespace checks.
- Coverage includes expired queued work, late source IO without paid dispatch, decoded-pixel caps, busy-state preservation, changed/symlinked downloads, complete selection failure, interrupted shared-source deletion, repeated upload failures and persisted cleanup keys.
- The tests use small synthetic buffers and mocked filesystem/provider effects, not production photos or real R2 deletion.
- Scope does not include the other second-batch content, pagination, scheduling or account-switching findings, the tunnel-video snapshot race, a durable orphan-cleanup worker, or native-code process isolation.

## Deployment on 2026-09-23

- Confirmed zero active publication, generation, variation and Studio work and automatic approval OFF, then stopped the single loopback server.
- Created `~/threads_auto_backups/20260923-media-studio/project.tgz` using the prior approved owner-only, unencrypted local-backup policy. SHA-256: `a2ce60f3f2c9cc4601f0de9a885a294435abd974a9b48d1cbcbd66f12fe08726`.
- Extracted files matched the stopped source, excluding only node_modules/.next. Copied DB integrity and foreign-key checks passed at schema 17.
- Production build passed. Restarted one server on `127.0.0.1:4830` with `ENABLE_SCHEDULER=0`; startup applied schema 18.
- All 14 original business tables matched the backup; the new hosted-object ledger was empty. DB quick and foreign-key checks passed. Studio and media pages returned HTTP 200.
- No production photos were generated, posted or deleted, no R2 requests were made, and no token/configuration settings were changed. Only additive schema and expected boot records changed. No production restore, commit or push was performed.

## Redirect and Image Identity Follow-Up

On 2026-09-23, a bounded follow-up addressed two previously deferred checks:

- Azure edits and deployment listing now set `redirect: 'error'`. Fetch cannot automatically forward the API key or source-image request to a redirect target, including a same-origin target. Fetch rejection keeps the existing non-retryable unknown-outcome handling; it does not trigger another paid edit.
- Image inspection returns a SHA-256 of the exact buffer that passed full decoding. Variant registration uses that digest as its baseline, and cache/publication checks compare it with the registered identity. A separate pathname hash can no longer establish trust in bytes the decoder never checked.
- Existing source/DB revalidation, post-rename hashing, final path checks and cleanup remain. The shared image slot covers reading, decoding and hashing; queued operations still hold only paths and perform no reads before admission.
- Regression cases cover PNG replacement with corrupt/JPEG bytes before registration, invalid cached/snapshot bytes temporarily replaced only during decoding, real synthetic JPEG/PNG digest identity, shared admission, and Azure redirect policy plus rejection without retries/writes.
- Full isolated suite: **1,950 tests in 56 files passed**, plus typecheck, lint and whitespace checks. Azure tests verify fetch options and simulated failures, not a live provider redirect. Image tests use synthetic buffers and in-memory filesystem/DB effects.
- The image issue requires concurrent local filesystem mutation; normal staging paths are unique. This fix does not claim a remote exploit or lock files against changes after the last check. The tunnel-video snapshot race and durable R2 cleanup remain outside this follow-up.
- At the local-test checkpoint, schema 19, production media/data/settings and the running server were unchanged. No provider call, generation/publication, commit or deployment was performed for this follow-up.

### Deployment on 2026-09-23

- Confirmed zero active persisted publication/generation/variation/Studio jobs and automatic approval OFF, then gracefully stopped the single loopback server. No listener or DB holder remained before archiving.
- Cold backup: `~/threads_auto_backups/20260923-media-identity/project.tgz`, under the existing owner-only, unencrypted local-backup policy. SHA-256: `611db74d6f56a4760ba60b7da9ce7834b0570d71f12bb8e56a67d88a9bb89d97`.
- Extracted files matched the stopped source; copied DB integrity and foreign-key checks passed. The archive contains this uncommitted follow-up, Git history, local environment, database and media, excluding `node_modules` and `.next`. This deployment subsection was added after archiving.
- Production build passed. One server restarted at `http://127.0.0.1:4830` with `ENABLE_SCHEDULER=0`; settings and media returned HTTP 200 and boot/settings output confirmed scheduling remained disabled.
- After page checks, all 16 business tables and their definitions matched the backup. Schema remained 19, live DB quick-check passed with zero foreign-key violations, and `auto_publish` remained `false`. Activity logs were excluded because boot records are expected to change.
- No Azure/Threads/R2/Claude request, image generation/variation, publication, restore or settings change was performed during deployment verification.
