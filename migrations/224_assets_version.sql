-- Migration 224: assets_version (data-loss sweep, DL-5).
--
-- Editing an asset wrote the whole form over the record without checking it was still as the
-- editor had read it, so the last save won and a colleague's serial number or warranty date was
-- put back with no trace (database-safety rule 6). This adds the version that check needs:
--
--   Assets.Version   ROWVERSION. The server stamps a new value on every write to the row.
--                    getAssets and upsertAsset return it as 16 hex characters (rowVersion);
--                    an edit must send it back, the asset is read under an update lock, and a
--                    mismatch is a 409 ASSET_STALE that carries the current asset.
--
-- Same pattern as Carparks.Version (209), Keys.Version (139) and Tenants.RowVersion (096).
--
-- Additive and re-runnable: the column is added only when missing, in a batch of its own, and the
-- server gives every existing row its first value, so no default is needed and no row is rewritten
-- by us. Nothing is dropped, narrowed, renamed or updated. dbo.Assets has no other ROWVERSION.
--
-- RUNBOOK: 224 may follow the deploy. The asset routes detect the column once per instance and,
-- while it is missing, read and write as before (no rowVersion, no stale check, a warning is logged);
-- the check turns on within five minutes of applying it, no restart needed.

IF COL_LENGTH('dbo.Assets', 'Version') IS NULL
  ALTER TABLE dbo.Assets ADD Version ROWVERSION;
GO
