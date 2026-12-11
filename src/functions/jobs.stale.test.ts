/// <reference types="jest" />
// P4-01 (rule 6): a job edit form carries the LastModifiedDate it loaded; a stale one is refused with 409 JOB_STALE
// and writes nothing, so a colleague's reassignment is never overwritten. A request with no version is accepted and logged.
import type { HttpRequest, InvocationContext } from "@azure/functions";

export {};

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn(),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn(),
  createRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn(),
}));
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    requireRole: jest.fn(),
    rolesForRequest: jest.fn(),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn(),
  };
});
jest.mock("../graph", () => ({ graphSendMail: jest.fn() }));
jest.mock("../planner", () => ({ resolveActivePlannerTasks: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../jobPlannerSync", () => ({ syncJobActionTriggersStandalone: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../escalation/criticalJob", () => ({ raiseCriticalJobEscalation: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../approval-limits-db", () => ({ getCachedApprovalLimits: jest.fn().mockResolvedValue([]) }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

import { upsertJob } from "./jobs";
import { callsMatching, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { beginTransaction: jest.Mock; commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const graph = require("../graph") as { graphSendMail: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

const UPDATE_JOB = /UPDATE Jobs SET/;
const PREVIOUS = /SELECT Status, AssignedTo, Kind, IsContract, IsInternal, Priority, AssignedToUserID,[\s\S]*FROM Jobs WITH \(UPDLOCK, HOLDLOCK\) WHERE JobID = @JobID/;

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  delete process.env.DEV_EMAIL_OVERRIDE;
  process.env.APP_BASE_URL = "https://floorplan.example";
  auth.requireRole.mockResolvedValue(null);
  auth.rolesForRequest.mockResolvedValue(["facilities_manager"]);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "fiona@example.com", name: "Fiona", oid: "oid-fiona" });
  db.beginTransaction.mockResolvedValue(undefined);
  db.commitTransaction.mockResolvedValue(undefined);
  db.rollbackTransaction.mockResolvedValue(undefined);
  db.createRequestConnection.mockResolvedValue({});
  graph.graphSendMail.mockResolvedValue(undefined);
  given();
});

const LOADED = new Date("2026-12-01T01:02:03.456Z");

function given(lastModified: Date = LOADED) {
  routeQueries(db.executeQuery, [
    { match: PREVIOUS, rows: [{ AssignedTo: "Sam", AssignedToUserID: 5, HasMoneyRecords: 0, IsContract: false, IsInternal: false, Kind: "facilities", LastModifiedDate: lastModified, Priority: "Normal", Status: "Work" }] },
    { match: UPDATE_JOB, rows: [{ JobID: 9 }] },
    { match: /FROM dbo\.AppUsers WHERE UserID = @UserID AND IsActive = 1 AND EntraOid IS NOT NULL/, rows: [{ DisplayName: "Fran", Role: "facilities" }] },
    { match: /FROM dbo\.AppUsers u\s+JOIN dbo\.Jobs j/, rows: [{ Email: "terry@example.com", EntraOid: "oid-terry", IsTest: 0, Title: "Leaking tap" }] },
  ]);
}
const update = (body: Record<string, unknown>) => upsertJob(post({ JobID: 9, ...body }) as HttpRequest, ctx);

describe("saving a job edit against the version it loaded", () => {
  it("saves when the version matches", async () => {
    const response = await update({ ExpectedLastModified: LOADED.toISOString(), Title: "New title" });
    expect(response.status).toBe(200);
    expect(callsMatching(db.executeQuery, UPDATE_JOB)).toHaveLength(1);
  });

  it("refuses a stale save with 409 JOB_STALE, writes nothing and sends no notice", async () => {
    given(new Date("2026-12-01T01:05:00.000Z"));
    const response = await update({ AssignedTo: "Sam", AssignedToUserID: 5, ExpectedLastModified: LOADED.toISOString(), Title: "Mine" });
    expect(response.status).toBe(409);
    expect((response.jsonBody as { code: string }).code).toBe("JOB_STALE");
    expect(callsMatching(db.executeQuery, UPDATE_JOB)).toHaveLength(0);
    expect(db.commitTransaction).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(graph.graphSendMail).not.toHaveBeenCalled();
  });

  it("accepts a request with no version (old client) and logs it", async () => {
    const response = await update({ Title: "Old client" });
    expect(response.status).toBe(200);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining("without a version accepted"));
  });

  it("refuses a version that is not a timestamp", async () => {
    const response = await update({ ExpectedLastModified: "yesterday", Title: "x" });
    expect(response.status).toBe(400);
    expect(callsMatching(db.executeQuery, UPDATE_JOB)).toHaveLength(0);
  });
});
