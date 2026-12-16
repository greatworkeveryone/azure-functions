-- Migration 223: an append-only history of procedure and letter drafts that were replaced (DL-2).
--
-- saveProcedureDraft updates the single draft row in place, so a second editor's save
-- used to destroy the first editor's text with nothing left behind. Before the server
-- replaces a draft it now copies the draft as it stood into this table:
--
--   ProcedureDraftHistory.Slug / VersionNo   which procedure and draft version it was
--   ProcedureDraftHistory.Title / Summary / BlocksJson   the text that was replaced (same lengths as ProcedureVersions)
--   ProcedureDraftHistory.SavedBy / SavedAt  who saved that text, and when
--   ProcedureDraftHistory.ReplacedBy / ReplacedAt   who replaced it, and when
--
-- Purely additive and re-runnable: a new table behind an existence guard, no foreign
-- key (history must outlive anything), nothing altered, dropped or rewritten. Rows are
-- only ever inserted. The code tolerates this table being absent: until the migration
-- is applied the save works as before and keeps no history.
-- The migration runner (src/migrate.ts) splits on the GO lines.

IF OBJECT_ID('dbo.ProcedureDraftHistory', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.ProcedureDraftHistory (
        HistoryId   BIGINT IDENTITY(1,1) NOT NULL,
        Slug        NVARCHAR(128)  NOT NULL,
        VersionNo   INT            NOT NULL,
        Title       NVARCHAR(256)  NOT NULL,
        Summary     NVARCHAR(512)  NOT NULL,
        BlocksJson  NVARCHAR(MAX)  NOT NULL,
        SavedBy     NVARCHAR(256)  NOT NULL,
        SavedAt     DATETIME2(0)   NOT NULL,
        ReplacedBy  NVARCHAR(256)  NOT NULL,
        ReplacedAt  DATETIME2(0)   NOT NULL CONSTRAINT DF_ProcedureDraftHistory_ReplacedAt DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_ProcedureDraftHistory PRIMARY KEY (HistoryId)
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_ProcedureDraftHistory_Slug' AND object_id = OBJECT_ID('dbo.ProcedureDraftHistory'))
    CREATE INDEX IX_ProcedureDraftHistory_Slug ON dbo.ProcedureDraftHistory (Slug, ReplacedAt);
GO
