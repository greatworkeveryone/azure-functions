-- Migration 204: dbo.UserOverviewVisits (Overview "Since you last looked").
--
-- Remembers, for each person, the last time they opened the Overview, so the
-- Overview can list what other people did on their jobs since then. One row per
-- person; LookedAt is moved forward on each visit. This is a bookmark, not
-- business data: an in-place update of the one timestamp is expected.
--
-- Additive and re-runnable: one new table behind an OBJECT_ID guard. No existing
-- table or value is touched. No GRANT: like every other table the app's service
-- identity reaches it through its database-level read/write roles.
IF OBJECT_ID(N'dbo.UserOverviewVisits', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.UserOverviewVisits (
    UserID    INT          NOT NULL,
    LookedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_UserOverviewVisits_LookedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_UserOverviewVisits PRIMARY KEY (UserID),
    CONSTRAINT FK_UserOverviewVisits_AppUsers FOREIGN KEY (UserID) REFERENCES dbo.AppUsers (UserID)
  );
END
GO
