/// <reference types="jest" />
// Migration 219 (CoverHandbackViews.DismissedAt, the cover.taken_back policy) is applied by hand: additive and re-runnable.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements } from "../migrate-files";

const raw = readFileSync(join(__dirname, "..", "..", "migrations", "219_cover_handback_dismiss.sql"), "utf8");
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 219", () => {
  it("has no destructive statement and rewrites nothing", () => {
    expect(findDestructiveStatements(raw)).toEqual([]);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE)\b/i);
    expect(code).not.toMatch(/ALTER\s+COLUMN|sp_rename/i);
  });

  it("adds the dismiss marker only when it is not there, nullable", () => {
    expect(code).toMatch(/COL_LENGTH\('dbo\.CoverHandbackViews', 'DismissedAt'\) IS NULL\s+ALTER TABLE dbo\.CoverHandbackViews ADD DismissedAt DATETIME2\(3\) NULL/);
  });

  it("seeds the take-back notice policy without overwriting an admin's edit", () => {
    expect(code).toContain("N'cover.taken_back', N'attention', 0, N'business', N'no', N'[{\"userTarget\":true}]', 1");
    expect(code.match(/WHEN MATCHED/g)).toBeNull();
  });
});
