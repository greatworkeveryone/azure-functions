/// <reference types="jest" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements, scanSql } from "../migrate-files";

// Migration 207 is applied by hand and there is no SQL Server in unit tests: pin that it only adds,
// behind guards, and rewrites nothing.
const sql = readFileSync(join(__dirname, "..", "..", "migrations", "207_key_imports.sql"), "utf8");
const code = scanSql(sql).code; // comments gone, string literals blanked
const statements = sql.replace(/--[^\n]*/g, ""); // comments gone, strings kept

describe("migration 207: key imports", () => {
  it("creates the two tables and the one Keys column, each behind an existence guard", () => {
    expect(statements).toMatch(/IF OBJECT_ID\(N'dbo\.KeyImports', N'U'\) IS NULL/);
    expect(statements).toMatch(/IF OBJECT_ID\(N'dbo\.KeyImportItems', N'U'\) IS NULL/);
    expect(statements).toMatch(/IF COL_LENGTH\('dbo\.Keys', 'ImportId'\) IS NULL\s+ALTER TABLE dbo\.Keys ADD ImportId INT NULL;/);
    expect(code.match(/ALTER TABLE dbo\.Keys\b/g)).toHaveLength(2); // the column and its foreign key
  });

  it("drops, deletes, narrows, renames and rewrites nothing", () => {
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT|ALTER COLUMN|sp_rename)\b/i);
    expect(findDestructiveStatements(sql)).toEqual([]);
  });
});
