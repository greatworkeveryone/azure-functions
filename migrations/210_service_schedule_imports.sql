-- Migration 210: dbo.ServiceScheduleImports, dbo.ServiceScheduleImportItems and dbo.ServiceScheduleImportActions
-- (service schedule bulk import: history, undo and put-back; mirrors 207 and 208 for keys).
--
-- A schedule import used to leave no record: nothing said that it happened, which schedules it made, or how to
-- take it back. Now:
--   dbo.ServiceScheduleImports        one row per import that created at least one schedule: file name, SHA-256 of
--                                     the file (the same file is not applied twice), counts, who and when, and the
--                                     latest undo and put-back.
--   dbo.ServiceScheduleImportItems    one row per schedule the import created, with the schedule's RowVersion as the
--                                     import left it (VersionAtImport). Undo archives a schedule only while that is
--                                     unchanged, and records the RowVersion the archive left (UndoneVersion), which
--                                     the put-back compares against.
--   dbo.ServiceScheduleImportActions  append-only: every undo and put-back that changed a schedule.
--
-- RUNBOOK: apply 210 BEFORE the backend build that reads it is deployed. Without it importServiceSchedules (not a
-- dry run), getServiceScheduleImports, undoServiceScheduleImport and redoServiceScheduleImport return 500 (invalid
-- object name); an import, undo or put-back that fails this way is rolled back whole.
--
-- Additive and re-runnable: three new tables and two indexes, each behind an existence guard. No existing table or
-- value is touched. No GRANT, as for 207 and 208.
IF OBJECT_ID(N'dbo.ServiceScheduleImports', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.ServiceScheduleImports (
    Id              INT IDENTITY(1,1) NOT NULL,
    FileName        NVARCHAR(260)     NOT NULL,
    FileSha256      CHAR(64)          NOT NULL,
    [RowCount]      INT               NOT NULL,
    CreatedCount    INT               NOT NULL CONSTRAINT DF_SSImports_CreatedCount DEFAULT 0,
    SkippedCount    INT               NOT NULL CONSTRAINT DF_SSImports_SkippedCount DEFAULT 0,
    ImportedById    NVARCHAR(200)     NOT NULL,
    ImportedByName  NVARCHAR(200)     NOT NULL,
    ImportedAt      DATETIME2(3)      NOT NULL CONSTRAINT DF_SSImports_ImportedAt DEFAULT SYSUTCDATETIME(),
    UndoneAt        DATETIME2(3)      NULL,
    UndoneById      NVARCHAR(200)     NULL,
    UndoneByName    NVARCHAR(200)     NULL,
    UndoneCount     INT               NULL,
    RedoneAt        DATETIME2(3)      NULL,
    RedoneById      NVARCHAR(200)     NULL,
    RedoneByName    NVARCHAR(200)     NULL,
    CONSTRAINT PK_ServiceScheduleImports PRIMARY KEY (Id)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ServiceScheduleImports_FileSha256' AND object_id = OBJECT_ID(N'dbo.ServiceScheduleImports'))
  CREATE INDEX IX_ServiceScheduleImports_FileSha256 ON dbo.ServiceScheduleImports (FileSha256, ImportedAt DESC);
GO

IF OBJECT_ID(N'dbo.ServiceScheduleImportItems', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.ServiceScheduleImportItems (
    Id                INT IDENTITY(1,1) NOT NULL,
    ImportId          INT               NOT NULL,
    ServiceScheduleId INT               NOT NULL,
    VersionAtImport   BINARY(8)         NOT NULL,
    UndoneAt          DATETIME2(3)      NULL,
    UndoneVersion     BINARY(8)         NULL,
    CONSTRAINT PK_ServiceScheduleImportItems PRIMARY KEY (Id),
    CONSTRAINT FK_SSImportItems_Imports FOREIGN KEY (ImportId) REFERENCES dbo.ServiceScheduleImports (Id),
    CONSTRAINT FK_SSImportItems_Schedules FOREIGN KEY (ServiceScheduleId) REFERENCES dbo.ServiceSchedules (ServiceScheduleId),
    CONSTRAINT UQ_SSImportItems_Schedule UNIQUE (ServiceScheduleId)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_SSImportItems_Import' AND object_id = OBJECT_ID(N'dbo.ServiceScheduleImportItems'))
  CREATE INDEX IX_SSImportItems_Import ON dbo.ServiceScheduleImportItems (ImportId);
GO

IF OBJECT_ID(N'dbo.ServiceScheduleImportActions', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.ServiceScheduleImportActions (
    Id             INT IDENTITY(1,1) NOT NULL,
    ImportId       INT               NOT NULL,
    Action         VARCHAR(10)       NOT NULL,
    ScheduleCount  INT               NOT NULL,
    LeftAloneCount INT               NOT NULL,
    ActedById      NVARCHAR(200)     NOT NULL,
    ActedByName    NVARCHAR(200)     NOT NULL,
    ActedAt        DATETIME2(3)      NOT NULL CONSTRAINT DF_SSImportActions_ActedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_ServiceScheduleImportActions PRIMARY KEY (Id),
    CONSTRAINT CK_SSImportActions_Action CHECK (Action IN ('undo', 'redo')),
    CONSTRAINT FK_SSImportActions_Imports FOREIGN KEY (ImportId) REFERENCES dbo.ServiceScheduleImports (Id)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_SSImportActions_ImportId' AND object_id = OBJECT_ID(N'dbo.ServiceScheduleImportActions'))
  CREATE INDEX IX_SSImportActions_ImportId ON dbo.ServiceScheduleImportActions (ImportId, ActedAt);
GO
