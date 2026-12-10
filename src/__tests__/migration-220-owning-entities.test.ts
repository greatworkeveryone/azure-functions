/// <reference types="jest" />
// Migration 220 (dbo.OwningEntities, dbo.BuildingRegister.OwningEntityId and the backfill) is applied by hand: additive and re-runnable.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements } from "../migrate-files";

const raw = readFileSync(join(__dirname, "..", "..", "migrations", "220_owning_entities.sql"), "utf8");
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 220", () => {
  it("has no destructive statement and rewrites no existing value", () => {
    expect(findDestructiveStatements(raw)).toEqual([]);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE)\b/i);
    expect(code).not.toMatch(/ALTER\s+COLUMN|sp_rename/i);
    const updates = code.match(/\bUPDATE\b/gi) ?? [];
    expect(updates).toHaveLength(1);
    expect(code).toMatch(/SET r\.OwningEntityId = e\.OwningEntityId[\s\S]*?WHERE r\.OwningEntityId IS NULL/);
  });

  it("creates every object only when missing", () => {
    expect(code).toMatch(/IF OBJECT_ID\('dbo\.OwningEntities', 'U'\) IS NULL\s+CREATE TABLE dbo\.OwningEntities/);
    expect(code).toMatch(/IF OBJECT_ID\('dbo\.OwningEntityAudit', 'U'\) IS NULL\s+CREATE TABLE/);
    expect(code).toMatch(/COL_LENGTH\('dbo\.BuildingRegister', 'OwningEntityId'\) IS NULL\s+ALTER TABLE dbo\.BuildingRegister ADD OwningEntityId INT NULL/);
    expect(code.match(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes/g)).toHaveLength(2);
  });

  it("keeps names unique among live rows only and matches the MYOB company file type", () => {
    expect(code).toMatch(/CREATE UNIQUE INDEX UX_OwningEntities_Name_Live ON dbo\.OwningEntities \(Name\) WHERE ArchivedAt IS NULL/);
    expect(code).toMatch(/MyobCompanyFileId NVARCHAR\(64\) NULL/);
    expect(code).toMatch(/Name\s+NVARCHAR\(240\) NOT NULL/);
  });

  it("backfills one entity per distinct trimmed name, case-insensitively, only where none exists, and prints counts", () => {
    expect(code).toMatch(/JSON_VALUE\(r\.ProfileJson, '\$\.ownershipEntity'\)/);
    expect(code).toMatch(/PARTITION BY Name COLLATE Latin1_General_100_CI_AS/);
    expect(code).toMatch(/NOT EXISTS \(SELECT 1 FROM dbo\.OwningEntities e WHERE/);
    expect(code).toMatch(/PRINT CONCAT\('220: entities created '/);
  });
});
