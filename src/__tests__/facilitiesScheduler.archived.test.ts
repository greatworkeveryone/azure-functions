/// <reference types="jest" />
import type { Connection } from "tedious";

jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../escalation/engine", () => ({ raise: jest.fn() }));

import { runFacilitiesScheduler } from "../facilitiesScheduler";
import { callsMatching, routeQueries, scheduleRow } from "./fixtures/facilitiesHarness";

const db = require("../db") as { executeQuery: jest.Mock };
const NOW = new Date("2026-10-14T00:00:00Z");
const DUE = /s\.NextDue <= DATEADD\(day, s\.LeadDays, @Today\)/;
const LOCK = /FROM dbo\.ServiceSchedules WITH \(UPDLOCK, ROWLOCK\) WHERE ServiceScheduleId = @LockId/;

beforeEach(() => jest.clearAllMocks());

it("a schedule archived after the due list was read gets no job", async () => {
  routeQueries(db.executeQuery, [
    { match: DUE, rows: [scheduleRow()] },
    { match: LOCK, rows: [{ ArchivedAt: new Date("2026-10-13T23:59:00Z"), Active: true }] },
    { match: /INSERT INTO Jobs/, rows: [{ JobID: 500 }] },
  ]);
  const log = jest.fn();
  const report = await runFacilitiesScheduler({} as Connection, { dryRun: false, log, now: NOW, warn: jest.fn() });
  expect(report.schedules).toMatchObject({ considered: 1, created: 0 });
  expect(callsMatching(db.executeQuery, /INSERT INTO Jobs|INSERT INTO dbo\.ServiceScheduleRuns|INSERT INTO JobEvents/)).toHaveLength(0);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/left .* alone, it was archived/));
});

it("a live schedule is locked before the job is written", async () => {
  routeQueries(db.executeQuery, [
    { match: DUE, rows: [scheduleRow()] },
    { match: LOCK, rows: [{ ArchivedAt: null, Active: true }] },
    { match: /INSERT INTO Jobs/, rows: [{ JobID: 500 }] },
  ]);
  const report = await runFacilitiesScheduler({} as Connection, { dryRun: false, log: jest.fn(), now: NOW, warn: jest.fn() });
  expect(report.schedules.created).toBe(1);
  const sqls = (db.executeQuery.mock.calls as [unknown, string][]).map((c) => c[1]);
  expect(sqls.findIndex((q) => LOCK.test(q))).toBeLessThan(sqls.findIndex((q) => /INSERT INTO Jobs/.test(q)));
});
