/// <reference types="jest" />
// notes/m2: handing a job to somebody who is away hands it to their cover as it is saved, and says so; saving other
// fields of a job that already sits with someone never reshuffles it.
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
jest.mock("../absenceCover/sendCover", () => ({ ...jest.requireActual("../absenceCover/sendCover"), coverForSend: jest.fn() }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

import { upsertJob } from "./jobs";
import { reassignmentEmail } from "../jobReassignmentNotice";
import { callsMatching, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { beginTransaction: jest.Mock; commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const graph = require("../graph") as { graphSendMail: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const cover = require("../absenceCover/sendCover") as { coverForSend: jest.Mock };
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
  given({});
  cover.coverForSend.mockResolvedValue({ redirects: [], userIds: [] });
});

function given(previous: Record<string, unknown>, owner: Record<string, unknown> = { Email: "terry@example.com", EntraOid: "oid-terry", IsTest: 0, Title: "Leaking tap" }) {
  routeQueries(db.executeQuery, [
    { match: PREVIOUS, rows: [{ AssignedTo: "Sam", AssignedToUserID: 5, HasMoneyRecords: 0, IsContract: false, IsInternal: false, Kind: "facilities", Priority: "Normal", Status: "Work", ...previous }] },
    { match: UPDATE_JOB, rows: [{ JobID: 9 }] },
    { match: /FROM dbo\.AppUsers WHERE UserID = @UserID AND IsActive = 1 AND EntraOid IS NOT NULL/, rows: [{ DisplayName: "Fran", Role: "facilities" }] },
    { match: /SELECT AssignedToUserID FROM Jobs WHERE JobID = @JobID/, rows: [{ AssignedToUserID: previous.AssignedToUserID ?? 5 }] },
    { match: /FROM dbo\.AppUsers u\s+JOIN dbo\.Jobs j/, rows: [owner] },
  ]);
}
const update = (body: Record<string, unknown>) => upsertJob(post({ JobID: 9, ...body }) as HttpRequest, ctx);


const REDIRECT = { coverLine: "Covering for Sam, away until Friday 30 October.", fromName: "Sam", fromUserId: 8, notBackYet: false, source: "team_manager", toName: "Max", toUserId: 6, until: "2026-10-30" };

describe("handing a job to somebody who is away", () => {
  it("hands it to their cover instead, tells the sender, and writes both names into the job's history", async () => {
    cover.coverForSend.mockResolvedValue({ redirects: [REDIRECT], userIds: [6] });
    const response = await update({ AssignedTo: "Sam", AssignedToUserID: 8 });
    expect(response.status).toBe(200);
    const params = Object.fromEntries((callsMatching(db.executeQuery, UPDATE_JOB)[0][2] as { name: string; value: unknown }[]).map((param) => [param.name, param.value]));
    expect(params).toMatchObject({ AssignedTo: "Max", AssignedToUserID: 6 });
    expect((response.jsonBody as { coverNotices: string[] }).coverNotices).toEqual(["Sam is on leave until Friday 30 October. Job #9 went to Max instead."]);
    const event = callsMatching(db.executeQuery, /INSERT INTO JobEvents \(JobID, CreatedBy, \[Text\], EventType\) VALUES \(@JobID, @CreatedBy, @Text, N'comment'\)/)[0][2] as { name: string; value: unknown }[];
    expect(event.find((param) => param.name === "Text")?.value).toBe("Handed to Max instead of Sam. Covering for Sam, away until Friday 30 October.");
    expect(callsMatching(db.executeQuery, /INSERT INTO dbo\.CoverActions/)).toHaveLength(1);
    expect(cover.coverForSend.mock.calls[0][1]).toEqual([8]);
    expect(cover.coverForSend.mock.calls[0][2]).toMatchObject({ capability: "editJobs", type: "job" });
  });

  it("keeps it with the away person, and says so, when nobody can take it", async () => {
    cover.coverForSend.mockResolvedValue({ redirects: [{ ...REDIRECT, source: null, toName: null, toUserId: null }], userIds: [8] });
    const response = await update({ AssignedTo: "Sam", AssignedToUserID: 8 });
    const params = Object.fromEntries((callsMatching(db.executeQuery, UPDATE_JOB)[0][2] as { name: string; value: unknown }[]).map((param) => [param.name, param.value]));
    expect(params).toMatchObject({ AssignedToUserID: 8 });
    expect((response.jsonBody as { coverNotices: string[] }).coverNotices[0]).toContain("nobody is free to cover");
  });

  it("does not look at who is away when the job already sits with that person: saving other fields never reshuffles it", async () => {
    given({ AssignedToUserID: 8 });
    await update({ AssignedTo: "Sam", AssignedToUserID: 8, Title: "Leaking tap" });
    expect(cover.coverForSend).not.toHaveBeenCalled();
  });

  it("adds nothing to the answer when the person is in", async () => {
    const response = await update({ AssignedTo: "Terry", AssignedToUserID: 8 });
    expect(response.jsonBody).not.toHaveProperty("coverNotices");
  });
});
