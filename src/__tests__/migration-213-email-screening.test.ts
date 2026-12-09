import { readFileSync } from "node:fs";
import { join } from "node:path";
import { migrationFromSql, validateMigration } from "../migrate-files";

// Migration 213 (U4) adds the append-only email screening record. These pin its shape to the code that writes it
// and to the database-safety rules: additive, re-runnable, no existing column or table touched, append-only.

const FILE = "213_email_screening.sql";
const RAW = readFileSync(join(__dirname, "..", "..", "migrations", FILE), "utf8");
const CODE = RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
const STORE = readFileSync(join(__dirname, "..", "emailScreening", "store.ts"), "utf8");
const TABLES = ["EmailScreenings", "EmailScreeningOverrides"];

function columnsOf(table: string): string[] {
  const create = CODE.match(new RegExp(`CREATE TABLE dbo\\.${table} \\(([\\s\\S]*?)\\n  \\);`));
  expect(create).not.toBeNull();
  return (create?.[1] ?? "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((word) => /^[A-Z]\w*$/.test(word) && !/^(CONSTRAINT|CHECK|OR|AND)$/.test(word));
}

function insertedInto(table: string): string[] {
  const insert = STORE.match(new RegExp("INSERT INTO dbo\\." + table + "\\s*\\(([^)]*)\\)"));
  expect(insert).not.toBeNull();
  return (insert?.[1] ?? "").split(",").map((column) => column.trim());
}

describe("migration 213", () => {
  it("is accepted by the runner without a destructive-statement approval header", () => {
    expect(validateMigration(migrationFromSql(FILE, RAW))).toEqual([]);
    expect(RAW).not.toMatch(/DESTRUCTIVE/);
  });

  it("creates two tables behind existence guards and alters and touches nothing else (no existing column or table)", () => {
    for (const table of TABLES) expect(CODE).toContain(`IF OBJECT_ID(N'dbo.${table}', N'U') IS NULL`);
    expect(CODE.match(/CREATE TABLE/g)).toHaveLength(2);
    expect(CODE).not.toMatch(/ALTER TABLE|DROP |TRUNCATE|DELETE FROM|UPDATE dbo|sp_rename|ALTER COLUMN/i);
    expect(CODE).not.toMatch(/dbo\.Emails\b/);
  });

  it("is safe to run twice: every index and trigger checks for itself", () => {
    const indexes = CODE.match(/CREATE (?:UNIQUE )?INDEX (\w+)/g) ?? [];
    expect(indexes).toHaveLength(2);
    for (const create of indexes) expect(CODE).toContain(`name = N'${create.match(/INDEX (\w+)/)?.[1]}'`);
    for (const table of TABLES) expect(CODE).toContain(`IF OBJECT_ID(N'dbo.TR_${table}_AppendOnly', N'TR') IS NULL`);
  });

  it("makes both tables append-only in the database too, through INSTEAD OF triggers", () => {
    for (const table of TABLES) expect(CODE).toMatch(new RegExp(`CREATE TRIGGER dbo\\.TR_${table}_AppendOnly ON dbo\\.${table} INSTEAD OF UPDATE, DELETE`));
  });

  it("has no foreign key to Emails, AppUsers or any other record table, so the record outlives them", () => {
    const references = [...CODE.matchAll(/REFERENCES dbo\.(\w+)/g)].map((m) => m[1]);
    expect(references).toEqual(["EmailScreenings"]);
  });

  it("holds exactly the columns the code inserts (identity and defaulted columns aside)", () => {
    const defaulted = (table: string) => new Set(table === "EmailScreenings" ? ["ScreeningId", "CreatedAt"] : ["OverrideId", "CreatedAt"]);
    for (const [table, insertedTable] of [["EmailScreenings", "EmailScreenings"], ["EmailScreeningOverrides", "EmailScreeningOverrides"]] as const) {
      const inserted = insertedInto(insertedTable);
      const expected = columnsOf(table).filter((column) => !defaulted(table).has(column));
      expect([...inserted].sort()).toEqual([...expected].sort());
    }
  });

  it("constrains every enumerated column to the values the code can write", () => {
    expect(CODE).toContain("CHECK (Level IN ('clear', 'caution', 'danger', 'unscreened'))");
    expect(CODE).toContain("CHECK (ToneStatus IN ('ok', 'unavailable', 'skipped'))");
    expect(CODE).toContain("CHECK (ScreenedBy IN ('timer', 'gate'))");
    expect(CODE).toContain("CHECK (ISJSON(Findings) = 1)");
    expect(CODE).toContain("CHECK (LEN(LTRIM(RTRIM(Reason))) >= 10)");
  });
});
