# Scheduling Accuracy Follow-Up

This pass addresses chronological reservation selection, stale scheduler selections and underfilled feasible plans. It preserves the earlier safety work and does not enable scheduling or perform live generation/publication during validation.

## Time Comparisons

- Due-post selection, scheduler slot selection and interrupted-publication recovery now compare numeric instants, not timestamp strings. Candidate cutoffs retain milliseconds.
- Shared SQL normalization handles UTC `Z`, fractional seconds, legacy space-separated timestamps, colon/compact timezone offsets and surrounding spaces. It is used in the relevant reservation selection, approval, timeline, daily-count and gap queries without rewriting stored values.
- Invalid non-null publication schedules, including empty strings, reach the review gate rather than disappearing or behaving like unscheduled posts. Invalid automatic empty-slot times can be closed with a guarded update. An invalid publishing timestamp is quarantined as uncertain, not automatically retransmitted.
- Future reservations survive explicit approval even when stored with a compact offset. Existing unchecked-first fairness, per-cycle limits and ID tie-breaking remain.

## Generation Claims

- The scheduler captures a selected slot's revision and raw schedule identity. The generator rechecks both inside the IMMEDIATE transaction that acquires its lease.
- The current clock must be within the inclusive window from 30 minutes before the reservation to 120 minutes after it. Exactly the stale boundary is eligible; one millisecond past it is not.
- Scheduler claims also require an empty ordinary draft, no attachments or existing container, no active generation/uncertainty, and fewer than three attempts. A mismatch skips without acquiring a lease, reserving media or calling AI.
- The scheduler rechecks each selected slot after waiting for earlier generation. Closing a stale/invalid slot uses revision/schedule/content/ownership guards and logs success only when the row actually changed.
- Manual unscheduled generation keeps its existing behavior because the new selection guard is scheduler-specific. A generation that started within its eligible window is not cancelled merely for crossing that boundary while it runs; the existing generation deadline and final publication gates still apply.

## Feasible Daily Plans

If randomized placement underfills, tentative choices are discarded and earliest-feasible placement is recomputed from scratch. Fixed reservations and actual publication spacing remain in force, including sub-minute timing. A feasible `[08:00,09:00)` plan with a 59-minute gap can therefore contain both 08:00 and 08:59 rather than being blocked by an initial 08:30 draw.

Already committed daily plans are not rerolled or moved. Truly insufficient remaining windows still create only what fits, with a warning and the normal atomic day marker. Placement remains minute-granular.

## Verification

- Full isolated suite: **1,763 tests in 55 files passed**, with full typecheck, lint and whitespace checks.
- Red-to-green coverage includes differing timestamp formats, millisecond boundaries, changed/revised/expired waiting selections, attempt limits, guarded stale closure, compact-offset future approval, timeline/count/gap consistency and deterministic planner fallback.
- Existing manual-generation, publisher fairness, interrupted generation, unknown-outcome, and media integrity regressions remain passing.
- No historical schedules were rewritten and no real model/API operation was needed. Tests establish local control flow, not end-to-end production timing under every clock or provider failure.

## Deployment on 2026-09-23

- Confirmed zero active persisted publishing/generation/variation/Studio jobs and automatic approval OFF, then stopped the single loopback server.
- Cold backup: `~/threads_auto_backups/20260923-schedule-accuracy/project.tgz`, under the existing owner-only, unencrypted local-backup policy. SHA-256: `919ec2423ecbea131a7c33f698bfbba84440c53dee855f4b85b4393c8630f947`.
- Extracted files matched the stopped source; copied DB integrity and foreign-key checks passed. No schema migration was needed; schema remains 19.
- Production build passed and the server restarted on `127.0.0.1:4830` with `ENABLE_SCHEDULER=0`. Queue/settings returned HTTP 200. All 16 original business tables matched the backup; boot logs are expected to differ.
- No live planning/generation/publication job, token/configuration change, production restore, commit or push was performed. Existing schedules were not rerolled or moved.
