-- Migration 220: owning_entities (11 Dec 2026): the list a building's "Registered owner / entity" is chosen from.
--
-- Connor, 10 Dec: "Registered owner/entity should be dropdown and sourced from a list in the admin area."
-- Expand only. The building profile (dbo.BuildingRegister.ProfileJson) keeps its free-text ownershipEntity: it is
-- the contract step for a LATER release, so older readers keep working. Buildings.OwnerName (migration 136, the
-- family residences' owner) is a different thing and is not touched.
--
--   dbo.OwningEntities       one row per entity: name (unique among live rows), ABN, an optional MYOB company file,
--                            archive columns (who, when), a ROWVERSION for stale-save checks, created/updated who and when.
--   dbo.OwningEntityAudit    append-only record of every create, change, archive and restore.
--   dbo.BuildingRegister.OwningEntityId   INT NULL REFERENCES dbo.OwningEntities. NULL means "not chosen from the list";
--                            readers then fall back to the old text.
--
-- Backfill: one entity per distinct non-blank trimmed ownershipEntity (case-insensitive), created only when no entity of
-- that name exists, then OwningEntityId set ONLY where it is still NULL. Revision, ProfileJson and UpdatedAt are not
-- changed. Names over 240 characters (the profile save has never allowed them) are skipped and counted. Counts are printed.
--
-- Additive and re-runnable: every object is created only when missing, in a batch of its own; nothing is dropped,
-- deleted or rewritten. RUNBOOK: apply after 219. Dry-run on a restored copy of production first (database-safety
-- rules, section 4) and note the printed counts and the time taken in the PR. Apply 220 BEFORE the backend build
-- that reads OwningEntityId. Number 220 is reserved for feat/owning-entities. Never renumber.

SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF OBJECT_ID('dbo.OwningEntities', 'U') IS NULL
  CREATE TABLE dbo.OwningEntities (
    OwningEntityId    INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OwningEntities PRIMARY KEY,
    Name              NVARCHAR(240) NOT NULL,
    Abn               NVARCHAR(20) NULL,
    MyobCompanyFileId NVARCHAR(64) NULL CONSTRAINT FK_OwningEntities_MyobCompanyFile REFERENCES dbo.MyobCompanyFiles (CompanyFileId),
    RowVer            ROWVERSION NOT NULL,
    CreatedAt         DATETIME2 NOT NULL CONSTRAINT DF_OwningEntities_CreatedAt DEFAULT SYSUTCDATETIME(),
    CreatedBy         NVARCHAR(160) NOT NULL,
    UpdatedAt         DATETIME2 NOT NULL CONSTRAINT DF_OwningEntities_UpdatedAt DEFAULT SYSUTCDATETIME(),
    UpdatedBy         NVARCHAR(160) NOT NULL,
    ArchivedAt        DATETIME2 NULL,
    ArchivedBy        NVARCHAR(160) NULL
  );
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_OwningEntities_Name_Live' AND object_id = OBJECT_ID('dbo.OwningEntities'))
  CREATE UNIQUE INDEX UX_OwningEntities_Name_Live ON dbo.OwningEntities (Name) WHERE ArchivedAt IS NULL;
GO

IF OBJECT_ID('dbo.OwningEntityAudit', 'U') IS NULL
  CREATE TABLE dbo.OwningEntityAudit (
    AuditId        INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OwningEntityAudit PRIMARY KEY,
    OwningEntityId INT NOT NULL CONSTRAINT FK_OwningEntityAudit_Entity REFERENCES dbo.OwningEntities (OwningEntityId),
    Action         VARCHAR(24) NOT NULL,
    DetailJson     NVARCHAR(MAX) NOT NULL,
    ActorName      NVARCHAR(160) NOT NULL,
    ActorOid       NVARCHAR(64) NOT NULL,
    CreatedAt      DATETIME2 NOT NULL CONSTRAINT DF_OwningEntityAudit_CreatedAt DEFAULT SYSUTCDATETIME()
  );
GO

IF COL_LENGTH('dbo.BuildingRegister', 'OwningEntityId') IS NULL
  ALTER TABLE dbo.BuildingRegister ADD OwningEntityId INT NULL
    CONSTRAINT FK_BuildingRegister_OwningEntity REFERENCES dbo.OwningEntities (OwningEntityId);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_BuildingRegister_OwningEntityId' AND object_id = OBJECT_ID('dbo.BuildingRegister'))
  CREATE INDEX IX_BuildingRegister_OwningEntityId ON dbo.BuildingRegister (OwningEntityId);
GO

DECLARE @Created INT = 0, @Linked INT = 0, @Skipped INT = 0, @Batch INT = 1;

SELECT @Skipped = COUNT(*)
  FROM dbo.BuildingRegister r
 WHERE LEN(LTRIM(RTRIM(JSON_VALUE(r.ProfileJson, '$.ownershipEntity')))) > 240;

;WITH Usable AS (
  SELECT LTRIM(RTRIM(JSON_VALUE(r.ProfileJson, '$.ownershipEntity'))) AS Name
    FROM dbo.BuildingRegister r
),
Counted AS (
  SELECT Name, COUNT(*) AS N
    FROM Usable
   WHERE Name IS NOT NULL AND Name <> N'' AND LEN(Name) <= 240
   GROUP BY Name
),
Ranked AS (
  SELECT Name,
         ROW_NUMBER() OVER (PARTITION BY Name COLLATE Latin1_General_100_CI_AS ORDER BY N DESC, Name COLLATE Latin1_General_100_BIN2) AS Pick
    FROM Counted
)
INSERT INTO dbo.OwningEntities (Name, CreatedBy, UpdatedBy)
SELECT k.Name, N'migration 220', N'migration 220'
  FROM Ranked k
 WHERE k.Pick = 1
   AND NOT EXISTS (SELECT 1 FROM dbo.OwningEntities e WHERE e.Name COLLATE Latin1_General_100_CI_AS = k.Name COLLATE Latin1_General_100_CI_AS AND e.ArchivedAt IS NULL);
SET @Created = @@ROWCOUNT;

WHILE @Batch > 0
BEGIN
  UPDATE TOP (500) r
     SET r.OwningEntityId = e.OwningEntityId
    FROM dbo.BuildingRegister r
    JOIN dbo.OwningEntities e
      ON e.ArchivedAt IS NULL
     AND e.Name COLLATE Latin1_General_100_CI_AS = LTRIM(RTRIM(JSON_VALUE(r.ProfileJson, '$.ownershipEntity'))) COLLATE Latin1_General_100_CI_AS
   WHERE r.OwningEntityId IS NULL;
  SET @Batch = @@ROWCOUNT;
  SET @Linked = @Linked + @Batch;
END

PRINT CONCAT('220: entities created ', @Created, ', buildings linked ', @Linked, ', names over 240 characters skipped ', @Skipped);
GO
