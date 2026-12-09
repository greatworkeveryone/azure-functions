-- Migration 214: inspection_reason (post-event inspections).
--
-- An inspection can be coded as "after an event" so a disaster's jobs are raised through the inspection
-- pathway instead of by hand. Columns on dbo.Inspections:
--
--   Reason        VARCHAR(16) NOT NULL DEFAULT 'routine'   'routine' | 'post_event' (CHECK)
--   EventLabel    NVARCHAR(120) NULL                       what happened, e.g. "Cyclone, 12 Dec"
--   MajorEventId  INT NULL REFERENCES dbo.MajorEvents      optional link to a major event
--
-- Additive and re-runnable: each column is added only when missing, in a batch of its own. Existing rows
-- read as 'routine' through the default; no existing value is touched.
--
-- RUNBOOK: apply 214 BEFORE the backend build that reads these columns is deployed (the inspection read
-- and the job read select them). Requires dbo.MajorEvents (migration 152).

IF COL_LENGTH('dbo.Inspections', 'Reason') IS NULL
  ALTER TABLE dbo.Inspections ADD Reason VARCHAR(16) NOT NULL
    CONSTRAINT DF_Inspections_Reason DEFAULT 'routine'
    CONSTRAINT CK_Inspections_Reason CHECK (Reason IN ('routine','post_event'));
GO

IF COL_LENGTH('dbo.Inspections', 'EventLabel') IS NULL
  ALTER TABLE dbo.Inspections ADD EventLabel NVARCHAR(120) NULL;
GO

IF COL_LENGTH('dbo.Inspections', 'MajorEventId') IS NULL
  ALTER TABLE dbo.Inspections ADD MajorEventId INT NULL
    CONSTRAINT FK_Inspections_MajorEvent REFERENCES dbo.MajorEvents(EventId);
GO
