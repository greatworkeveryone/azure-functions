-- Agreed services (UX2, 26 Nov 2026): what Randazzo Properties has agreed to provide a tenant under a
-- tenancy (cleaning, air conditioning, security, ...), so that when a tenant's rep messages the facilities
-- team there is a record of the commitment. Additive and idempotent: one new table, nothing existing changes.
--
--   TenantId       the tenancy (dbo.Tenants is one row per tenancy; the name is historical)
--   BuildingId     copied from the tenancy so a building's commitments read without a join
--   ServiceKind    a short controlled list; 'other' for anything else
--   PaidBy         rent (included in rent), outgoings (recovered as outgoings), separate (charged separately)
--   Version        starts at 1, +1 on every edit; a write carrying a stale version is refused with 409
--   ArchivedAt     rows are archived, never deleted (database-safety rule 1)

IF OBJECT_ID(N'dbo.TenancyAgreedServices', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.TenancyAgreedServices (
    AgreedServiceId  NVARCHAR(40)   NOT NULL CONSTRAINT PK_TenancyAgreedServices PRIMARY KEY,
    TenantId         INT            NOT NULL CONSTRAINT FK_TenancyAgreedServices_Tenants REFERENCES dbo.Tenants (TenantId),
    BuildingId       INT            NOT NULL,
    ServiceKind      NVARCHAR(30)   NOT NULL,
    Description      NVARCHAR(1000) NOT NULL,
    Frequency        NVARCHAR(200)  NULL,
    PaidBy           NVARCHAR(20)   NOT NULL,
    ContractorId     INT            NULL,
    FromDate         DATE           NULL,
    ToDate           DATE           NULL,
    ClauseRef        NVARCHAR(300)  NULL,
    Notes            NVARCHAR(2000) NULL,
    Version          INT            NOT NULL CONSTRAINT DF_TenancyAgreedServices_Version DEFAULT 1,
    CreatedAt        DATETIME2      NOT NULL CONSTRAINT DF_TenancyAgreedServices_CreatedAt DEFAULT SYSUTCDATETIME(),
    CreatedById      NVARCHAR(200)  NOT NULL,
    CreatedByName    NVARCHAR(200)  NOT NULL,
    UpdatedAt        DATETIME2      NOT NULL CONSTRAINT DF_TenancyAgreedServices_UpdatedAt DEFAULT SYSUTCDATETIME(),
    UpdatedById      NVARCHAR(200)  NOT NULL,
    UpdatedByName    NVARCHAR(200)  NOT NULL,
    ArchivedAt       DATETIME2      NULL,
    ArchivedBy       NVARCHAR(255)  NULL,
    ArchiveReason    NVARCHAR(2000) NULL,
    CONSTRAINT CK_TenancyAgreedServices_Kind CHECK (ServiceKind IN (
      N'cleaning', N'air_conditioning', N'security', N'waste', N'grounds', N'lift', N'fire_services',
      N'pest_control', N'car_parking', N'after_hours_access', N'utilities', N'signage', N'other')),
    CONSTRAINT CK_TenancyAgreedServices_PaidBy CHECK (PaidBy IN (N'rent', N'outgoings', N'separate')),
    CONSTRAINT CK_TenancyAgreedServices_Dates CHECK (FromDate IS NULL OR ToDate IS NULL OR ToDate >= FromDate)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_TenancyAgreedServices_Tenant' AND object_id = OBJECT_ID(N'dbo.TenancyAgreedServices'))
  EXEC(N'CREATE INDEX IX_TenancyAgreedServices_Tenant ON dbo.TenancyAgreedServices (TenantId) INCLUDE (ServiceKind, ArchivedAt)');
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_TenancyAgreedServices_Building' AND object_id = OBJECT_ID(N'dbo.TenancyAgreedServices'))
  EXEC(N'CREATE INDEX IX_TenancyAgreedServices_Building ON dbo.TenancyAgreedServices (BuildingId) WHERE ArchivedAt IS NULL');
GO
