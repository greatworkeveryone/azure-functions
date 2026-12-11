/// <reference types="jest" />
// U3: a job made through the full form by someone outside facilities goes to the facilities person for the
// building and waits for them to acknowledge it. A job made by facilities (or admin) is exactly as before:
// no raised-by-staff entry. JA: every new job gets a default owner when none is named, whoever makes it.
import type { InvocationContext } from "@azure/functions";

export {};

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), timer: jest.fn() } }));
jest.mock("../db", () => ({
  beginTransaction: jest.fn(),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn(),
  createRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn(),
}));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn(),
  rolesForRequest: jest.fn(),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
  verifiedIdentityFromRequest: jest.fn(),
}));
jest.mock("../planner", () => ({ resolveActivePlannerTasks: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../jobPlannerSync", () => ({ syncJobActionTriggersStandalone: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../escalation/criticalJob", () => ({ raiseCriticalJobEscalation: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../approval-limits-db", () => ({ getCachedApprovalLimits: jest.fn().mockResolvedValue([]) }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

import { upsertJob } from "./jobs";
import { callsMatching, paramsOf, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { beginTransaction: jest.Mock; commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

const INSERT_JOB = /INSERT INTO Jobs/;
const INSERT_EVENT = /INSERT INTO dbo\.JobEvents/;
const CANDIDATES = /FROM dbo\.AppUsers u/;
const fran = { BuildingJobs: 4, DisplayName: "Fran Officer", OpenJobs: 3, Role: "facilities", UserID: 12 };
const newJob = (over: Record<string, unknown> = {}) => ({ BuildingID: 3, Kind: "facilities", Status: "New", Title: "Leaking tap", ...over });
const create = (over: Record<string, unknown> = {}) => upsertJob(post(newJob(over)), ctx);

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.rolesForRequest.mockResolvedValue(["facilities_manager"]);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "x@example.com", name: "Pat", oid: "oid-pat" });
  db.beginTransaction.mockResolvedValue(undefined);
  db.commitTransaction.mockResolvedValue(undefined);
  db.rollbackTransaction.mockResolvedValue(undefined);
  db.createRequestConnection.mockResolvedValue({ id: "connection" });
  routeQueries(db.executeQuery, [{ match: INSERT_JOB, rows: [{ JobID: 9 }] }, { match: CANDIDATES, rows: [fran] }, { match: /AppUsers WHERE UserID/, rows: [{ DisplayName: "Fran", Role: "facilities" }] }]);
});

describe.each([["facilities"], ["facilities_manager"], ["admin"]])("a job created by %s", (role) => {
  it("gets the default owner like any new job, but no raised-by-staff entry", async () => {
    auth.rolesForRequest.mockResolvedValue([role]);
    expect((await create()).status).toBe(200);
    expect(callsMatching(db.executeQuery, INSERT_EVENT)).toHaveLength(0);
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedTo: "Fran Officer", AssignedToUserID: 12 });
  });

  it("keeps a person chosen on the form", async () => {
    auth.rolesForRequest.mockResolvedValue([role]);
    await create({ AssignedTo: "Sam", AssignedToUserID: 7 });
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedTo: "Sam", AssignedToUserID: 7 });
    expect(callsMatching(db.executeQuery, INSERT_EVENT)).toHaveLength(0);
  });
});

