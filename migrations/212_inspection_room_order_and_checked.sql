-- Migration 212: inspection_room_order_and_checked (inspection capture mode, CM1).
--
-- Capture mode lets staff choose and reorder areas, and mark an area "checked, no issues" so an empty room and
-- an unvisited room differ. Columns:
--
--   InspectionRooms.SortOrder           INT NULL            (already present from 034 as NOT NULL DEFAULT 0;
--   InspectionLevels.SortOrder          INT NULL             the guard adds it only where missing, never alters it)
--   InspectionRooms.CheckedClearAt      DATETIME2 NULL      when the room was marked checked, no issues
--   InspectionRooms.CheckedClearByUserId  NVARCHAR(200) NULL  who (token oid, same type as AddedById)
--   InspectionRooms.CheckedClearByName    NVARCHAR(200) NULL  their name, same type as AddedByName
--
-- Additive and re-runnable: each column is added only when missing, in a batch of its own. No default, no
-- constraint, no backfill, no existing value touched. Existing rows read as "not checked".
--
-- RUNBOOK: apply 212 BEFORE the backend build that reads CheckedClear* is deployed; the inspection read selects
-- those columns and fails without them.

IF COL_LENGTH('dbo.InspectionRooms', 'SortOrder') IS NULL
  ALTER TABLE dbo.InspectionRooms ADD SortOrder INT NULL;
GO

IF COL_LENGTH('dbo.InspectionLevels', 'SortOrder') IS NULL
  ALTER TABLE dbo.InspectionLevels ADD SortOrder INT NULL;
GO

IF COL_LENGTH('dbo.InspectionRooms', 'CheckedClearAt') IS NULL
  ALTER TABLE dbo.InspectionRooms ADD CheckedClearAt DATETIME2 NULL;
GO

IF COL_LENGTH('dbo.InspectionRooms', 'CheckedClearByUserId') IS NULL
  ALTER TABLE dbo.InspectionRooms ADD CheckedClearByUserId NVARCHAR(200) NULL;
GO

IF COL_LENGTH('dbo.InspectionRooms', 'CheckedClearByName') IS NULL
  ALTER TABLE dbo.InspectionRooms ADD CheckedClearByName NVARCHAR(200) NULL;
GO
