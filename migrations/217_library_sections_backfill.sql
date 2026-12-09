-- Migration 217: library_sections_backfill (library redesign LB6).
--
-- One section per distinct existing procedure category (trimmed, case-insensitive), then dbo.Procedures.SectionId set
-- ONLY where it is still NULL. dbo.Procedures.Category is not read for writing and not changed. Safe to run twice:
-- a section is created only when no section of that name exists, and the update only fills NULLs, in batches of 500,
-- printing the counts. Blank categories are skipped (those procedures stay unsectioned until someone assigns one).
--
-- Requires 216. Dry-run on a restored copy of production and note the printed counts in the PR.

DECLARE @Created INT = 0, @Filled INT = 0, @Batch INT = 1;

INSERT INTO dbo.LibrarySections (Name, SortOrder, CreatedBy, UpdatedBy)
SELECT c.Name, ROW_NUMBER() OVER (ORDER BY c.Name), N'migration 217', N'migration 217'
FROM (
  SELECT MIN(LTRIM(RTRIM(p.Category))) AS Name
  FROM dbo.Procedures p
  WHERE LTRIM(RTRIM(p.Category)) <> N''
  GROUP BY UPPER(LTRIM(RTRIM(p.Category)))
) c
WHERE NOT EXISTS (SELECT 1 FROM dbo.LibrarySections s WHERE UPPER(s.Name) = UPPER(c.Name));
SET @Created = @@ROWCOUNT;

WHILE @Batch > 0
BEGIN
  UPDATE TOP (500) p
     SET p.SectionId = s.SectionId
    FROM dbo.Procedures p
    JOIN dbo.LibrarySections s ON UPPER(s.Name) = UPPER(LTRIM(RTRIM(p.Category)))
   WHERE p.SectionId IS NULL;
  SET @Batch = @@ROWCOUNT;
  SET @Filled = @Filled + @Batch;
END

PRINT CONCAT('217: sections created ', @Created, ', procedures given a section ', @Filled);
