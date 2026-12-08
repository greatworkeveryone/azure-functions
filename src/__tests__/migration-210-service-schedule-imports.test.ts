/// <reference types="jest" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements, scanSql } from "../migrate-files";

// Migration 210 is applied by hand and there is no SQL Server in unit tests: pin that it only adds, behind guards.
const sql = readFileSync(join(__dirname, "..", "..", "migrations", "210_service_schedule_imports.sql"), "utf8");
const code = scanSql(sql).code;
const statements = sql.replace(/--[^\n]*/g, "");

describe("migration 210: service schedule imports", () => {
  it("creates the three tables once each, behind an existence guard, with the version columns", () => {
    for (const t of ["ServiceScheduleImports", "ServiceScheduleImportItems", "ServiceScheduleImportActions"]) {
      expect(statements).toMatch(new RegExp(`IF OBJECT_ID\\(N'dbo\\.${t}', N'U'\\) IS NULL`));
    }
    for (const c of ["FileSha256", "VersionAtImport", "UndoneVersion", "LeftAloneCount", "ScheduleCount"]) expect(statements).toContain(c);
    expect(statements).toMatch(/CHECK \(Action IN \('undo', 'redo'\)\)/);
    expect(statements).not.toMatch(/ON DELETE/i);
  });

  it("indexes behind guards, says it must be applied before the backend, and alters no existing table", () => {
    expect(statements).toMatch(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes WHERE name = N'IX_ServiceScheduleImports_FileSha256'/);
    expect(sql).toMatch(/RUNBOOK: apply 210 BEFORE/);
    expect(code).not.toMatch(/ALTER TABLE/i);
  });

  it("drops, deletes, narrows, renames and rewrites nothing", () => {
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT|ALTER COLUMN|sp_rename)\b/i);
    expect(findDestructiveStatements(sql)).toEqual([]);
  });
});
