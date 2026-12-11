/// <reference types="jest" />
// JA: a job the scheduler makes gets the default for maintenance jobs at the schedule's building, or the
// "No default assignee is set" line when nobody resolves.
import { createScheduledJob } from "./serviceScheduleRuns";
import type { ScheduleApi } from "./serviceSchedules";

jest.mock("./db", () => ({ executeQuery: jest.fn() }));
jest.mock("./sentry", () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock("./jobDefaultAssignee", () => ({ ...jest.requireActual("./jobDefaultAssignee"), resolveDefaultAssigneeCovered: jest.fn() }));

const { executeQuery } = require("./db") as { executeQuery: jest.Mock };
const defaults = require("./jobDefaultAssignee") as { resolveDefaultAssigneeCovered: jest.Mock };
const schedule = { assetId: null, assetName: null, buildingId: 8, category: "Fire", contractorName: null, intervalCount: 1, intervalUnit: "month", isContract: false, levelName: null, name: "Fire panel", notes: null, scope: null, serviceScheduleId: 3 } as unknown as ScheduleApi;
const calls = (re: RegExp) => executeQuery.mock.calls.filter((c: unknown[]) => re.test(String(c[1])));
const params = (call: unknown[]) => Object.fromEntries((call[2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));

beforeEach(() => {
  jest.clearAllMocks();
  executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/UPDLOCK/.test(sql) ? [{ Active: true, ArchivedAt: null }] : /INSERT INTO Jobs/.test(sql) ? [{ JobID: 90 }] : []));
});

it("saves the default for maintenance jobs at the schedule's building", async () => {
  defaults.resolveDefaultAssigneeCovered.mockResolvedValue({ name: "Nina Named", source: "named", userId: 5 });
  expect(await createScheduledJob({} as never, schedule, "2026-12-20", "Scheduler")).toBe(90);
  expect(defaults.resolveDefaultAssigneeCovered).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ buildingId: 8, kind: "maintenance" }));
  expect(params(calls(/INSERT INTO Jobs/)[0])).toMatchObject({ AssignedTo: "Nina Named", AssignedToUserID: 5 });
});

it("writes the no-default line when nobody resolves, and still makes the job", async () => {
  defaults.resolveDefaultAssigneeCovered.mockResolvedValue(null);
  expect(await createScheduledJob({} as never, schedule, "2026-12-20", "Scheduler")).toBe(90);
  const noDefault = calls(/INSERT INTO dbo\.JobEvents/).filter((c) => params(c).EventType === "no_default_assignee");
  expect(params(noDefault[0])).toMatchObject({ JobID: 90, Text: "No default assignee is set for maintenance jobs" });
});
