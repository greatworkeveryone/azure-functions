/// <reference types="jest" />
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Migration 208 is applied by hand; pin that it only adds, behind guards, and the table only grows.
const sql = readFileSync(join(__dirname, "..", "..", "migrations", "208_key_import_actions.sql"), "utf8");
const code = sql.split("\n").map((line) => line.replace(/--.*$/, "")).join("\n");

describe("migration 208: key import actions", () => {
  it("creates the table once, with the action checked, counts, who and when", () => {
    expect(code).toMatch(/IF OBJECT_ID\(N'dbo\.KeyImportActions', N'U'\) IS NULL/);
    for (const c of ["ImportId", "Action", "KeyCount", "LeftAloneCount", "ActedById", "ActedByName", "ActedAt"]) expect(code).toContain(c);
    expect(code).toMatch(/CHECK \(Action IN \('undo', 'redo'\)\)/);
    expect(code).toMatch(/FOREIGN KEY \(ImportId\) REFERENCES dbo\.KeyImports \(Id\)/);
    expect(code).not.toMatch(/ON DELETE/i);
  });

  it("indexes the import once, and has a RUNBOOK line", () => {
    expect(code).toMatch(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes WHERE name = N'IX_KeyImportActions_ImportId'/);
    expect(sql).toMatch(/RUNBOOK: apply 208 BEFORE/);
  });

  it("changes no existing data and removes nothing", () => {
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER|sp_rename)\b/i);
  });
});
