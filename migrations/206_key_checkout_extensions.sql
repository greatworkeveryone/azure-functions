-- Migration 206: dbo.KeyCheckoutExtensions (extending when a checked-out key is due back).
--
-- One row each time someone moves a handover's due date later. Append-only: nothing
-- updates or deletes these rows. PreviousExpectedReturnAt keeps the date that was
-- replaced, so every earlier due date survives the batch's ExpectedReturnAt moving on.
-- The batch's own columns are untouched by this migration.
--
-- RUNBOOK: apply 206 BEFORE the backend build that reads dbo.KeyCheckoutExtensions is deployed.
-- Without it these routes return 500 (invalid object name): getKeys and getKeyDetail (the whole
-- Keys register and the key page) and extendKeyCheckout. Nothing is written by a failed request.
--
-- Additive and re-runnable: one new table and one index, each behind an existence
-- guard. No existing table or value is touched. No GRANT: like every other table the
-- app's service identity reaches it through its database-level read/write roles.
IF OBJECT_ID(N'dbo.KeyCheckoutExtensions', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.KeyCheckoutExtensions (
    Id                       INT IDENTITY(1,1) NOT NULL,
    BatchId                  INT               NOT NULL,
    PreviousExpectedReturnAt DATETIME2         NOT NULL,
    NewExpectedReturnAt      DATETIME2         NOT NULL,
    Reason                   NVARCHAR(500)     NULL,
    ExtendedById             NVARCHAR(100)     NOT NULL,
    ExtendedByName           NVARCHAR(200)     NOT NULL,
    ExtendedAt               DATETIME2         NOT NULL CONSTRAINT DF_KeyCheckoutExtensions_ExtendedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_KeyCheckoutExtensions PRIMARY KEY (Id),
    CONSTRAINT FK_KeyCheckoutExtensions_Batch FOREIGN KEY (BatchId) REFERENCES dbo.KeyCheckoutBatches (Id)
  );
END
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_KeyCheckoutExtensions_BatchId' AND object_id = OBJECT_ID(N'dbo.KeyCheckoutExtensions'))
BEGIN
  CREATE INDEX IX_KeyCheckoutExtensions_BatchId ON dbo.KeyCheckoutExtensions (BatchId, ExtendedAt);
END
GO
