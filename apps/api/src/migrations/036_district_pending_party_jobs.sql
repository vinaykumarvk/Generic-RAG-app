-- Allow district batch jobs that fetch pending eCourts cases by party name.

ALTER TABLE district_batch_job
  DROP CONSTRAINT IF EXISTS district_batch_job_job_type_check;

ALTER TABLE district_batch_job
  ADD CONSTRAINT district_batch_job_job_type_check
  CHECK (job_type IN ('seed','discover','process','pending_party'));

INSERT INTO schema_migration (version, name) VALUES (36, '036_district_pending_party_jobs')
ON CONFLICT DO NOTHING;