describe.each([["accounts"], ["accounts_manager"], ["director"], ["cfo"]])("a job created by %s", (role) => {
  beforeEach(() => auth.rolesForRequest.mockResolvedValue([role]));

  it("goes to the facilities person for the building and is marked as raised by staff, in the same transaction", async () => {
    expect((await create()).status).toBe(200);
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedTo: "Fran Officer", AssignedToUserID: 12 });
    const event = paramsOf(callsMatching(db.executeQuery, INSERT_EVENT)[0]);
    expect(event).toMatchObject({ EventType: "raised_by_staff", JobID: 9 });
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("keeps a person they chose, and still waits for acknowledgement", async () => {
    await create({ AssignedTo: "Sam", AssignedToUserID: 7 });
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedToUserID: 7 });
    expect(callsMatching(db.executeQuery, INSERT_EVENT)).toHaveLength(1);
  });

  it("leaves their own Admin / Accounts job alone", async () => {
    await create({ Kind: "admin" });
    expect(callsMatching(db.executeQuery, INSERT_EVENT).filter((call) => paramsOf(call).EventType === "raised_by_staff")).toHaveLength(0);
  });

  it("does not let an edit mark a job as raised by staff", async () => {
    const res = await upsertJob(post({ JobID: 9, Title: "Renamed" }), ctx);
    expect(callsMatching(db.executeQuery, INSERT_EVENT).filter(([, , p]) => (p ?? []).some((x) => x.value === "raised_by_staff"))).toHaveLength(0);
    expect(res).toBeDefined();
  });
});

describe("every new job has an owner (JA)", () => {
  it("records a history line when nobody resolves, and still saves the job", async () => {
    routeQueries(db.executeQuery, [{ match: INSERT_JOB, rows: [{ JobID: 9 }] }, { match: CANDIDATES, rows: [] }]);
    expect((await create()).status).toBe(200);
    const event = paramsOf(callsMatching(db.executeQuery, INSERT_EVENT)[0]);
    expect(event).toMatchObject({ EventType: "no_default_assignee", Text: "No default assignee is set for facilities jobs" });
  });

  it("uses the named person for a maintenance job", async () => {
    routeQueries(db.executeQuery, [
      { match: INSERT_JOB, rows: [{ JobID: 9 }] },
      { match: /FROM dbo\.JobDefaultAssignees/, rows: [{ AssigneeUserId: 5, Kind: "maintenance", Revision: 1, UseBuildingAllocation: false }] },
      { match: /SELECT DisplayName, Role FROM dbo\.AppUsers/, rows: [{ DisplayName: "Nina Named", Role: "facilities_manager" }] },
      { match: CANDIDATES, rows: [fran] },
    ]);
    await create({ Kind: "maintenance" });
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedTo: "Nina Named", AssignedToUserID: 5 });
  });

  it("a Facilities job with an allocated person goes to them, whoever makes it", async () => {
    await create();
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedToUserID: 12 });
  });
});

describe("a person who cannot open jobs (JA review)", () => {
  it("is refused as the person chosen on create", async () => {
    routeQueries(db.executeQuery, [{ match: INSERT_JOB, rows: [{ JobID: 9 }] }, { match: /AppUsers WHERE UserID/, rows: [{ DisplayName: "Pat Plain", Role: "user" }] }]);
    const res = await create({ AssignedTo: "Pat Plain", AssignedToUserID: 4 });
    expect(res.status).toBe(422);
    expect(res.jsonBody).toMatchObject({ error: "Pat Plain can't see jobs in Floorplan, so they can't be assigned one." });
    expect(callsMatching(db.executeQuery, INSERT_JOB)).toHaveLength(0);
  });

  it("is skipped as a configured default, falling through to the next rule", async () => {
    routeQueries(db.executeQuery, [
      { match: INSERT_JOB, rows: [{ JobID: 9 }] },
      { match: /FROM dbo\.JobDefaultAssignees/, rows: [{ AssigneeUserId: 4, Kind: "maintenance", Revision: 1, UseBuildingAllocation: false }] },
      { match: /SELECT DisplayName, Role FROM dbo\.AppUsers/, rows: [{ DisplayName: "Pat Plain", Role: "user" }] },
      { match: CANDIDATES, rows: [fran] },
    ]);
    await create({ Kind: "maintenance" });
    expect(paramsOf(callsMatching(db.executeQuery, INSERT_JOB)[0])).toMatchObject({ AssignedToUserID: 12 });
  });
});
