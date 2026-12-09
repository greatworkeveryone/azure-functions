-- Migration 213: dbo.EmailScreenings and dbo.EmailScreeningOverrides (U4, inbound email screening).
--
-- Every inbound email is screened for signs of fraud and phishing: plain-code checks (sender authentication,
-- look-alike domains, links, attachments, requests for codes or bank changes, instructions aimed at an AI) plus a
-- tone read by the in-house model that can only add warnings. The result is a risk level and the reasons behind it.
--   dbo.EmailScreenings          one row per screening of one email. Append-only: an email is never re-judged in
--                                place; a later screening is a new row and the newest row is the current one.
--                                Level is clear, caution or danger, or unscreened when the screening itself failed
--                                (shown as "not screened", never as clear). Findings holds a JSON list of
--                                {code, severity, detail}: codes from a fixed list and facts parsed by code (a host,
--                                a file type), never text a model wrote. ToneLabels holds fixed labels only.
--   dbo.EmailScreeningOverrides  append-only: a manager's approval, with the reason, to take money actions (add a
--                                quote or invoice, record a director's decision) from an email screened as danger.
--                                An approval covers the screening it was made against.
-- Nothing references Emails, AppUsers or anything else by foreign key, so the record outlives them (as 171 and 176).
-- No email is changed, hidden or deleted by anything here.
--
-- RUNBOOK: apply 213 BEFORE the backend build that reads it is deployed, and before the emailScreening feature flag
-- is enabled. Without it getEmailScreenings answers "not available" and the Incoming page shows "not screened"; the
-- screening timer fails its runs; the flag-gated money guard logs a warning and lets the action through.
--
-- Additive and re-runnable: two new tables, their indexes and triggers, each behind an existence guard. No existing
-- table, column or value is touched. No GRANT, as for 207 and 208.

IF OBJECT_ID(N'dbo.EmailScreenings', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.EmailScreenings (
    ScreeningId   INT           IDENTITY(1,1) NOT NULL CONSTRAINT PK_EmailScreenings PRIMARY KEY,
    EmailId       INT           NOT NULL,
    CreatedAt     DATETIME2     NOT NULL CONSTRAINT DF_EmailScreenings_CreatedAt DEFAULT SYSUTCDATETIME(),
    Level         VARCHAR(10)   NOT NULL,
    ToneStatus    VARCHAR(12)   NOT NULL,
    ToneRefusal   VARCHAR(24)   NULL,
    ToneLabels    NVARCHAR(200) NULL,
    Findings      NVARCHAR(MAX) NOT NULL,
    RulesVersion  VARCHAR(32)   NOT NULL,
    PromptVersion VARCHAR(40)   NULL,
    ScreenedBy    VARCHAR(12)   NOT NULL,
    CONSTRAINT CK_EmailScreenings_Level CHECK (Level IN ('clear', 'caution', 'danger', 'unscreened')),
    CONSTRAINT CK_EmailScreenings_ToneStatus CHECK (ToneStatus IN ('ok', 'unavailable', 'skipped')),
    CONSTRAINT CK_EmailScreenings_ScreenedBy CHECK (ScreenedBy IN ('timer', 'gate')),
    CONSTRAINT CK_EmailScreenings_Findings CHECK (ISJSON(Findings) = 1),
    CONSTRAINT CK_EmailScreenings_ToneLabels CHECK (ToneLabels IS NULL OR ISJSON(ToneLabels) = 1)
  );
END
GO

IF OBJECT_ID(N'dbo.EmailScreeningOverrides', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.EmailScreeningOverrides (
    OverrideId      INT           IDENTITY(1,1) NOT NULL CONSTRAINT PK_EmailScreeningOverrides PRIMARY KEY,
    EmailId         INT           NOT NULL,
    ScreeningId     INT           NOT NULL CONSTRAINT FK_EmailScreeningOverrides_Screening REFERENCES dbo.EmailScreenings (ScreeningId),
    CreatedAt       DATETIME2     NOT NULL CONSTRAINT DF_EmailScreeningOverrides_CreatedAt DEFAULT SYSUTCDATETIME(),
    LevelAtOverride VARCHAR(10)   NOT NULL,
    ActorName       NVARCHAR(160) NOT NULL,
    ActorOid        NVARCHAR(64)  NULL,
    ActorRole       VARCHAR(40)   NULL,
    Reason          NVARCHAR(500) NOT NULL,
    CONSTRAINT CK_EmailScreeningOverrides_Level CHECK (LevelAtOverride IN ('caution', 'danger')),
    CONSTRAINT CK_EmailScreeningOverrides_Reason CHECK (LEN(LTRIM(RTRIM(Reason))) >= 10)
  );
END
GO

-- The Incoming list reads the newest row per email; the timer looks for emails with none.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_EmailScreenings_Email' AND object_id = OBJECT_ID(N'dbo.EmailScreenings'))
  CREATE INDEX IX_EmailScreenings_Email ON dbo.EmailScreenings (EmailId, ScreeningId);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_EmailScreeningOverrides_Screening' AND object_id = OBJECT_ID(N'dbo.EmailScreeningOverrides'))
  CREATE INDEX IX_EmailScreeningOverrides_Screening ON dbo.EmailScreeningOverrides (ScreeningId, OverrideId);
GO

-- Append-only in the database as well as in the code (a guard test pins the code).
-- CREATE TRIGGER must be first in its batch, so it goes through EXEC as in 094, 115, 171 and 176.
IF OBJECT_ID(N'dbo.TR_EmailScreenings_AppendOnly', N'TR') IS NULL
  EXEC(N'CREATE TRIGGER dbo.TR_EmailScreenings_AppendOnly ON dbo.EmailScreenings INSTEAD OF UPDATE, DELETE AS BEGIN THROW 51000, ''EmailScreenings is append-only'', 1; END;');
GO

IF OBJECT_ID(N'dbo.TR_EmailScreeningOverrides_AppendOnly', N'TR') IS NULL
  EXEC(N'CREATE TRIGGER dbo.TR_EmailScreeningOverrides_AppendOnly ON dbo.EmailScreeningOverrides INSTEAD OF UPDATE, DELETE AS BEGIN THROW 51000, ''EmailScreeningOverrides is append-only'', 1; END;');
GO
