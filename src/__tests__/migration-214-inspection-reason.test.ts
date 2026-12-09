/// <reference types="jest" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements, migrationFromSql, scanSql, splitBatches, validateMigration } from "../migrate-files";

const FILE = "214_inspection_reason.sql";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
const code = scanSql(sql).code;
const statements = sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 214: inspection reason", () => {
  it("adds three columns, defaulted or nullable, and changes no existing data", () => {
    expect(statements).toMatch(/ADD Reason VARCHAR\(16\) NOT NULL\s+CONSTRAINT DF_Inspections_Reason DEFAULT 'routine'/);
    expect(statements).toMatch(/CHECK \(Reason IN \('routine','post_event'\)\)/);
    expect(code).toMatch(/ADD EventLabel NVARCHAR\(120\) NULL/);
    expect(code).toMatch(/ADD MajorEventId INT NULL\s+CONSTRAINT FK_Inspections_MajorEvent REFERENCES dbo\.MajorEvents\(EventId\)/);
    expect(code.match(/\bALTER\b/gi)).toHaveLength(3);
    expect(code).not.toMatch(/\b(UPDATE|DELETE|DROP|TRUNCATE|INSERT|MERGE|ALTER COLUMN|sp_rename)\b/i);
    expect(findDestructiveStatements(sql)).toEqual([]);
  });

  it("is safe to run twice: each ALTER sits behind a COL_LENGTH check in its own batch", () => {
    const batches = splitBatches(statements);
    expect(batches).toHaveLength(3);
    for (const b of batches) expect(b).toMatch(/^IF COL_LENGTH\('dbo\.Inspections', '\w+'\) IS NULL/);
  });

  it("passes the runner's checks and is the only migration numbered 214", () => {
    expect(validateMigration(migrationFromSql(FILE, sql))).toEqual([]);
    expect(readdirSync(MIGRATIONS_DIR).filter((n) => n.startsWith("214_"))).toEqual([FILE]);
  });
});
