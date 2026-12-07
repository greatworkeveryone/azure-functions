-- Migration 209: carparks_version (surfaces/dl5, DF-4).
--
-- Editing a carpark wrote the whole form over the bay without checking that it was still as the
-- editor had read it, so the last save won and the other person's rent or tenant vanished without
-- a word (database-safety rule 6). This adds the version that check needs:
--
--   Carparks.Version   ROWVERSION. The server stamps a new value on every write to the row.
--                      getCarparks and upsertCarpark return it as 16 hex characters (rowVersion);
--                      an edit must send it back, the bay is read under an update lock, and a
--                      mismatch is a 409 CARPARK_STALE that carries the current bay.
--
-- Same pattern as Keys.Version (139) and Tenants.RowVersion (096).
--
-- Additive and re-runnable: the column is added only when missing, in a batch of its own, and the
-- server gives every existing row its first value, so no default is needed and no row is rewritten
-- by us. Nothing is dropped, narrowed, renamed or updated. dbo.Carparks has no other ROWVERSION.
--
-- RUNBOOK: apply 209 before the build that serves getCarparks and upsertCarpark with Version, or
-- the carparks list and every carpark write fail on an unknown column name.

IF COL_LENGTH('dbo.Carparks', 'Version') IS NULL
  ALTER TABLE dbo.Carparks ADD Version ROWVERSION;
GO
