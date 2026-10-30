# Local Operations

This is a manual runbook for one Mac, one app process and one project root. Commands below are operator instructions, not actions performed by this documentation change. Live restore, scheduler activation, token changes, paid generation, publication, commits and pushes each require separate approval.

## Runtime and Scope

Use Node **22.23.1** and `npm ci` with the matching `package-lock.json`. Stage 11 prepared manifest/lockfile patches (Next 15.5.25, sharp 0.35.4 and selected transitive patches). Stage 12 preparation installed and verified them on 2026-09-21 after an approved stopped maintenance window; see the execution record below. For future updates, tests against an old installation still do not establish compatibility with a new lockfile.

| Check | Boundary |
|---|---|
| Source/doc review, lint, TypeScript | Static checks; do not start the app or import its initializer |
| `npm test` | Isolated fixtures/mocks; see [test boundaries](../tests/README.md). Not live provider verification |
| `node scripts/check-local.mjs` | Loads local environment files and opens the real DB read-only; no remote calls by default. Not permitted under a no-secret-read/no-DB-open scope |
| `node scripts/check-local.mjs --remote` | Explicit external reads of Threads and R2 HEAD, plus local DB/env access. Does not prove object upload/download or live publication |
| Build or app/page startup | Not an offline/read-only check. Google font downloads may need network; app initialization migrates/seeds DB; home rendering can call the quota API |

The local checker reports its loaded configuration, not the running server's effective environment. Its attachment existence checks do not validate all media hashes, Studio files or receipts. Do not use `--remote` or repeatedly open real pages as an implicit health check.

Turning the scheduler off (Settings → 운영, stored in the DB as `scheduler_enabled`) disables cron registration, not manual actions, page writes or all outbound requests. Mock mode (`threads_mock`) only mocks Threads behavior; it is neither a network sandbox nor a safe way to test publication against production records.

## Stop Before Maintenance

1. Record the exact absolute project root, code revision, Node version and current start method. Set `ROOT` to that absolute path before using the commands below. Pause other editors/agents so code and data do not change during the backup.
2. Stop new UI actions and Finder imports. Let active publication, AI generation, upload, transfer and deletion finish where possible. Record unresolved operations without exposing credentials; a stopped request can still have succeeded remotely.
3. Stop the owning process manager and prevent automatic restart. For an existing PM2 service named `threads-auto`, use `pm2 stop threads-auto`; keep it stopped throughout maintenance and do not reboot/resurrect it. For an existing launchd service, use `launchctl bootout gui/$(id -u)/com.threadsauto.app`. Use only the manager actually configured; adapt the name if different.
4. Stop any foreground dev/start process too. Check the manager status and `lsof -nP -iTCP:4830 -sTCP:LISTEN`; inspect `lsof "$ROOT/data/app.db" "$ROOT/data/app.db-wal"` if present. Port absence alone does not prove there are no background file writers. Stop all processes using this DB/media tree before copying, including processes on another port.
5. Keep all writers and restart mechanisms stopped until the coordinated backup is complete. Changing `.env.local` alone does not stop an already running scheduler.

Do not install a second manager or run dev and production together. Cron `noOverlap` and global HMR guards are process-local. For an existing managed service, preserve its absolute working directory, Node/npm executable paths and environment configuration privately; launchd does not load the login shell profile.

## Cold Backup

SQLite uses WAL (`src/lib/db/index.ts`). Committed transactions may still be in `data/app.db-wal`. **Never copy only `app.db` from a live app, or sequentially copy the live DB/WAL/SHM as if that were an atomic snapshot.** Do not delete WAL or force a checkpoint as a backup shortcut. SHM is reconstructible coordination state, not a substitute for WAL.

After all writers are stopped, preserve the database and any remaining matching sidecars together with the rest of the project. Copy all of these in the same stopped interval:

- `data/`, including `app.db` and any `app.db-wal`, `app.db-shm` or journal still present. Logs may contain historical sensitive data.
- The entire `media/` tree, including hidden entries, `uploads`, `generated`, Studio `_source` and output subfolders, and legacy `ready`, `blocked`, `used`, `trash` contents. Do not treat variants as disposable cache.
- `.env.local` and any other environment files actually used, plus any external service configuration needed to reproduce the environment.
- The complete working code/configuration, schema and migrations, `package.json`, lockfile, and **untracked or uncommitted stage files**. Git history or `git archive` alone is not a working-state backup. A worktree's `.git` pointer also does not contain its parent repository history.

The DB includes access tokens, inactive refresh candidates, the media signing secret, private content and possibly older unredacted logs. Store backups **outside the repository**, on a private encrypted volume or encrypted backup destination with restricted access. A `.tgz` is compressed, **not encrypted**. Do not upload backup files as Git/CI artifacts. Keep another protected copy off the machine.

Example for an already mounted private encrypted destination, only after the stop checks above. Replace both example paths; use a new backup directory each time. The archive command reads files without evaluating app code or opening a SQLite connection:

