/// <reference types="jest" />
// Facilities ask the raiser a question; the raiser answers, only on a job they raised.
import type { HttpRequest, InvocationContext } from "@azure/functions";

export {};

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), timer: jest.fn() } }));
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn(), executeQuery: jest.fn() }));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn(),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
  verifiedIdentityFromRequest: jest.fn(),
}));

import { replyToJobQuestion, requestJobInfo } from "./raisedJobReplies";
import { callsMatching, paramsOf, post, routeQueries } from "../__tests__/fixtures/facilitiesHarness";
import { ACTION_ROLES } from "../action-roles";

const auth = require("../auth") as { requireRole: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { createRequestConnection: jest.Mock; executeQuery: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const reply = (body: unknown) => replyToJobQuestion(post(body), ctx) as Promise<{ jsonBody: any; status: number }>;
const ask = (body: unknown) => requestJobInfo(post(body), ctx) as Promise<{ jsonBody: any; status: number }>;
const INSERT = /INSERT INTO dbo\.JobEvents/;

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "una@example.com", name: "Una User", oid: "oid-una" });
  db.createRequestConnection.mockResolvedValue({ id: "connection" });
});

describe("replyToJobQuestion", () => {
  const own = (Replies = 0, Status = "In progress") => routeQueries(db.executeQuery, [{ match: /FROM dbo\.Jobs j WHERE j\.JobID = @JobID AND j\.CreatedById = @Oid/, rows: [{ JobID: 41, Replies, Status }] }]);

  it("stores the reply as the verified caller on a job they raised, with the type and name from the server", async () => {
    own();
    const res = await reply({ CreatedBy: "Boss", EventType: "status_change", jobId: 41, text: "  Level 2  " });
    expect(res.status).toBe(200);
    const insert = callsMatching(db.executeQuery, INSERT)[0];
    expect(paramsOf(insert)).toEqual({ EventType: "raiser_reply", CreatedBy: "Una User", JobID: 41, Text: "Level 2" });
    expect(paramsOf(callsMatching(db.executeQuery, /CreatedById = @Oid/)[0]).Oid).toBe("oid-una");
  });

  it("is a 404 for a job someone else raised, writing nothing", async () => {
    routeQueries(db.executeQuery, []);
    expect((await reply({ jobId: 99, text: "hi" })).status).toBe(404);
    expect(callsMatching(db.executeQuery, INSERT)).toHaveLength(0);
  });

  it("lets the raiser add a note to their own open job with no question asked", async () => {
    own();
    const res = await reply({ jobId: 41, text: "It is worse now" });
    expect(res.status).toBe(200);
    expect(paramsOf(callsMatching(db.executeQuery, INSERT)[0]).EventType).toBe("raiser_reply");
  });

  it("refuses a note on a job that is done, writing nothing", async () => {
    own(0, "Done");
    const res = await reply({ jobId: 41, text: "hi" });
    expect(res.status).toBe(409);
    expect(callsMatching(db.executeQuery, INSERT)).toHaveLength(0);
  });

  it("refuses an empty or over-long reply and a bad job id", async () => {
    own();
    expect((await reply({ jobId: 41, text: "   " })).status).toBe(400);
    expect((await reply({ jobId: 41, text: "x".repeat(2001) })).status).toBe(400);
    expect((await reply({ jobId: "41", text: "hi" })).status).toBe(400);
    expect(callsMatching(db.executeQuery, INSERT)).toHaveLength(0);
  });

  it("stops at 20 replies on one job", async () => {
    own(20);
    expect((await reply({ jobId: 41, text: "hi" })).status).toBe(429);
  });

  it("is refused for a caller the gate refuses", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "no" } });
    expect((await reply({ jobId: 41, text: "hi" })).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(auth.requireRole).toHaveBeenCalledWith(expect.anything(), ACTION_ROLES.raiseJob.gate);
  });
});

describe("requestJobInfo", () => {
  it("writes the question as the signed-in facilities person, on an open job raised by staff", async () => {
    routeQueries(db.executeQuery, [{ match: /FROM dbo\.Jobs j WHERE j\.JobID = @JobID/, rows: [{ JobID: 41 }] }]);
    const res = await ask({ CreatedBy: "Forged", jobId: 41, question: " Which floor? " });
    expect(res.status).toBe(200);
    const insert = callsMatching(db.executeQuery, INSERT)[0];
    expect(paramsOf(insert)).toEqual({ EventType: "info_requested", CreatedBy: "Una User", JobID: 41, Text: "Which floor?" });
    expect(callsMatching(db.executeQuery, /FROM dbo\.Jobs j/)[0][1]).toMatch(/raised_by_staff/);
  });

  it("is a 404 for a job that was not raised by staff or is closed, and refuses empty or over-long questions", async () => {
    routeQueries(db.executeQuery, []);
    expect((await ask({ jobId: 41, question: "Which floor?" })).status).toBe(404);
    expect((await ask({ jobId: 41, question: "" })).status).toBe(400);
    expect((await ask({ jobId: 41, question: "x".repeat(1001) })).status).toBe(400);
    expect(callsMatching(db.executeQuery, INSERT)).toHaveLength(0);
  });

  it("is gated by the Job Board roles, not the baseline", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "no" } });
    expect((await ask({ jobId: 41, question: "x" })).status).toBe(403);
    expect(auth.requireRole).toHaveBeenCalledWith(expect.anything(), ACTION_ROLES.editJobs.gate);
    expect(ACTION_ROLES.editJobs.gate).not.toContain("user");
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});
