/// <reference types="jest" />
// The daily limit on hand-entered jobs: the Job Board's create is refused (429, job_entry_limit) once a person
// has made 40 in 24 hours. Edits, other people and jobs raised from an inspection are not touched.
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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { upsertJob } from "./jobs";
import { HAND_ENTERED_LAST_DAY_SQL } from "../jobEntryCount";
import { JOB_ENTRY_DAILY_LIMIT, JOB_ENTRY_LIMIT_MESSAGE, RAISE_DAILY_CAP } from "../jobEntryLimits";
import { callsMatching, paramsOf, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { beginTransaction: jest.Mock; commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

const INSERT_JOB = /INSERT INTO Jobs/;
const COUNT = /FROM dbo\.Jobs\s+WHERE CreatedById = @Oid/;
const newJob = (over: Record<string, unknown> = {}) => ({ BuildingID: 3, Kind: "facilities", Status: "New", Title: "Leaking tap", ...over });
const create = (over: Record<string, unknown> = {}) => upsertJob(post(newJob(over)), ctx);
const withCount = (n: number) => routeQueries(db.executeQuery, [{ match: COUNT, rows: [{ HandEntered: n }] }, { match: INSERT_JOB, rows: [{ JobID: 9 }] }, { match: /AppUsers WHERE UserID/, rows: [{ DisplayName: "Fran", Role: "facilities" }] }]);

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
  withCount(0);
});

describe("hand-entry limit on the Job Board create", () => {
  it("the numbers are 30 for the short form and 40 for the Job Board", () => {
    expect([RAISE_DAILY_CAP, JOB_ENTRY_DAILY_LIMIT]).toEqual([30, 40]);
  });

  it("allows the 40th job (39 already made)", async () => {
    withCount(39);
    expect((await create()).status).toBe(200);
    expect(callsMatching(db.executeQuery, INSERT_JOB)).toHaveLength(1);
  });

  it("refuses the 41st (40 already made) with 429, the code and the way round, and writes nothing", async () => {
    withCount(40);
    const res = (await create()) as { headers?: Record<string, string>; jsonBody: any; status: number };
    expect(res.status).toBe(429);
    expect(res.jsonBody).toEqual({ code: "job_entry_limit", error: JOB_ENTRY_LIMIT_MESSAGE });
    expect(res.jsonBody.error).toBe("You have reached the limit of 40 jobs entered by hand in 24 hours. Jobs created from an inspection do not count.");
    expect(res.headers?.["Retry-After"]).toBeDefined();
    expect(callsMatching(db.executeQuery, INSERT_JOB)).toHaveLength(0);
    expect(db.beginTransaction).not.toHaveBeenCalled();
  });

  it("counts the caller only: the count is asked for the verified oid", async () => {
    await create();
    expect(paramsOf(callsMatching(db.executeQuery, COUNT)[0])).toEqual({ Oid: "oid-pat" });
  });

  it("never limits an edit: no count is read", async () => {
    withCount(500);
    const res = await upsertJob(post({ JobID: 9, Title: "Leaking tap, fixed washer" }), ctx);
    expect(res.status).not.toBe(429);
    expect(callsMatching(db.executeQuery, COUNT)).toHaveLength(0);
  });

  it("does not let a hand-made job claim an inspection as its source", async () => {
    const res = (await create({ CreationMethod: "inspection" })) as { status: number };
    expect(res.status).toBe(400);
    expect(((await create({ SourceInspectionId: 4 })) as { status: number }).status).toBe(400);
    expect(callsMatching(db.executeQuery, INSERT_JOB)).toHaveLength(0);
  });
});

describe("what counts as hand entry", () => {
  it("is this person's manual jobs with no inspection, email or work-request source, real jobs only, archived included", () => {
    expect(HAND_ENTERED_LAST_DAY_SQL).toMatch(/CreatedById = @Oid/);
    expect(HAND_ENTERED_LAST_DAY_SQL).toMatch(/CreatedAt >= DATEADD\(HOUR, -24, SYSUTCDATETIME\(\)\)/);
    expect(HAND_ENTERED_LAST_DAY_SQL).toMatch(/CreationMethod = N'manual'/);
    expect(HAND_ENTERED_LAST_DAY_SQL).toMatch(/SourceInspectionId IS NULL AND SourceEmailID IS NULL AND WorkRequestID IS NULL/);
    expect(HAND_ENTERED_LAST_DAY_SQL).toMatch(/IsTest = 0/);
    expect(HAND_ENTERED_LAST_DAY_SQL).not.toMatch(/IsArchived/);
  });

  it("the inspection-raise path neither counts nor is limited: it never reads the count or the limit", () => {
    const source = readFileSync(join(__dirname, "inspections.ts"), "utf8");
    expect(source).not.toMatch(/jobEntryCount|jobEntryLimits|JOB_ENTRY_DAILY_LIMIT/);
    expect(source).toMatch(/'inspection', @CreatedBy/);
  });
});
