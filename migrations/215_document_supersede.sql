-- Migration 215: document_supersede (library redesign LB5: replace with a newer copy, withdraw).
--
-- dbo.RegisterDocuments already has ArchivedAt (never written until now). Added, all nullable:
--
--   SupersededByDocumentId INT NULL REFERENCES dbo.RegisterDocuments(DocumentId)   the newer copy
--   SupersededAt           DATETIME2 NULL                                          when it was replaced
--   ArchivedBy             NVARCHAR(160) NULL                                      who withdrew it
--   ArchiveReason          NVARCHAR(500) NULL                                      why (10 to 500 characters, enforced by the handler)
--
-- Additive and re-runnable: each column is added only when missing, in a batch of its own. No existing value is
-- touched, nothing is deleted, no file is removed. A replaced or withdrawn document keeps its row and its file.
--
-- RUNBOOK: apply 215 BEFORE the backend build that reads these columns is deployed (the register read, the
-- compliance report and the contractor suggestions select or filter on them).

IF COL_LENGTH('dbo.RegisterDocuments', 'SupersededByDocumentId') IS NULL
  ALTER TABLE dbo.RegisterDocuments ADD SupersededByDocumentId INT NULL
    CONSTRAINT FK_RegisterDocuments_SupersededBy REFERENCES dbo.RegisterDocuments(DocumentId);
GO

IF COL_LENGTH('dbo.RegisterDocuments', 'SupersededAt') IS NULL
  ALTER TABLE dbo.RegisterDocuments ADD SupersededAt DATETIME2 NULL;
GO

IF COL_LENGTH('dbo.RegisterDocuments', 'ArchivedBy') IS NULL
  ALTER TABLE dbo.RegisterDocuments ADD ArchivedBy NVARCHAR(160) NULL;
GO

IF COL_LENGTH('dbo.RegisterDocuments', 'ArchiveReason') IS NULL
  ALTER TABLE dbo.RegisterDocuments ADD ArchiveReason NVARCHAR(500) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_RegisterDocuments_SupersededBy' AND object_id = OBJECT_ID('dbo.RegisterDocuments'))
  CREATE INDEX IX_RegisterDocuments_SupersededBy ON dbo.RegisterDocuments (SupersededByDocumentId) WHERE SupersededByDocumentId IS NOT NULL;
GO
