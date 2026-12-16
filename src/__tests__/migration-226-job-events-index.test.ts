/// <reference types="jest" />
// Migration 226 (an index on JobEvents for the per-row raised_by_staff EXISTS, EFF-7) is applied by hand: additive, no data change.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDestructiveStatements } from "../migrate-files";

const raw = readFileSync(join(__dirname, "..", "..", "migrations", "226_job_events_eventtype_index.sql"), "utf8");
const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

describe("migration 226", () => {
  it("has no destructive statement and changes no data", () => {
    expect(findDestructiveStatements(raw)).toEqual([]);
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i);
    expect(code).not.toMatch(/ALTER\s+(TABLE|COLUMN)|sp_rename/i);
  });

  it("creates the index only when it is missing, on (JobID, EventType), online", () => {
    expect(code).toMatch(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes WHERE name = N?'IX_JobEvents_Job_EventType' AND object_id = OBJECT_ID\(N?'dbo\.JobEvents'\)\)/);
    expect(code).toMatch(/CREATE NONCLUSTERED INDEX IX_JobEvents_Job_EventType\s+ON dbo\.JobEvents \(JobID, EventType\)\s+WITH \(ONLINE = ON\)/);
  });

  it("names columns that exist (JobEvents.JobID from 005, EventType NVARCHAR(40) from 008)", () => {
    const m005 = readFileSync(join(__dirname, "..", "..", "migrations", "005_jobs.sql"), "utf8");
    const m008 = readFileSync(join(__dirname, "..", "..", "migrations", "008_job_rework.sql"), "utf8");
    expect(m005).toMatch(/JobID\s+INT\s+NOT NULL/);
    expect(m008).toMatch(/ADD EventType NVARCHAR\(40\) NULL/);
  });
});