```bash
ROOT="/Users/yourname/workspace/threads_auto"
BACKUP="/Volumes/PrivateBackup/threads-auto-YYYYMMDD-HHMMSS"
ls -ld "$ROOT" "/Volumes/PrivateBackup" &&
umask 077 &&
mkdir "$BACKUP" &&
tar --exclude='./node_modules' --exclude='./.next' \
  -czf "$BACKUP/project.tgz" -C "$ROOT" . &&
shasum -a 256 "$BACKUP/project.tgz"
```

Stop on any archive error or changed-file warning. Record the archive checksum privately with backup time, original absolute root, Node version, code revision and whether uncommitted/untracked files were included. Never put credential values in the manifest. Preserve external service configuration in the same protected backup. Dependency installation and `.next` are reproducible outputs, not substitutes for the matching code and lockfile.

SQLite's `.backup` command can create a consistent online **DB-only** snapshot, but it does not coordinate media files, Studio deletion or code/environment changes. This runbook deliberately uses a cold whole-project backup instead.

## Verify a Disposable Copy

Do not start Next.js or import `getDb()` to verify a backup: the production initializer applies migrations and seeds values. Keep the archive unchanged and verify an extracted disposable copy. These commands open **only the copied DB** and require approval for that local-data access:

```bash
mkdir "$BACKUP/verify" &&
tar -xzf "$BACKUP/project.tgz" -C "$BACKUP/verify" &&
test -f "$BACKUP/verify/data/app.db" &&
sqlite3 "$BACKUP/verify/data/app.db" \
  'PRAGMA integrity_check; PRAGMA foreign_key_check; PRAGMA user_version;'
```

Run each step only if the previous step succeeded. The directory must be new/empty, and the DB must exist before invoking sqlite3. Matching WAL/sidecars must be extracted with it. SQLite may recover/checkpoint or recreate sidecars **on this disposable copy**, so use a writable private directory, not the only backup.

Expect `integrity_check` to return `ok`, `foreign_key_check` to return no violation rows, and a schema version compatible with the saved code (migrations through 16 after stages 1-10). A lower version is not permission to migrate production during verification. Preserve the result privately; do not dump settings or content.

DB integrity alone does not prove a complete restore. Check the archive's checksum and extraction, required code/env files, and all referenced original/variant/Studio files against the copy, including stored hashes where available. Stored paths are absolute: map the original root to the extracted root for this check, **do not follow them into production or rewrite the DB**. If reference/hash verification is not performed, record that limitation rather than calling the backup fully verified.

## Restore to the Same Root

DB/media locations derive from `process.cwd()`, and stored media/Studio paths are absolute. Restore to the **exact original absolute project root**, including its directory name. Relocation is a separate reviewed migration; a new clone plus rescan or global SQL replacement is not a supported restore procedure.

1. Obtain separate approval for live restore. Stop all writers/restart mechanisms again. Make and retain a new cold backup of the current state before replacing anything, even if it appears broken.
2. Verify the chosen archive and extract it into a **new empty staging directory**. Never extract over the live tree or merge a restored DB with existing WAL/SHM. Perform the disposable-copy checks above without booting the app.
3. Preserve the displaced current tree separately. Place the staged project at the original absolute root only after verification and approval. Keep the archive, current-state backup and old tree intact; do not leave an old unrelated WAL beside the restored DB.
4. Check ownership/permissions and the manager's working directory. The scheduler switch now lives in the DB, so a restored DB can start the scheduler on boot. Before any app start run `sqlite3 data/app.db "INSERT INTO settings(key,value) VALUES('scheduler_enabled','false') ON CONFLICT(key) DO UPDATE SET value='false'"`. Do not start from the staging path: that can create a different DB and invalidate media paths.
5. Review activity since the backup before allowing any manual generation, upload retry, approval, publication or token change. Restore does not roll back Threads, Azure charges or R2 objects. A token restored from backup may no longer be usable.
6. Only after approval, install/build/start using the matching code and lockfile as below, with scheduling disabled. This first startup can migrate/write the restored DB. Review the pending/approved queue, unresolved jobs and missing media before requesting any later activation.

An old backup can lose a successful publication ID or its `publication_uncertain` guard and make already-sent content look eligible again. It can also lose `studio_requests` receipts, upload `import_key`/`import_fingerprint`, and Studio transfer history, allowing duplicate paid work or imports. **Do not clear, rebuild or selectively omit those records.** Reconcile with preserved current state and separately approved remote evidence; never assume a restored pending row is safe to resend.

## Install and Run After Backup

Run from the exact project root, while the old server is stopped. `npm ci` replaces dependencies and may use network/install scripts; `next build` can fetch fonts. Neither is a no-network verification step.

```bash
node --version
npm ci
npm test
npm run lint
npm run typecheck
sqlite3 data/app.db "INSERT INTO settings(key,value) VALUES('scheduler_enabled','false') ON CONFLICT(key) DO UPDATE SET value='false'"
npm run build
npm start -- --hostname 127.0.0.1
```

