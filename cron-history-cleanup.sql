-- Database over the free 0.5 GB (Dec 14 2026: 496 MB, 468 MB of it cron.job_run_details).
-- pg_cron logs every run forever. process-scheduled-invoices and publish-scheduled-announcements run every minute,
-- so each had 222,766 rows (~119 MB) since July. Keep 7 days of history and clear the rest every night.
-- Only cron's own run log is touched — no hub data.

-- 1. Clear history older than 7 days.
delete from cron.job_run_details where start_time < now() - interval '7 days';

-- 2. Nightly cleanup (3:30 AM UTC). cron.schedule with the same name updates the job, so this is safe to re-run.
select cron.schedule(
  'cleanup-cron-history',
  '30 3 * * *',
  $$delete from cron.job_run_details where start_time < now() - interval '7 days'$$
);

-- 3. Run this ON ITS OWN, as a separate query, after the delete. Deleting rows doesn't shrink the table on disk;
--    VACUUM FULL rewrites it so the space is returned and the usage meter drops. It can't run inside a transaction.
-- vacuum full cron.job_run_details;
