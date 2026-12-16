-- Migration 226: job_events_eventtype_index (EFF-7, Dec 2026): an index for the per-row "raised by staff" lookup.
--
-- Every job read (getJobs, getJob, the upsert reads) runs, per row:
--   EXISTS (SELECT 1 FROM dbo.JobEvents WHERE JobID = x AND EventType = 'raised_by_staff')
-- The only JobEvents index is IX_JobEvents_JobID (005), so each probe reads all of that job's events and filters. This
-- index lets it seek on (JobID, EventType). Cost of the old shape grows with event history; this one does not.
--
-- Additive: one nonclustered index, created only when missing, built ONLINE so reads and writes continue. No table,
-- column or row is touched, and nothing reads the index by name, so the code does not care whether it exists (without
-- it the queries run exactly as before, only slower). RUNBOOK: apply after 222. Dry-run on a restored copy of production
-- first (database-safety rules, section 4) and note the time taken; if the plan for getJobs does not use the index
-- (SET STATISTICS IO ON), drop nothing: leave it and report. Number 226 is reserved for sweep/eff. Never renumber.

SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_JobEvents_Job_EventType' AND object_id = OBJECT_ID(N'dbo.JobEvents'))
  CREATE NONCLUSTERED INDEX IX_JobEvents_Job_EventType
    ON dbo.JobEvents (JobID, EventType)
    WITH (ONLINE = ON);
GO
