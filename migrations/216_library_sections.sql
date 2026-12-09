-- Migration 216: library_sections (library redesign LB6: sections with owners).
--
-- Replaces the free-text procedure category with a managed list. Expand only:
--
--   dbo.LibrarySections   one row per section: unique name, optional owner (an AppUsers row), sort order,
--                         archive columns (who, when, why), a ROWVERSION for stale-save checks, created/updated who and when.
--   dbo.LibrarySectionAudit   append-only record of every change to a section and every move of procedures.
--   dbo.Procedures.SectionId  INT NULL REFERENCES dbo.LibrarySections. dbo.Procedures.Category is KEPT, untouched.
--
-- The backfill (one section per distinct existing category, SectionId set only where it is NULL) lives in
-- 217_library_sections_backfill.sql, a migration of its own so it can be reviewed and approved on its own.
--
-- Additive and re-runnable: every object is created only when missing, in a batch of its own. Nothing is
-- deleted or rewritten. RUNBOOK: apply 216 BEFORE the backend build that reads SectionId.

IF OBJECT_ID('dbo.LibrarySections', 'U') IS NULL
  CREATE TABLE dbo.LibrarySections (
    SectionId     INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_LibrarySections PRIMARY KEY,
    Name          NVARCHAR(100) NOT NULL,
    OwnerUserId   INT NULL CONSTRAINT FK_LibrarySections_Owner REFERENCES dbo.AppUsers(UserID),
    SortOrder     INT NOT NULL CONSTRAINT DF_LibrarySections_SortOrder DEFAULT 0,
    ArchivedAt    DATETIME2 NULL,
    ArchivedBy    NVARCHAR(160) NULL,
    ArchiveReason NVARCHAR(500) NULL,
    RowVer        ROWVERSION NOT NULL,
    CreatedAt     DATETIME2 NOT NULL CONSTRAINT DF_LibrarySections_CreatedAt DEFAULT SYSUTCDATETIME(),
    CreatedBy     NVARCHAR(160) NOT NULL,
    UpdatedAt     DATETIME2 NOT NULL CONSTRAINT DF_LibrarySections_UpdatedAt DEFAULT SYSUTCDATETIME(),
    UpdatedBy     NVARCHAR(160) NOT NULL,
    CONSTRAINT UQ_LibrarySections_Name UNIQUE (Name)
  );
GO

IF OBJECT_ID('dbo.LibrarySectionAudit', 'U') IS NULL
  CREATE TABLE dbo.LibrarySectionAudit (
    AuditId    INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_LibrarySectionAudit PRIMARY KEY,
    SectionId  INT NOT NULL CONSTRAINT FK_LibrarySectionAudit_Section REFERENCES dbo.LibrarySections(SectionId),
    Action     VARCHAR(24) NOT NULL,
    DetailJson NVARCHAR(MAX) NOT NULL,
    ActorName  NVARCHAR(160) NOT NULL,
    ActorOid   NVARCHAR(64) NOT NULL,
    CreatedAt  DATETIME2 NOT NULL CONSTRAINT DF_LibrarySectionAudit_CreatedAt DEFAULT SYSUTCDATETIME()
  );
GO

IF COL_LENGTH('dbo.Procedures', 'SectionId') IS NULL
  ALTER TABLE dbo.Procedures ADD SectionId INT NULL
    CONSTRAINT FK_Procedures_LibrarySection REFERENCES dbo.LibrarySections(SectionId);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_Procedures_SectionId' AND object_id = OBJECT_ID('dbo.Procedures'))
  CREATE INDEX IX_Procedures_SectionId ON dbo.Procedures (SectionId);
GO
