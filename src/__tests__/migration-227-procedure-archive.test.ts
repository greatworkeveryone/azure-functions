/// <reference types="jest" />
// Migration 227 (dbo.Procedures.ArchivedAt / ArchivedBy, DE-4) is applied by hand: additive and re-runnable.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements } from "../migrate-files";

const raw = readFileSync(join(__dirname, "..", "..", "migrations", "227_procedure_archive.sql"), "utf8");
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 227", () => {
  it("has no destructive statement and rewrites nothing", () => {
    expect(findDestructiveStatements(raw)).toEqual([]);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i);
    expect(code).not.toMatch(/ALTER\s+COLUMN|sp_rename/i);
  });

  it("adds both columns only when missing, nullable, with lengths the handler's values fit", () => {
    expect(code).toMatch(/COL_LENGTH\('dbo\.Procedures', 'ArchivedAt'\) IS NULL\s+ALTER TABLE dbo\.Procedures ADD ArchivedAt DATETIME2\(0\) NULL/);
    expect(code).toMatch(/COL_LENGTH\('dbo\.Procedures', 'ArchivedBy'\) IS NULL\s+ALTER TABLE dbo\.Procedures ADD ArchivedBy NVARCHAR\(256\) NULL/);
  });
});