Proceed only when each preceding command succeeds and the installation/start is approved. For isolated checks, use a separate code-only directory without production env/data/media. Do not interpret success with the previously installed packages as validation of the newly patched lockfile.

Start in the foreground first. If later using an existing process manager, stop the foreground instance before starting the managed instance. Bind service operation to the same root and one process. Keep the dashboard local; a public tunnel exposes more than a media URL, and HMAC media signatures do not authenticate the whole dashboard.

Environment-only changes normally require restart, not a new build; code/dependency changes require rebuilding. Effective `process.env` may override `.env.local`, and a manager may retain old environment values. Verify the effective scheduler state, not only the file. The DB initializer checks migrations even on reused HMR connections; migrations are writes, not a backup strategy.

Scheduler activation is a **separate decision**, not the last automatic step here. It immediately checks local interrupted publishing/generation and today's plan, then periodic jobs can publish already-approved content even with automatic approval OFF. Sleeping Macs do not run cron; old slots/content may be rejected or returned for review rather than silently replayed.

## Unresolved Operations

- Publication: do not retry, delete/recreate or clear uncertainty flags after an ambiguous response. Stale `publishing` rows older than 30 minutes become guarded failures on scheduler startup/publish ticks; this does not run automatically while the scheduler is disabled. Do not enable it just to trigger recovery.
- Proven publication: the Posts recovery UI accepts an existing Threads identifier after explicit visual confirmation, checks ownership/content/type/time/reply target via read-only API calls, and links the local record without publishing. It refuses actively publishing rows. Evidence is limited to the recent owned list (up to 150); remote attachment bytes and historical dispatch-account provenance are not proven.
- Insufficient evidence: leave protection in place and escalate. Not finding a post does not prove it was never sent. There is no general safe "clear uncertainty and resend" operation.
- Studio: stale jobs are invalidated through Studio entry points after their 20-minute workflow limit, not automatically reissued. Explicit retry can incur another charge. Deletion intent/receipts survive so interrupted deletion must not be bypassed to resume generation or transfer.
- R2: delayed cleanup uses an in-process timer and can be lost on restart. URL expiry does not delete an object. R2 is hosting, not a complete backup of originals, Studio or DB state.

Following these instructions is not proof of successful restoration. Record actual checks and remaining gaps separately; do not activate automation or commit/push as part of maintenance.

## Execution Record: 2026-09-21

- User approved stopping, backup, patch installation/build and scheduler-OFF restart. Real posting remained excluded.
- FileVault was OFF. After the risk explanation, the user explicitly chose an unencrypted, permission-restricted local backup instead of an encrypted destination. This is an exception for this run, not equivalent to encrypted/off-device backup protection.
- Backup directory: `~/threads_auto_backups/20260921-stage12` (0700), with `project.tgz` (0600, 138120694 bytes), `MANIFEST.md` and a private disposable `verify/` extraction.
- Archive SHA-256: `f1757765fc330732857e03d96c5bcfe02616b2aa9897e642e42f0d004e704d6a`.
- The development server stopped cleanly; there were no active generation/publication/variation/Studio jobs or remaining DB holders. The cold archive includes matching WAL and untracked code. A byte comparison against the stopped source passed, excluding only node_modules/.next.
- Copied DB integrity passed, with no foreign-key violations and schema 16. It contains 23 posts and 266 media assets; Studio jobs/requests are empty. This is not a live restore drill or a complete validation of stored media hashes.
- `npm ci --no-audit` installed Next 15.5.25, sharp 0.35.4, PostCSS 8.5.28, nanoid 3.3.19 and js-yaml 4.3.2. `npm audit` reported zero known vulnerabilities. All 1,238 tests in 42 files, full lint, typecheck and production build passed.
- Started with `ENABLE_SCHEDULER=0 NEXT_TELEMETRY_DISABLED=1 npm start -- --hostname 127.0.0.1`, detached with nohup. Only loopback port 4830 is bound. This is not a PM2/launchd/autostart registration; it will not automatically resume after logout/reboot/failure as a managed service.
- Runtime log: `~/threads_auto_backups/20260921-stage12/server.log`. It is separate from the immutable archive. To stop later, identify the current listener and parent with `lsof`/`ps` and terminate only the confirmed app process gracefully; do not reuse an old recorded PID blindly.
- Settings/posts/queue returned HTTP 200 without opening the quota-fetching home page. Boot log confirms scheduler disabled. Business-table SHA3 digests match the backup (posts, attachments, settings, media, Studio, replies, personas, metrics and legacy candidates); boot logs/SQLite sequences are not part of that comparison.
- Existing approved posts #136/#138/#139/#142/#143 and pending photo post #144 remain unchanged. Its missing final variants were not generated. Automatic approval remains OFF, and no manual publication or real AI/Threads/R2 operation was performed.
- Remote access in maintenance was package installation/audit and any build font downloads, not live provider validation. No production restore, commit or push occurred. Browser visual/end-to-end validation remains outstanding.
