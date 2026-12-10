-- Migration 219: leave cover UX fixes (10 Dec 2026): a dismiss for the day-one handback panel, and the notice a
-- cover gets when what she was covering is taken back from her.
--
--   dbo.CoverHandbackViews.DismissedAt   when the returned person pressed "Got it" on the "While you were away"
--                                        panel. Items that moved or changed after that show again; nothing is
--                                        deleted or hidden for anyone else. Nullable, no default: existing rows
--                                        keep meaning "not dismissed".
--   cover.taken_back                     the in-app notice policy (attention, the one person told, no automatic
--                                        escalation) for the cover whose item was taken back. Seeded with
--                                        MERGE ... WHEN NOT MATCHED only, so an admin's edit survives.
--
-- Additive and re-runnable: column-exists guard, MERGE insert-only, nothing dropped, deleted or rewritten.
-- RUNBOOK: apply after 218. Dry-run on a restored copy of production first (database-safety rules, section 4).
-- Number 219 is reserved for fix/ux-lc. Never renumber.

SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

IF OBJECT_ID('dbo.CoverHandbackViews', 'U') IS NOT NULL AND COL_LENGTH('dbo.CoverHandbackViews', 'DismissedAt') IS NULL
  ALTER TABLE dbo.CoverHandbackViews ADD DismissedAt DATETIME2(3) NULL;
GO

;WITH Seed (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active) AS (
  SELECT * FROM (VALUES
    (N'cover.taken_back', N'attention', 0, N'business', N'no', N'[{"userTarget":true}]', 1)
  ) AS v (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active)
)
MERGE dbo.EscalationPolicies AS target
USING Seed AS source
  ON target.PolicyKey = source.PolicyKey
WHEN NOT MATCHED BY TARGET THEN
  INSERT (PolicyKey, Kind, Urgent, Clock, AutoReescalate, Ladder, Active, UpdatedBy)
  VALUES (source.PolicyKey, source.Kind, source.Urgent, source.Clock, source.AutoReescalate, source.Ladder, source.Active, N'migration:219_cover_handback_dismiss');
GO
