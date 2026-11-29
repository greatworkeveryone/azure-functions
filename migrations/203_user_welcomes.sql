-- Migration 203: dbo.UserWelcomes (Getting started welcome, once per person per form factor).
--
-- Remembers which kinds of device (desktop, phone, tablet) a signed-in person has
-- already been shown the welcome on, so it appears once per account per form factor
-- instead of once per browser. One row per (person, form factor); the first
-- WelcomedAt is never rewritten.
--
-- Additive and re-runnable: one new table behind an OBJECT_ID guard. No existing
-- table or value is touched. No GRANT: like every other table the app's service
-- identity reaches it through its database-level read/write roles.
IF OBJECT_ID(N'dbo.UserWelcomes', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.UserWelcomes (
    UserID      INT          NOT NULL,
    FormFactor  NVARCHAR(10) NOT NULL,
    WelcomedAt  DATETIME2(0) NOT NULL CONSTRAINT DF_UserWelcomes_WelcomedAt DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_UserWelcomes PRIMARY KEY (UserID, FormFactor),
    CONSTRAINT CK_UserWelcomes_FormFactor CHECK (FormFactor IN (N'desktop', N'phone', N'tablet')),
    CONSTRAINT FK_UserWelcomes_AppUsers FOREIGN KEY (UserID) REFERENCES dbo.AppUsers (UserID)
  );
END
GO
