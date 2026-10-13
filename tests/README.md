# Stage 12 Preparation Checks

## Generation History and Feedback Management · 2026-10-13

The current tree passes **2,263 tests in 92 files**, lint/typecheck, an isolated production
build, fourteen page checks and seven populated history/feedback HTTP checks. Coverage adds
durable batch membership, conservative legacy backfill, Korean date boundaries, pagination,
observed-quality counts, feedback edit/delete conflicts, active guidance and preserved input.
No live AI request was made for this pass. See [scope and results](../docs/HISTORY_AND_FEEDBACK.md).

## Generation Workflow · 2026-10-13

The preceding pass passed **2,251 tests in 89 files**, lint/typecheck, isolated production
build and twelve HTTP page checks. Coverage adds stage-aware cancellation, migration
idempotency, scoped feedback, source-preserving rewrites, exact photo-slot selection and
reservation, concurrent usage attribution and usage retention on invalid provider output.
An approved live test used a synthetic image and memory DB to create five styles,
rewrite one with the same image, record four Opus responses, and cancel another batch
before any API call. See [workflow details](../docs/GENERATION_WORKFLOW.md).

## All-Claude Opus Unification · 2026-10-13

The preceding pass passed **2,228 tests in 84 files**, lint/typecheck, isolated production build
and twelve HTTP page checks. Client regressions now verify one configured Opus model and
adaptive/auto requests even when obsolete fast settings/options are supplied.
Nine separately approved live feature checks all returned Opus 5.5, covering text, three
reply scenarios, comment classification, tags, rule merging and synthetic-image screening/
classification. See [the full scope](../docs/OPUS_UNIFICATION.md).

## Main-Model Topic Editing and Calculation Review · 2026-10-13

The final pass passes **2,228 tests in 84 files**, lint and typecheck, plus an isolated
production build and twelve HTTP page checks. New coverage exercises separate main-model
topic editing, persona-change guards, exclusion of career anchoring, calculation edits,
retention of existing review requirements and reviewer-failure preservation.
Actual Sonnet/Opus comparisons and their quality limits are documented in the
[model comparison](../docs/TOPIC_MODEL_COMPARISON_2026-10-13.md). Paid evaluation ran outside
the operating database and did not publish posts.

## Open-Ended Topic Planning · 2026-10-13

The earlier topic-planning pass passed **2,220 tests in 83 files**, lint and typecheck.
It adds whole-batch planning, topic-level recent history, free-form writing and
calendar context. Tests cover valid/invalid plans, persona changes, explicit subjects,
single/styled generation propagation, topic deduplication and Korean calendar boundaries.
The obsolete fixed-interest allocation helpers and their two tests were removed.
A code-only copy passed production build and twelve HTTP page checks. Existing local
persona/settings/recent topic records were read-only inputs to the review; actual
model creativity was not evaluated with paid generation. See [topic diversity](../docs/TOPIC_DIVERSITY.md).

## Project Workflow Review · 2026-10-13

The preceding workflow review passed **2,210 tests in 82 files**, full lint and typecheck.
The first sixteen new regressions cover metric collection coalescing/rotation/date ordering,
reply collection request scopes, failed candidate visibility and lifecycle, partial
deletion feedback, detached exceptions, worker-lock retention and publication pacing.
Eleven additional regressions cover durable candidate request replay/rollback/restart,
mounted response-loss retries and retained input, and scan directory/file errors.
The page error fallback is typechecked but has no new mounted test. A code-only
temporary copy passed a production build and twelve HTTP page checks with an empty
test DB and no provider keys. The live development server was not restarted and no
live provider operation was performed. Desktop visual checks were unavailable because
the `orca` executable was missing. See the
[project review](../docs/PROJECT_REVIEW_2026-10-13.md).

## Redirect and Image Identity Follow-Up

