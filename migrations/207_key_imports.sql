-- Migration 207: dbo.KeyImports, dbo.KeyImportItems and dbo.Keys.ImportId (key bulk import: history and undo).
--
-- A bulk import used to leave no trace: no record that it happened, and nothing tying a key
-- to the import that made it. Now:
--   dbo.KeyImports      one row per import: the file's name and SHA-256 (so the same file
--                       is recognised if it is uploaded again), the counts, who and when,
--                       and who undid it and who put it back, and when.
--   dbo.Keys.ImportId   the import that created the key (NULL for every key made any other
--                       way, and for every key that exists today). Indexed.
--   dbo.KeyImportItems  one row per key an import created, holding the key's ROWVERSION as it
--                       stood when the import committed (VersionAtImport). That is the
--                       evidence "this key has not been touched since it was imported":
--                       any later write to the key, by anyone, changes its Version (migration
--                       139). Undo records the Version it left (UndoneVersion) so that putting
--                       the keys back only restores keys nobody has changed since.
--
-- Nothing is deleted, narrowed, renamed or rewritten: three new tables/columns, each behind an
-- existence guard, so it is safe to run twice. No existing row is touched. No GRANT: like every
-- other table the app's service identity reaches these through its database-level roles.
-- The handlers never DELETE from any of them.
--
-- RUNBOOK: apply 207 BEFORE the backend build that serves previewKeyImport, getKeyImports,
-- undoKeyImport, redoKeyImport and the new bulkImportKeys is deployed. Without it all five return
-- 500 (bulkImportKeys fails at its first INSERT and rolls back, so nothing is written).
-- getKeys and getKeyDetail do not read these tables; they need 206.

IF OBJECT_ID(N'dbo.KeyImports', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.KeyImports (
    Id              INT IDENTITY(1,1) NOT NULL,
    FileName        NVARCHAR(260)     NOT NULL,
    FileSha256      CHAR(64)          NOT NULL,
    [RowCount]      INT               NOT NULL,
    CreatedCount    INT               NOT NULL CONSTRAINT DF_KeyImports_CreatedCount DEFAULT 0,
    SkippedCount    INT               NOT NULL CONSTRAINT DF_KeyImports_SkippedCount DEFAULT 0,
    ErrorCount      INT               NOT NULL CONSTRAINT DF_KeyImports_ErrorCount DEFAULT 0,
    ImportedById    NVARCHAR(200)     NOT NULL,
    ImportedByName  NVARCHAR(200)     NOT NULL,
    ImportedAt      DATETIME2(3)      NOT NULL CONSTRAINT DF_KeyImports_ImportedAt DEFAULT SYSUTCDATETIME(),
    UndoneAt        DATETIME2(3)      NULL,
    UndoneById      NVARCHAR(200)     NULL,
    UndoneByName    NVARCHAR(200)     NULL,
    UndoneCount     INT               NULL,
    RedoneAt        DATETIME2(3)      NULL,
    RedoneById      NVARCHAR(200)     NULL,
    RedoneByName    NVARCHAR(200)     NULL,
    CONSTRAINT PK_KeyImports PRIMARY KEY (Id)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_KeyImports_FileSha256' AND object_id = OBJECT_ID(N'dbo.KeyImports'))
  CREATE INDEX IX_KeyImports_FileSha256 ON dbo.KeyImports (FileSha256, ImportedAt DESC);
GO

IF COL_LENGTH('dbo.Keys', 'ImportId') IS NULL
  ALTER TABLE dbo.Keys ADD ImportId INT NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_Keys_KeyImports')
  ALTER TABLE dbo.Keys ADD CONSTRAINT FK_Keys_KeyImports FOREIGN KEY (ImportId) REFERENCES dbo.KeyImports (Id);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Keys_ImportId' AND object_id = OBJECT_ID(N'dbo.Keys'))
  CREATE INDEX IX_Keys_ImportId ON dbo.Keys (ImportId);
GO

IF OBJECT_ID(N'dbo.KeyImportItems', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.KeyImportItems (
    Id              INT IDENTITY(1,1) NOT NULL,
    ImportId        INT               NOT NULL,
    KeyId           INT               NOT NULL,
    VersionAtImport BINARY(8)         NOT NULL,
    UndoneAt        DATETIME2(3)      NULL,
    UndoneVersion   BINARY(8)         NULL,
    CONSTRAINT PK_KeyImportItems PRIMARY KEY (Id),
    CONSTRAINT FK_KeyImportItems_KeyImports FOREIGN KEY (ImportId) REFERENCES dbo.KeyImports (Id),
    CONSTRAINT FK_KeyImportItems_Keys FOREIGN KEY (KeyId) REFERENCES dbo.Keys (Id),
    CONSTRAINT UQ_KeyImportItems_Key UNIQUE (KeyId)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_KeyImportItems_Import' AND object_id = OBJECT_ID(N'dbo.KeyImportItems'))
  CREATE INDEX IX_KeyImportItems_Import ON dbo.KeyImportItems (ImportId);
GO
