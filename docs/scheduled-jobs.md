# Scheduled jobs (Build 50)

Developer-facing. LockonDocs scheduled work runs from cron-job.org, calling secured endpoints in the app. The previous AI agent scheduled tasks are kept paused (not deleted) for rollback. Nothing here is shared with Kids4Fitness, Barnwell or the Eazi Partner Platform: separate endpoints, secrets, database lease rows and cron-job.org jobs.

## Jobs

| cron-job.org job | Endpoint (POST) | Secret in .env | Schedule (Europe/London) | Work |
|---|---|---|---|---|
| 9024075 LockonDocs - Daily reminder emails - LD | /api/cron/reminders | CRON_SECRET_REMINDERS | 20:30, 20:45, 21:30, 21:45 | Sends due "expiring soon" (30 days) and "expired" reminder emails. First call does the work, later calls catch up anything left or return zero. |
| 9024076 LockonDocs - Daily storage verification - LD | /api/cron/storage-verify | CRON_SECRET_STORAGE_VERIFY | 15:00, 15:15, 15:30 | Read-only document count, total bytes and distinct users, plus a rotating spot check that 20 stored files still exist. Records one BackupLog "storage" row per London day; later calls that day are skipped. |
| 9022053 LockonDocs - Daily reminder dispatch (legacy) - LD | /api/reminders/dispatch | CRON_SECRET (old) | 20:30 | Old reminder trigger. Live until the deploy gate below, then disabled and kept for rollback. |

Not moved: the weekly GitHub code backup (previous task 16e6cf5bb3, Sundays 15:00). It needs a filesystem, git and a GitHub token, which the deployed app does not have, so it cannot be an HTTP call. It stays on its existing scheduler. Options to retire that cost later: a GitHub Actions workflow or a manual backup before each deploy.

All jobs: POST, 30-second request timeout, response saving on, email alerts on failure (after 1 failure), on recovery (success after failure) and on auto-disable.

## Security

- One secret per job, 48 random characters, server-side only in .env. A secret shorter than 32 characters makes the endpoint refuse with 503 `not_configured`.
- Sent as `Authorization: Bearer <secret>`. Both sides are SHA-256 hashed then compared with `timingSafeEqual`, so comparison time does not leak the secret. Missing, wrong, truncated or another job's secret all give 401.
- POST only (GET and other methods give 405). Responses are `no-store`.
- Responses and audit records carry counts only: no names, emails, file names or storage paths.
- Test headers (`x-cron-dry-run`, `x-cron-test-user`) are ignored in the production build, so the live site always runs live. In the preview they still need the secret.
- Storage verification only reads documents and checks object existence (HeadObject). It cannot change or delete files.

## Robustness

- **No overlap:** each job claims a row in the `CronLease` table with one atomic insert-or-update. A second call while the lease is held returns 200 `{ok:true, skipped:"already_running"}`, which never counts towards cron-job.org's auto-disable. The lease lasts 45 seconds, so a call that dies mid-run frees the job before the next catch-up.
- **Short chunks:** each call stops starting new work after 18 seconds (well inside the 30-second limit) and reports `remaining`. The catch-up calls continue from there.
- **No double sends:** a reminder document is claimed (its sent flag set, only if still empty and the expiry date is unchanged) before the email goes out. If the send fails the claim is undone and the failure logged. A document with a failed send in the last 20 hours is deferred, so a broken mail provider is not hammered. Repeat and overlapping calls were tested to send exactly once.
- **Once a day:** storage verification records the London date and skips if today's result exists. A failed run is logged as failed and retried by the next catch-up.
- **Alerting status codes:** 502 when every reminder send failed or a spot-checked file is missing, 500 on an unexpected error. These trigger cron-job.org failure emails.

## Monitoring

- cron-job.org emails failures, recoveries and auto-disables to the account owner. Saved responses show the counts for each call.
- Admin Backups screen: one "storage" row per day (meta source `cron-job.org`).
- Admin email log: every reminder email, sent or failed.
- Audit log: `cron.reminders.run` and `cron.storage-verify.run` entries with counts.
- `CronLease` table: last start, finish, status and summary per job.
- Daily check worth doing for the first week after cut-over: one successful reminder call and one storage row per day.

## Secret rotation

1. Generate a new 48-character random value and set it in .env (for example CRON_SECRET_REMINDERS).
2. Deploy.
3. Straight after the deploy, update the job's Authorization header in cron-job.org to `Bearer <new value>` (PATCH the job, or edit it in the dashboard).
4. Run the job once ("Test run" in cron-job.org) and confirm 200.
Between steps 2 and 3 calls get 401; keep the gap short and away from the scheduled times. Rotate at once if a secret may have leaked, otherwise yearly.

## Domain change

The endpoints have no hard-coded host. After a domain move, change the URL of each LockonDocs job in cron-job.org to the new host, keep the same path and header, and run each once to confirm 200. Leave the old host's jobs disabled until the new ones succeed.

## Deploy gate (cut-over)

The new jobs stay disabled until their endpoints are live. The legacy job and the new reminders job must never be enabled together, because the old route does not claim documents before sending.

1. Richard approves and deploys to vault.lockondocs.app (outside 15:00 to 15:30 and 20:30 to 21:45).
2. In cron-job.org, "Test run" 9024076 (storage). Expect 200 and a new storage row in Admin Backups. Then enable it.
3. Pause the previous storage verification task (daeb54235). Do not delete it.
4. Disable legacy 9022053, then enable 9024075. Optionally "Test run" 9024075: if today's reminders already went out it returns zero sends.
5. The previous reminder task (4e3f48253) was already paused before Build 50. Leave it paused.
6. Next day, confirm one reminder call with status 200 and one storage row.

## Rollback

- Reminders: disable 9024075 and re-enable 9022053 (old route and CRON_SECRET are kept). Last resort: resume task 4e3f48253.
- Storage: disable 9024076 and resume task daeb54235 (old ingest route and BACKUP_INGEST_SECRET are kept).
- Code: restore the Build 49 checkpoint. The `CronLease` table is additive and harmless if left in place.

## Risk plan

| Risk | Effect | Mitigation |
|---|---|---|
| Both reminder triggers enabled | Possible duplicate emails | Deploy gate order: disable legacy first. New route claims before sending. |
| Reminder run longer than 30 seconds | Some emails late | 18-second chunks, three catch-up calls the same evening. |
| Mail provider outage | Reminders unsent | Claim undone on failure, retried next day, 502 triggers alert. |
| Secret leaked | Someone can trigger a run | Runs are idempotent and return counts only. Rotate the secret. |
| cron-job.org outage or auto-disable | Job does not run | Failure and auto-disable emails. Catch-ups reduce misses. Rollback to the previous tasks. |
| Overlapping or retried calls | Double processing | Database lease and per-document claims, tested. |
| Database or storage slow | Timeouts | 4-second per-file timeout, small batches, lease expiry frees the job. |
| Domain change | 404s or failures | Update job URLs, see Domain change. |
| Storage spot check finds a missing file | Possible data loss | 502 and alert. Investigate the file in storage before anything else. |
| GitHub backup stays on the old scheduler | That cost remains | Planned move to GitHub Actions or manual backups. |
