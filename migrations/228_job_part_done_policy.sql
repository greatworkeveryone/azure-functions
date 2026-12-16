-- Migration 228: the job.part_done notice policy (markMyPartDone).
--
-- The person a job is assigned to can tell the job's owner their part is finished. The notice is an attention
-- escalation to that one person (userTarget, never moves up, like quote.attribution_notice) and ends by itself
-- once the job is done or archived. Seeded ON.
--
-- Additive and re-runnable: one MERGE that only inserts a missing row, so an admin's edit (a switch turned off
-- included) is never overwritten. No table is touched. Until it is applied the button still records the note in
-- the job's history; the owner just is not messaged (the route tolerates the policy being absent).
--
-- RUNBOOK: apply by hand on production. Staging applies on deploy.

IF OBJECT_ID(N'dbo.EscalationPolicies', N'U') IS NOT NULL
BEGIN
  MERGE dbo.EscalationPolicies AS target
  USING (VALUES
    (N'job.part_done', N'attention', 0, N'business', N'no', N'[{"userTarget":true}]', 1)
  ) AS source (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active)
    ON target.PolicyKey = source.PolicyKey
  WHEN NOT MATCHED BY TARGET THEN
    INSERT (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active, UpdatedBy)
    VALUES (source.PolicyKey, source.Kind, source.Urgent, source.Clock, source.AutoReescalate, source.Ladder, source.Active, N'migration:228_job_part_done_policy');
END
GO
