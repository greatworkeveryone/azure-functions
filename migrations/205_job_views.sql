-- Migration 205: dbo.JobViews (the "Seen by" log in the job dialog).
--
-- One row each time a signed-in person opens a job, at most one per person and job
-- per 30 minutes (the handler enforces that). It is an append-only log: nothing
-- updates or deletes these rows. It does not touch the job, its events, its
-- acknowledgement fields or anything the reminders and escalations read.
--
-- Additive and re-runnable: one new table and one index, each behind an existence
-- guard. No existing table or value is touched. No GRANT: like every other table the
-- app's service identity reaches it through its database-level read/write roles.
IF OBJECT_ID(N'dbo.JobViews', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.JobViews (
    JobViewID  BIGINT IDENTITY(1,1) NOT NULL,
    JobID      INT                  NOT NULL,
    UserID     INT                  NOT NULL,
    ViewedAt   DATETIME2(3)         NOT NULL CONSTRAINT DF_JobViews_ViewedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_JobViews PRIMARY KEY (JobViewID),
    CONSTRAINT FK_JobViews_Jobs FOREIGN KEY (JobID) REFERENCES dbo.Jobs (JobID),
    CONSTRAINT FK_JobViews_AppUsers FOREIGN KEY (UserID) REFERENCES dbo.AppUsers (UserID)
  );
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_JobViews_Job_User_ViewedAt' AND object_id = OBJECT_ID(N'dbo.JobViews'))
BEGIN
  CREATE INDEX IX_JobViews_Job_User_ViewedAt ON dbo.JobViews (JobID, UserID, ViewedAt DESC);
END
GO
