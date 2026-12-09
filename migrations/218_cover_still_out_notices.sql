-- Migration 218: the one-time notice to a manager that cover is still in place (notes/m2, rule 4).
--
-- A person counts as back only when today is past the end of their recorded leave AND they have signed in
-- since that end date. When their leave ended two or more business days ago and they have not signed in,
-- their manager (or the next person up) is told once, in the app and by email, that cover is still in place.
-- This table is that "once": one row per person and leave end date, never updated, never deleted. A second
-- run, a retry or a second timer instance finds the row and writes nothing, so the manager is never told twice.
--
--   dbo.CoverStillOutNotices   UserId (who is not back), LeaveRequestId and LeaveEndDate (the leave that ended),
--                              NotifiedUserId (the manager told; null when nobody could be), CreatedAt.
--   cover.still_out            the in-app notice policy (attention, the one person told, no automatic
--                              escalation), seeded with MERGE ... WHEN NOT MATCHED only so an admin's edit survives.
--
-- Additive and re-runnable: IF OBJECT_ID / IF NOT EXISTS guards, nothing dropped, deleted or rewritten.
-- RUNBOOK: apply after 177. Dry-run on a restored copy of production first (database-safety rules, section 4).
-- Number 218 is reserved for notes/m2. Never renumber.

SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF OBJECT_ID('dbo.CoverStillOutNotices', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.CoverStillOutNotices (
    NoticeId        INT           IDENTITY(1,1) NOT NULL,
    UserId          INT           NOT NULL,
    LeaveRequestId  INT           NULL,
    LeaveEndDate    DATE          NOT NULL,
    NotifiedUserId  INT           NULL,
    CreatedAt       DATETIME2(3)  NOT NULL CONSTRAINT DF_CoverStillOutNotices_CreatedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_CoverStillOutNotices PRIMARY KEY CLUSTERED (NoticeId),
    CONSTRAINT FK_CoverStillOutNotices_User FOREIGN KEY (UserId) REFERENCES dbo.AppUsers(UserID)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_CoverStillOutNotices_Once' AND object_id = OBJECT_ID('dbo.CoverStillOutNotices'))
  CREATE UNIQUE INDEX UX_CoverStillOutNotices_Once ON dbo.CoverStillOutNotices (UserId, LeaveEndDate);
GO

;WITH Seed (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active) AS (
  SELECT * FROM (VALUES
    (N'cover.still_out', N'attention', 0, N'business', N'no', N'[{"userTarget":true}]', 1)
  ) AS v (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active)
)
MERGE dbo.EscalationPolicies AS target
USING Seed AS source
  ON target.PolicyKey = source.PolicyKey
WHEN NOT MATCHED BY TARGET THEN
  INSERT (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active, UpdatedBy)
  VALUES (source.PolicyKey, source.Kind, source.Urgent, source.Clock, source.AutoReescalate, source.Ladder, source.Active, N'migration:218_cover_still_out_notices');
GO

-- Which covered items are new or changed since the person last looked (notes/m2, handover on return). One row per
-- person: ViewedAt is when they last opened the summary on a visit, BaselineAt the visit before it (what "new" is
-- measured from). Never read by anyone else. Additive; nothing is dropped or rewritten here.
IF OBJECT_ID('dbo.CoverHandbackViews', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.CoverHandbackViews (
    UserId      INT          NOT NULL,
    BaselineAt  DATETIME2(3) NULL,
    ViewedAt    DATETIME2(3) NOT NULL CONSTRAINT DF_CoverHandbackViews_ViewedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_CoverHandbackViews PRIMARY KEY CLUSTERED (UserId),
    CONSTRAINT FK_CoverHandbackViews_User FOREIGN KEY (UserId) REFERENCES dbo.AppUsers(UserID)
  );
END
GO

-- The in-app notice to whoever sent an item that the cover timer moved to a cover (notes/m2: never a silent redirect).
-- Attention, the one person told, no moving up. Once per move: its subject is the cover ledger row. Seeded with
-- MERGE ... WHEN NOT MATCHED only, so an admin's edit survives.
;WITH Seed (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active) AS (
  SELECT * FROM (VALUES
    (N'cover.sender_told', N'attention', 0, N'business', N'no', N'[{"userTarget":true}]', 1)
  ) AS v (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active)
)
MERGE dbo.EscalationPolicies AS target
USING Seed AS source
  ON target.PolicyKey = source.PolicyKey
WHEN NOT MATCHED BY TARGET THEN
  INSERT (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active, UpdatedBy)
  VALUES (source.PolicyKey, source.Kind, source.Urgent, source.Clock, source.AutoReescalate, source.Ladder, source.Active, N'migration:218_cover_still_out_notices');
GO
