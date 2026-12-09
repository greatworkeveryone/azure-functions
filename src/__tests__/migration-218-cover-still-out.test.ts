/// <reference types="jest" />
// Migration 218 (dbo.CoverStillOutNotices, the cover.still_out policy; notes/m2) is applied by hand: additive,
// re-runnable, and it must be what makes the manager's notice once only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements } from "../migrate-files";

const raw = readFileSync(join(__dirname, "..", "..", "migrations", "218_cover_still_out_notices.sql"), "utf8");
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 218", () => {
  it("has no destructive statement and rewrites nothing", () => {
    expect(findDestructiveStatements(raw)).toEqual([]);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE)\b/i);
    expect(code).not.toMatch(/ALTER\s+COLUMN|sp_rename/i);
  });

  it("creates the table and its index only when they are not there", () => {
    expect(code).toMatch(/IF OBJECT_ID\('dbo\.CoverStillOutNotices', 'U'\) IS NULL\s+BEGIN\s+CREATE TABLE dbo\.CoverStillOutNotices/);
    expect(code).toMatch(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes WHERE name = 'UX_CoverStillOutNotices_Once'[^)]*\)\)\s+CREATE UNIQUE INDEX UX_CoverStillOutNotices_Once ON dbo\.CoverStillOutNotices \(UserId, LeaveEndDate\)/);
  });

  it("keeps new columns nullable or defaulted where they are not the key facts", () => {
    expect(code).toMatch(/LeaveRequestId\s+INT\s+NULL/);
    expect(code).toMatch(/NotifiedUserId\s+INT\s+NULL/);
    expect(code).toMatch(/CreatedAt\s+DATETIME2\(3\)\s+NOT NULL CONSTRAINT DF_CoverStillOutNotices_CreatedAt DEFAULT SYSUTCDATETIME\(\)/);
  });

  it("adds the per-person view marker additively, with a nullable baseline", () => {
    expect(code).toMatch(/IF OBJECT_ID\('dbo\.CoverHandbackViews', 'U'\) IS NULL\s+BEGIN\s+CREATE TABLE dbo\.CoverHandbackViews/);
    expect(code).toMatch(/BaselineAt\s+DATETIME2\(3\)\s+NULL/);
    expect(code).toMatch(/ViewedAt\s+DATETIME2\(3\)\s+NOT NULL CONSTRAINT DF_CoverHandbackViews_ViewedAt DEFAULT SYSUTCDATETIME\(\)/);
  });

  it("seeds the sender notice policy the same way", () => {
    expect(code).toContain("N'cover.sender_told', N'attention', 0, N'business', N'no', N'[{\"userTarget\":true}]', 1");
    expect(code.match(/WHEN MATCHED/g)).toBeNull();
  });

  it("seeds the notice policy without overwriting an admin's edit", () => {
    expect(code).toContain("MERGE dbo.EscalationPolicies");
    expect(code).toContain("WHEN NOT MATCHED BY TARGET THEN");
    expect(code).not.toContain("WHEN MATCHED");
    expect(code).toContain("N'cover.still_out', N'attention', 0, N'business', N'no', N'[{\"userTarget\":true}]', 1");
  });
});
