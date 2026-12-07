/// <reference types="jest" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements, migrationFromSql, scanSql, splitBatches, validateMigration } from "../migrate-files";

// Migration 209 adds the one column the carpark edit version check reads (DF-4), once, behind a
// guard, in a batch of its own, and changes nothing else. Same shape as migration-139.

const FILE = "209_carparks_version.sql";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FILE), "utf8");
const code = scanSql(sql).code;
const statements = sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 209: carparks rowversion", () => {
  it("adds Carparks.Version as a ROWVERSION, and adds nothing else", () => {
    expect(code).toMatch(/ALTER TABLE dbo\.Carparks ADD Version ROWVERSION;/);
    expect(code.match(/\bALTER\b/gi)).toHaveLength(1);
    expect(code).not.toMatch(/\b(CREATE|INSERT|MERGE|EXECUTE)\b/i);
    expect([...new Set(code.match(/\bdbo\.\w+/g))]).toEqual(["dbo.Carparks"]);
  });

  it("is safe to run twice: the only DDL sits behind a COL_LENGTH check on the column it adds", () => {
    const guarded = statements.match(/IF COL_LENGTH\('dbo\.Carparks', '(\w+)'\) IS NULL\s+ALTER TABLE dbo\.Carparks ADD (\w+) ROWVERSION;/);
    expect(guarded).not.toBeNull();
    expect(guarded?.[1]).toBe(guarded?.[2]);
  });

  it("is one batch, and the batch opens with the guard", () => {
    const batches = splitBatches(statements);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatch(/^IF COL_LENGTH\('dbo\.Carparks', 'Version'\) IS NULL/);
  });

  it("drops, narrows, renames and rewrites nothing", () => {
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER COLUMN|sp_rename)\b/i);
    expect(findDestructiveStatements(sql)).toEqual([]);
  });

  it("passes the runner's own checks and may run inside its transaction", () => {
    const file = migrationFromSql(FILE, sql);
    expect(validateMigration(file)).toEqual([]);
    expect(file.transactional).toBe(true);
  });

  it("is the only migration numbered 209", () => {
    expect(readdirSync(MIGRATIONS_DIR).filter((name) => name.startsWith("209_"))).toEqual([FILE]);
  });

  it("states the deploy order at the top of the file", () => {
    expect(sql).toMatch(/RUNBOOK: apply 209 before/);
  });
});

// Deploy-order guard, as keys-read-tables-exist: the carpark reads select Version, so the column
// must be added by a migration (and 209 must be applied before the build that serves it).
describe("the carpark reads select a column a migration adds", () => {
  const source = readFileSync(join(__dirname, "..", "functions", "tenancy.ts"), "utf8");
  const columns = source.match(/const CARPARK_COLUMNS = `([\s\S]*?)`;/)?.[1] ?? "";
  it("selects Version", () => expect(columns).toMatch(/\bVersion\b/));
  it("dbo.Carparks is created by a migration", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).map((f) => readFileSync(join(MIGRATIONS_DIR, f), "utf8").replace(/--[^\n]*/g, "")).join("\n");
    expect(all).toMatch(/CREATE\s+TABLE\s+(?:\[?dbo\]?\.)?\[?Carparks\]?/i);
  });
});
