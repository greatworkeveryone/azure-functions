-- Migration 222: job_default_assignees (11 Dec 2026): who a new job goes to when nobody is named (package JA).
--
-- One row per job kind (facilities, maintenance, admin). A kind with no row has no named person and, for facilities
-- jobs, uses the building's allocated person. The server never saves a new job unassigned: it resolves the person from
-- here (resolveDefaultAssignee), then the building allocation, then the facilities manager role.
--
--   dbo.JobDefaultAssignees  Kind (primary key), AssigneeUserId (the named person, NULL for none),
--                            UseBuildingAllocation (try the building's allocated person first), Revision (a counter the
--                            screen sends back so a stale save is a 409), who and when.
--
-- Additive and re-runnable: created only when missing, in a batch of its own. No existing row, table or column is touched,
-- and no existing job is rewritten. Apply BEFORE the backend build that reads it (the reader tolerates its absence, so the
-- order is not load-bearing). Number 222 is reserved for feat/job-assignment. Never renumber.

SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF OBJECT_ID(N'dbo.JobDefaultAssignees', N'U') IS NULL
  CREATE TABLE dbo.JobDefaultAssignees (
    Kind                  NVARCHAR(20)  NOT NULL CONSTRAINT PK_JobDefaultAssignees PRIMARY KEY,
    AssigneeUserId        INT           NULL CONSTRAINT FK_JobDefaultAssignees_User REFERENCES dbo.AppUsers (UserID),
    UseBuildingAllocation BIT           NOT NULL CONSTRAINT DF_JobDefaultAssignees_Alloc DEFAULT 1,
    Revision              INT           NOT NULL CONSTRAINT DF_JobDefaultAssignees_Rev DEFAULT 1,
    UpdatedAt             DATETIME2(0)  NOT NULL CONSTRAINT DF_JobDefaultAssignees_At DEFAULT SYSUTCDATETIME(),
    UpdatedBy             NVARCHAR(200) NULL,
    CONSTRAINT CK_JobDefaultAssignees_Kind CHECK (Kind IN (N'facilities', N'maintenance', N'admin'))
  );
GO