The bounded Azure redirect and decoded-buffer identity pass passes **1,950 tests in
56 files**, full lint and typecheck. It covers rejected redirect policy, registration
and cache/snapshot file swaps, exact decoded-buffer digests and shared admission.
No real provider or media operation is part of these tests. See the follow-up in
[Image and Studio Safety](../docs/MEDIA_STUDIO_SAFETY.md#redirect-and-image-identity-follow-up).

## Token and Metrics Follow-Up

Token/profile joining and cycle-wide insights contexts pass **1,940 tests in 56 files**,
full lint and typecheck. Coverage includes pre-candidate/reverse-order joins, strict
state reads, account changes between endpoints and before inserts, media remapping,
same-credential partial success and interruption feedback. No live token/provider
operation is part of these tests. See [Token and Metrics Safety](../docs/TOKEN_METRICS_SAFETY.md).

## Scheduling Accuracy Follow-Up

The scheduling pass passes **1,763 tests in 55 files**, full lint and typecheck.
It covers chronological/normalized timestamp selection, millisecond boundaries,
atomic scheduler-selected slot guards, stale-selection closure, and from-scratch
feasible fallback without moving committed reservations. See [Scheduling Accuracy](../docs/SCHEDULE_ACCURACY.md).

After stopped backup, the production build was applied with scheduling OFF. Queue and
settings returned HTTP 200; all 16 business tables matched the backup. Schema remains
19 and no real planning, generation or publishing job was executed for validation.

## Reply Collection Follow-Up

Resumable collection passes **1,704 tests in 54 files**, full lint and typecheck.
The new page/checkpoint contract covers >150 replies, per-page atomic persistence,
restart/reset/race handling, fixed-endpoint requests, partial-result UI, and waiting
without cancelling approved replies. Migration 19 is tested without inferring legacy
completion. See [Reply Collection Safety](../docs/REPLY_COLLECTION_SAFETY.md).

After a stopped backup, the production build and schema 19 were applied with scheduling
OFF. Existing business tables matched the backup and the new checkpoint table was
empty; `/replies` returned HTTP 200 without starting a real collection.

## Content Review Follow-Up

The content-quality subset passes **1,553 tests in 52 files**, full lint and typecheck.
New checks cover actual self-thread chronology, captured context, optional review
metadata, 200-codepoint fitting, atomic warning persistence, and body-dependent
summary/provenance/classification invalidation through real action/card/analytics
paths. All provider responses are synthetic. See [Content Review Safety](../docs/CONTENT_REVIEW_SAFETY.md).

The code was built and applied after a stopped backup, with scheduling OFF. Posts/queue
returned HTTP 200 and all 15 business tables matched the backup. Schema remains 18;
no real generation or historical metadata backfill was performed.

## Image and Studio Follow-Up

The next image/Studio reliability subset passes **1,526 tests in 50 files**, full lint
and typecheck. Coverage adds bounded decoded pixels/admission, Studio pre-job deadlines
with late-work fencing, complete hash-verified downloads, shared-source deletion,
and R2 key retention across repeated failures/restarts. Migration 18 adds a durable
upload-history ledger; no live object deletion is part of the tests. Details and
remaining limits are in [Image and Studio Safety](../docs/MEDIA_STUDIO_SAFETY.md).

After a cold backup, the build and schema 18 were applied to the local scheduler-OFF
server. Existing business tables matched the backup and Studio/media returned HTTP 200;
this maintenance did not perform a live image generation, post, or R2 deletion.

## First Follow-Up Pass

The first approved reassessment fixes pass the full isolated suite: **1,406 tests in
47 files**, plus full lint and typecheck. New coverage targets composition replay,
settings/persona conflicts, observed external answers and stale conversation context,
dispatch-only recovery evidence, and unknown/invalid Claude generation holds across
scheduler ticks. Migration 17 is exercised in memory, including NULL legacy dispatch
times and receipts surviving deletion. See [scope and limits](../docs/FOLLOWUP_SAFETY.md).

After stopped backup, migration 17 and the production build were applied locally with
scheduling OFF. Existing business rows matched the backup; only additive schema and
boot records were expected to change. No paid requests or live publication were used
for this follow-up verification.

The historical stage results below are retained; their smaller counts describe those
earlier snapshots, not the current suite.

On 2026-09-21, after an approved cold backup and real `npm ci`, the patched installation
(Next 15.5.25, sharp 0.35.4) passed all **1,238 tests in 42 files**, full lint, typecheck,
production build, and an audit with zero known findings. The scheduler-OFF production
server returned HTTP 200 for settings/posts/queue. Business-table SHA3 digests matched
the backup after startup and page checks; boot logs were excluded from this comparison.

This maintenance did read the actual DB and load local configuration outside Vitest,
but the test suite retained its isolation boundary. No real Threads/R2/AI operation or
publication was performed. The owner-only local backup is unencrypted by explicit user
choice; no live restore or browser visual/end-to-end check occurred. See the execution
record in [Local Operations](../docs/LOCAL_OPERATIONS.md). Earlier checks below remain
historical; the patched-runtime installation gap recorded at stage 11 is now resolved.

Run `npm test` (Node 22.22.2+; this workspace uses 22.23.1).
Stage 6's full run passed 1,113 tests. Stage 7 adds only 9 core quality checks and
verifies the affected 97 tests, rather than repeating the entire suite:

```bash
npm test -- tests/content-quality.test.ts tests/generation.test.ts tests/final-media-generation.test.ts
```

The lightweight quality signals do not verify every personal experience or semantic
duplicate. No live model outputs were generated for this stage.

Stage 8 adds 16 focused reply checks and verifies 154 related tests, without a full-suite run:

```bash
npm test -- tests/reply-text.test.ts tests/reply-safety.test.ts tests/manual-replies.test.ts tests/publication-policy.test.ts tests/regressions.test.ts
```

These cover optional replies, polite context, pending review, local cancellation before
remote hide, final publish checks, uncertainty preservation, edited comments, and recent
classified backlog handling. AI/API responses remain synthetic; no real comments are sent.

Stage 9 verifies 162 tests across seven affected files, without a full-suite run:

```bash
npm test -- tests/post-editing.test.ts tests/manual-replies.test.ts tests/review-workflow-ui.test.tsx tests/publication-recovery.test.ts tests/publisher-safety.test.ts tests/reply-safety.test.ts tests/regressions.test.ts
```

Checks cover KST reservation editing, revision-protected approval withdrawal and human
replies, persistent action notices, preserved failed input, and proof-only recovery.
Recovery executes the real client against synthetic fetch responses and asserts fixed
read-only endpoints, bounded cursor pagination, owner/content/target/time checks,
credential and record races, duplicate IDs, and atomic bookkeeping rollback.
Live provider compatibility, historical dispatch-account provenance, remote attachment
byte equality, and browser screenshot fidelity are not established by these checks.

Stage 10 adds 15 focused menu checks and verifies 71 related tests across seven files:

```bash
npm test -- tests/remaining-menu-feedback.test.tsx tests/dashboard-settings-ui.test.tsx tests/media-menu-state.test.tsx tests/token-status.test.ts tests/studio-ui.test.tsx tests/studio-ui-interactions.test.tsx tests/media-workflow.test.ts
```

These cover truthful status/disabled controls, OAuth readiness and mock token controls,
empty filter recovery, Studio completion-only transfer, preserved settings/persona input
on failed or unknown saves, collection transport feedback, and mixed-format KST/log
time boundaries. Full-suite and live-page checks were not repeated; rendering the real
home page can call the quota API, so these menu checks use isolated rendered components.

Stage 11 changes dependency manifests/lockfile and operations documentation, not the
running installation. The updated lockfile passes `npm audit` with zero known findings
and `npm ci --dry-run --ignore-scripts --no-audit`. These are not installation/runtime tests.
Existing installed dependencies pass full lint, `npm run typecheck`, and 44 core tests:

```bash
npm test -- tests/regressions.test.ts tests/publisher-safety.test.ts tests/media-menu-state.test.tsx
```

The local GitHub workflow prepares clean installation, lint, types, all isolated tests
and audit on push/PR. It has not been pushed or run remotely. At stage 11 completion,
patched-runtime build/tests and real backup/restore verification were still pending; see
[Local Operations](../docs/LOCAL_OPERATIONS.md). No live app/DB/env/provider was accessed
for these stage checks. npm metadata/audit and GitHub read-only queries did use network.

D1, D2 and D3 now assert corrected behavior; there are no remaining TODO tests.
Passing this isolated service suite does not mean all application behavior is healthy.

Dev tools are pinned to Vitest 4.1.11 (security-patched) and its Vite 7.3.6 peer.
Stage 6 selected Vite 7 to avoid unrelated shared PostCSS/nanoid changes at that time;
Stage 11 explicitly patches those dependencies. Initial install
used one-off `npx --yes npm@11.6.2 install` because local npm 10 hit an internal
`edgesOut` error; no global npm or Node type dependency was changed.

- D1 runs real `createDraft -> publishPost (429) -> updateDraft -> approvePost ->
  publishPost`. The API simulator snapshots container input at creation. A definite
  rejection permits retry, but editing drops approval and invalidates the old
  container. Explicit approval then publishes NEW from a new container. The
  unedited control reuses its container and publishes OLD, matching SQLite.
  A 5xx or transport failure after the publish request is **not** a safe retry.
- D2 runs real `createThreadAction -> createSelfThread -> createDraft` and checks
  real `listForApproval`, with auto-publish both on and off. Only Next cache
  revalidation and scheduler registration are mocked at the action boundary.
  Both manual paths must remain pending and visible for approval.
- D3 runs two real `publishDue` cycles, two fake-clock minutes apart, including
  real due selection (limit 3), validation, variation hold, and publisher logic.
  Three synthetic, screened image assets have NULL variant paths; no media files
  are opened. Minimum gap is zero, a synthetic token exists, and API blocking is
  unset. The first cycle rotates the three waiting images; the next cycle publishes
  the ready text behind them. The variation queue is a non-running in-memory set.
- `publisher-safety.test.ts` runs real publisher/composer/safety logic against
  SQLite: ambiguous 5xx, status 0, network and missing/empty-ID responses stop
  retries; uncertainty is stored before the API callback; mutations are refused;
  successful IDs are stored before enrichment, even if enrichment fails. It also
  covers PUBLISHED/IN_PROGRESS and legacy containers, payload/attachment races at
  both async boundaries, overlapping publishers, stale revisions and mock drafts.
  These are simulator guarantees, not evidence of Meta idempotency behavior.
- `generation.test.ts` and `manual-replies.test.ts` exercise real generation and
  reply services with file-local synthetic AI/media mocks. Their module overrides
  share the setup API and memory DB without enabling production clients.
- `post-safety-migration.test.ts` applies the additive migration twice to a synthetic
  legacy memory database and verifies that content, approval and schedule stay unchanged.
- Recovery tests simulate interruption before/after sending and local persistence
  failures after a confirmed remote success. Only the local write is retried;
  repeated storage failure preserves the uncertainty guard and reports the known ID.

## Isolation

Stage 6 adds mounted component tests with jsdom and React Testing Library:
- File, metadata and request-ID retention are tested with rejected/deferred actions;
  native form reset calls/events must not occur during failed or unknown submissions.
- Polling survives one missing job, stops after bounded failures, and removes installed
  timers on unmount. Empty selection and late-response guards are exercised after rendering.
- Comparison uses full-size, uncropped source/result URLs, with Escape and focus return.
- Studio request receipts outlive deleted jobs; upload fingerprints do not change when
  source files are rechecked/restored. Replayed requests never create another paid job.
- Transfers register the chosen normalized image as its asset's final variant without
  invoking image generation. Deletion/retry/transfer races use synthetic files only.
- Archive restoration is conditional, preserves used state and posted history, and
  never automatically approves or publishes a draft.

DOM tests mock all server actions and do not call the running application. Desktop
screenshot verification was unavailable because the Computer Use runtime failed.

Stage 5 adds synthetic image buffers and in-memory asset/variant records:
- Asset IDs and source/result hashes replace basename matching. Private staging is
  never a valid cache entry; late/cancelled writers cannot activate another owner's result.
- Captions use the selected final image before AI generation. Byte checks repeat before
  commit, approval, hosting, and sending. R2 verifies the exact upload buffer.
- Created and cached variants can complete unbound drafts, but never replace a chosen
  historical variant silently. New attachments revoke approval and increment revision.
- Reject/delete/failure release and reapproval/re-generation acquisition are transactional.
  Archive/discard retain files and posted references. Cross-module cleanup races are covered.
- Expired variation tokens are recovered through real queue/lifecycle entry points.
  Staging cleanup waits for Azure's underlying file work, not just its early rejection.
- HTTP image tests use mocked buffers for signed hash checks and same-buffer resizing.
  Tunnel video digest-to-range-read races and full video probing remain follow-up scope.

Stage 4 exercises real publication policy, planner and interrupted-generation recovery:
- KST activity hours are half-open; feed caps/gaps use dashboard publication history.
  Direct manual calls and pre-send rechecks cannot bypass these rules.
- Old content needs explicit review; migration 13 leaves old freshness fields NULL.
  An unresolved publication is never automatically retried to recover capacity.
- Daily planning is an IMMEDIATE transaction, including the completion marker.
  Settings-read failures fail closed and periodic generation retries missing plans.
- Entire generation operations have a 30-minute lease deadline, including hung
  filesystem promises. Recovery preserves text, releases only unattached reservations,
  and fences late writers/finalizers from newer owners.

Stage 3 adds real client logic behind synthetic fetch/SDK/filesystem responses:
- Threads deadlines include response bodies; reads retry once, while POST and token
  mutation GET requests never auto-retry. Paging retains its credential snapshot.
- Persistent cooldowns cannot erase authentication/access failures, and permissions
  are scoped. Failed save intents do not invalidate observations of unchanged credentials.
- Token metadata, exact expiry, intent/credential races, inactive refresh candidates,
  candidate activation and automatic recovery after cooldown are exercised in memory.
- Claude honors retry prohibitions and disables SDK retry multiplication. Azure's
  operation deadline fences late filesystem completions as well as HTTP responses.
- Logs are checked for nested/encoded credentials in console and SQLite output.

The API and SDK fakes verify local control flow, not live provider compatibility or
an absence of platform enforcement. Existing disk writes already dispatched before
Azure cancellation may still finish; no later step may start or report success.

Every test gets a fresh real `better-sqlite3(':memory:')` database initialized only
from checked-in `src/lib/db/schema.sql`, not the production initializer/migrations.
The SQLite constructor mock accepts only the exact filename `:memory:` before
delegating to the real native constructor (both call and `new` forms). Denials
remain teardown violations even when caught. Only `expectBlockedDatabaseOpen`
can consume one verified SQLite denial, after asserting no native call occurred.
The negative control uses a synthetic OS-temp path without opening/checking it;
native forwarding temporarily throws too, so even a broken filename guard cannot
create that file during the control.
Settings, queue, composer, publisher, API-block checks and job logic are real.
Regression/publisher tests also use real activity logging. SQLite's SQL `now`
remains its real clock; ordered due fixtures use
explicit timestamps and JS timers/Date use a fixed clock.

Vite env loading is disabled: `.env.local` is never loaded. Explicit boundary
aliases resolve production DB/env/clients/media and unrelated job services to a
throwing module unless an explicit mock is registered. Fetch and Node HTTP/HTTPS
request/get throw. A pre-resolve/load plugin also rejects the resolved real DB
initializer, instrumentation and scheduler boot modules, regardless of alias,
relative or absolute spelling. Negative imports assert that plugin rejection and
no native constructor call; the initializer is not evaluated. These guards cover
normal Vitest module imports, not deliberate `vi.importActual('better-sqlite3')`
or raw CommonJS loading to evade mocks.
Attempted forbidden operations recorded by setup also fail teardown if caught.
Publisher async filesystem access throws. Media archival is a no-op spy; hosting,
AI, scanning, token refresh and unrelated jobs throw by default. Generation/reply
tests override only their explicit synthetic dependencies. No cron starts,
Next app boots, real posts, paid AI calls, DB-file writes or media moves occur.
This is a small service-test boundary, not a general-purpose process sandbox.
