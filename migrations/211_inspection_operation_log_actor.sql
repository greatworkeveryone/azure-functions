-- Migration 211: inspection_operation_log_actor (left-outs LO-FX).
--
-- The audit log listed every inspection change with no name: dbo.InspectionOperationLog records which
-- operation was applied and when, but not who applied it. Two nullable columns say so from now on:
--
--   InspectionOperationLog.ActorUserId   INT NULL            AppUsers.UserID of the signed-in person
--   InspectionOperationLog.ActorName     NVARCHAR(200) NULL  their name, as the person saw it
--
-- Existing rows stay NULL (no backfill: who made an old change is not known and is not guessed). A row the
-- backend could not name is written NULL as well, and the audit log shows no name for it.
--
-- Additive and re-runnable: each column is added only when missing, in a batch of its own. No default, no
-- constraint, no existing value touched.
--
-- RUNBOOK: apply 211 BEFORE the backend build that writes it is deployed. Without it every applyInspectionOps
-- insert into InspectionOperationLog fails (invalid column name) and the batch is rolled back, and the audit
-- log's inspection rows fail to load.

IF COL_LENGTH('dbo.InspectionOperationLog', 'ActorUserId') IS NULL
  ALTER TABLE dbo.InspectionOperationLog ADD ActorUserId INT NULL;
GO

IF COL_LENGTH('dbo.InspectionOperationLog', 'ActorName') IS NULL
  ALTER TABLE dbo.InspectionOperationLog ADD ActorName NVARCHAR(200) NULL;
GO
