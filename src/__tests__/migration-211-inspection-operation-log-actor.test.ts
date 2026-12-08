/// <reference types="jest" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements, migrationFromSql, scanSql, splitBatches, validateMigration } from "../migrate-files";

// Migration 211 adds the two nullable actor columns the inspection audit rows read, each behind a guard in a
// batch of its own, and changes nothing else. Same shape as migration-209.

const FILE = "211_inspection_operation_log_actor.sql";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
const code = scanSql(sql).code;
const statements = sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 211: inspection operation log actor", () => {
  it("adds ActorUserId INT NULL and ActorName NVARCHAR(200) NULL, with no default, and nothing else", () => {
    expect(code).toMatch(/ADD ActorUserId INT NULL;/);
    expect(code).toMatch(/ADD ActorName NVARCHAR\(200\) NULL;/);
    expect(code.match(/\bALTER\b/gi)).toHaveLength(2);
    expect(code).not.toMatch(/\b(CREATE|INSERT|MERGE|EXECUTE|DEFAULT|CONSTRAINT)\b/i);
    expect([...new Set(code.match(/\bdbo\.\w+/g))]).toEqual(["dbo.InspectionOperationLog"]);
  });

  it("is safe to run twice: each ALTER sits behind a COL_LENGTH check on its own column, in its own batch", () => {
    const batches = splitBatches(statements);
    expect(batches).toHaveLength(2);
    for (const column of ["ActorUserId", "ActorName"]) {
      const batch = batches.find((b) => b.includes(`ADD ${column} `)) ?? "";
      expect(batch).toMatch(new RegExp(`^IF COL_LENGTH\\('dbo\\.InspectionOperationLog', '${column}'\\) IS NULL`));
    }
  });

  it("drops, narrows, renames, backfills and rewrites nothing", () => {
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER COLUMN|sp_rename)\b/i);
    expect(findDestructiveStatements(sql)).toEqual([]);
  });

  it("passes the runner's own checks and may run inside its transaction", () => {
    const file = migrationFromSql(FILE, sql);
    expect(validateMigration(file)).toEqual([]);
    expect(file.transactional).toBe(true);
  });

  it("is the only migration numbered 211, and says to apply it before the backend that writes it", () => {
    expect(readdirSync(MIGRATIONS_DIR).filter((name) => name.startsWith("211_"))).toEqual([FILE]);
    expect(sql).toMatch(/RUNBOOK: apply 211 BEFORE/);
  });

  it("is what the insert and the audit log read", () => {
    const ops = readFileSync(join(__dirname, "..", "functions", "inspections.ts"), "utf8");
    const audit = readFileSync(join(__dirname, "..", "auditLog.ts"), "utf8");
    expect(ops).toMatch(/INSERT INTO dbo\.InspectionOperationLog \(OpId, InspectionId, OpType, ActorUserId, ActorName\)/);
    expect(audit).toMatch(/o\.AppliedAt,o\.ActorName,CONCAT\('inspection\.'/);
  });
});
