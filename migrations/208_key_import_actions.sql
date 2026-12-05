-- Migration 208: dbo.KeyImportActions (a durable record of every undo and put-back of a key import).
--
-- dbo.KeyImports keeps only the LATEST undo and the LATEST put-back. This table keeps every one:
-- who, when, how many keys changed and how many were left alone. Append-only: nothing updates or
-- deletes these rows. A row is written only when at least one key changed.
--
-- RUNBOOK: apply 208 BEFORE the backend build that writes it is deployed. Without it undoKeyImport,
-- redoKeyImport and getKeyImports return 500 (invalid object name); an undo or put-back that fails
-- this way is rolled back whole, so no key is changed. Needs 207 first (foreign key to dbo.KeyImports).
--
-- Additive and re-runnable: one new table and one index, each behind an existence guard. No
-- existing table or value is touched. No GRANT, as for 206.
IF OBJECT_ID(N'dbo.KeyImportActions', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.KeyImportActions (
    Id             INT IDENTITY(1,1) NOT NULL,
    ImportId       INT               NOT NULL,
    Action         VARCHAR(10)       NOT NULL,
    KeyCount       INT               NOT NULL,
    LeftAloneCount INT               NOT NULL,
    ActedById      NVARCHAR(200)     NOT NULL,
    ActedByName    NVARCHAR(200)     NOT NULL,
    ActedAt        DATETIME2(3)      NOT NULL CONSTRAINT DF_KeyImportActions_ActedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_KeyImportActions PRIMARY KEY (Id),
    CONSTRAINT CK_KeyImportActions_Action CHECK (Action IN ('undo', 'redo')),
    CONSTRAINT FK_KeyImportActions_KeyImports FOREIGN KEY (ImportId) REFERENCES dbo.KeyImports (Id)
  );
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_KeyImportActions_ImportId' AND object_id = OBJECT_ID(N'dbo.KeyImportActions'))
BEGIN
  CREATE INDEX IX_KeyImportActions_ImportId ON dbo.KeyImportActions (ImportId, ActedAt);
END
GO
