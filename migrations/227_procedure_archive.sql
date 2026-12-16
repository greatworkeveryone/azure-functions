-- Migration 227: procedure_archive (DE-4, Dec 2026): a procedure created by mistake can be archived, and restored.
--
-- Two nullable columns on dbo.Procedures: ArchivedAt (when) and ArchivedBy (who). Nothing is deleted: an archived
-- procedure keeps its row and every version (dbo.ProcedureVersions is not touched). archiveProcedure sets the pair,
-- restoreProcedure clears them, both write a decision-ledger row. getProcedures leaves archived procedures out of the
-- library lists and search, and returns them only when asked (?archived=true).
--
-- Additive and re-runnable: each column is added only when missing, in a batch of its own. No existing row, column or
-- constraint is touched, and no existing procedure is archived by this migration. Apply BEFORE the backend build that
-- reads the columns; the reader tolerates their absence (it lists every procedure, as before), and archiveProcedure
-- refuses with a plain message until they exist. RUNBOOK: apply after 226. Dry-run on a restored copy of production
-- first (database-safety rules, section 4). Number 227 is reserved for sweep/eff. Never renumber.

SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF COL_LENGTH('dbo.Procedures', 'ArchivedAt') IS NULL
  ALTER TABLE dbo.Procedures ADD ArchivedAt DATETIME2(0) NULL;
GO

IF COL_LENGTH('dbo.Procedures', 'ArchivedBy') IS NULL
  ALTER TABLE dbo.Procedures ADD ArchivedBy NVARCHAR(256) NULL;
GO
