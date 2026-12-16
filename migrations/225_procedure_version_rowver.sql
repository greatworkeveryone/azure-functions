-- Migration 225: a draft version token that cannot collide (DL-2).
--
-- A procedure draft's save token was its CreatedAt, a DATETIME2(0): two saves in the same second
-- shared a token, so the second silently replaced the first. This adds
--
--   ProcedureVersions.RowVer   ROWVERSION. The server stamps a new value on every write to the row.
--                              getProcedures and saveProcedureDraft hand it out as 16 hex characters
--                              (version); a save or a publish sends it back and a mismatch is a 409.
--
-- Additive and re-runnable: the column is added only when missing, in a batch of its own; nothing is
-- dropped, narrowed, renamed or rewritten. The code tolerates the column being absent (it falls back
-- to the CreatedAt token and re-checks every five minutes), so this may follow the deploy.

IF COL_LENGTH('dbo.ProcedureVersions', 'RowVer') IS NULL
  ALTER TABLE dbo.ProcedureVersions ADD RowVer ROWVERSION;
GO
