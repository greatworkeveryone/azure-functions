/// <reference types="jest" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements, migrationFromSql, scanSql, splitBatches, validateMigration } from "../migrate-files";

// Migration 212: five nullable columns, each behind a COL_LENGTH guard in its own batch. SortOrder already exists
// from 034 (NOT NULL DEFAULT 0), so its guards are no-ops there; nothing is altered or backfilled.

const FILE = "212_inspection_room_order_and_checked.sql";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
const code = scanSql(sql).code;
const statements = sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 212: inspection room order and checked", () => {
  it("adds only the five nullable columns, with no default, backfill or constraint", () => {
    for (const col of ["SortOrder INT NULL", "CheckedClearAt DATETIME2 NULL", "CheckedClearByUserId NVARCHAR\\(200\\) NULL", "CheckedClearByName NVARCHAR\\(200\\) NULL"]) {
      expect(code).toMatch(new RegExp(`ADD ${col};`));
    }
    expect(code.match(/\bALTER\b/gi)).toHaveLength(5);
    expect(code).not.toMatch(/\b(CREATE|INSERT|MERGE|EXECUTE|DEFAULT|CONSTRAINT|UPDATE|DROP|DELETE|TRUNCATE|ALTER COLUMN|sp_rename)\b/i);
    expect(findDestructiveStatements(sql)).toEqual([]);
  });

  it("is safe to run twice: each ALTER sits behind a COL_LENGTH check in its own batch", () => {
    const batches = splitBatches(statements);
    expect(batches).toHaveLength(5);
    for (const b of batches) expect(b).toMatch(/^IF COL_LENGTH\('dbo\.Inspection(Rooms|Levels)', '\w+'\) IS NULL/);
  });

  it("passes the runner's checks and is the only migration numbered 212", () => {
    const file = migrationFromSql(FILE, sql);
    expect(validateMigration(file)).toEqual([]);
    expect(readdirSync(MIGRATIONS_DIR).filter((n) => n.startsWith("212_"))).toEqual([FILE]);
  });
});
