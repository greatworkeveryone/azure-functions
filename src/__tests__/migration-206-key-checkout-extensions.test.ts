/// <reference types="jest" />
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Migration 206 is applied by hand; there is no SQL Server in the unit tests. Pin what
// can be pinned: it only adds, it can run twice, and the table can only grow.
const sql = readFileSync(join(__dirname, "..", "..", "migrations", "206_key_checkout_extensions.sql"), "utf8");
const code = sql.split("\n").map((line) => line.replace(/--.*$/, "")).join("\n");

describe("migration 206: key checkout extensions", () => {
  it("creates the table once, with the previous and new date, who and when", () => {
    expect(code).toMatch(/IF OBJECT_ID\(N'dbo\.KeyCheckoutExtensions', N'U'\) IS NULL/);
    for (const column of ["BatchId", "PreviousExpectedReturnAt", "NewExpectedReturnAt", "Reason", "ExtendedById", "ExtendedByName", "ExtendedAt"]) {
      expect(code).toContain(column);
    }
    expect(code).toMatch(/Reason\s+NVARCHAR\(500\)\s+NULL/);
    expect(code).toMatch(/ExtendedAt\s+DATETIME2\s+NOT NULL CONSTRAINT \w+ DEFAULT SYSUTCDATETIME\(\)/);
  });

  it("ties each row to a handover without a cascade", () => {
    expect(code).toMatch(/FOREIGN KEY \(BatchId\) REFERENCES dbo\.KeyCheckoutBatches \(Id\)/);
    expect(code).not.toMatch(/ON DELETE/i);
  });

  it("indexes BatchId, once", () => {
    expect(code).toMatch(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes WHERE name = N'IX_KeyCheckoutExtensions_BatchId'/);
    expect(code).toMatch(/CREATE INDEX IX_KeyCheckoutExtensions_BatchId ON dbo\.KeyCheckoutExtensions \(BatchId/);
  });

  it("changes no existing data and removes nothing", () => {
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|ALTER|sp_rename)\b/i);
  });
});
