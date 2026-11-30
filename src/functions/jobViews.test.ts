/// <reference types="jest" />
import type { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
    requireRole: jest.fn(),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn(),
  };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createServiceRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
}));

type Res = { jsonBody?: any; status: number };
const auth = require("../auth") as { requireRole: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { closeConnection: jest.Mock; createServiceRequestConnection: jest.Mock; executeQuery: jest.Mock };
const { ACTION_ROLES } = require("../action-roles") as typeof import("../action-roles");
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const { markJobViewed } = require("./markJobViewed") as { markJobViewed: (r: HttpRequest, c: InvocationContext) => Promise<Res> };
const { getJobViews } = require("./getJobViews") as { getJobViews: (r: HttpRequest, c: InvocationContext) => Promise<Res> };
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
const registrations = Object.fromEntries(app.http.mock.calls.map((c: unknown[]) => [c[0], (c[1] as { methods: string[] }).methods]));

const ctx = { error: jest.fn(), log: jest.fn() } as unknown as InvocationContext;
const post = (body?: unknown): HttpRequest => ({ headers: { get: () => null }, json: jest.fn().mockResolvedValue(body) }) as unknown as HttpRequest;
const get = (jobId?: string): HttpRequest =>
  ({ headers: { get: () => null }, query: new URLSearchParams(jobId === undefined ? "" : `jobId=${jobId}`) }) as unknown as HttpRequest;
const outcome = (over: Record<string, unknown> = {}) => [{ UserID: 5, JobFound: true, Recorded: true, ...over }];

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "fay@x.test", name: "Fay", oid: "oid-fay" });
  db.createServiceRequestConnection.mockResolvedValue({});
});

describe("registration and gate", () => {
  it("registers a POST and a GET, each its own function", () => {
    expect(registrations.markJobViewed).toEqual(["POST"]);
    expect(registrations.getJobViews).toEqual(["GET"]);
  });

  it("lists both routes under the viewJobs entry", () => {
    expect(ACTION_ROLES.viewJobs.routes).toEqual(expect.arrayContaining(["markJobViewed", "getJobViews"]));
  });
});

describe("markJobViewed", () => {
  it("is refused for a role that may not view jobs, and touches nothing", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "Forbidden" } });
    expect((await markJobViewed(post({ jobId: 7 }), ctx)).status).toBe(403);
    expect(auth.requireRole).toHaveBeenCalledWith(expect.anything(), ACTION_ROLES.viewJobs.gate);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it("is 401 when the token has no identity", async () => {
    auth.verifiedIdentityFromRequest.mockResolvedValue(null);
    expect((await markJobViewed(post({ jobId: 7 }), ctx)).status).toBe(401);
  });

  it.each([[{}], [{ jobId: "7" }], [{ jobId: 0 }], [{ jobId: 1.5 }], [{ jobId: -3 }], [null]])("rejects a bad body %j before the database", async (body) => {
    expect((await markJobViewed(post(body), ctx)).status).toBe(400);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it("is 404 when the job does not exist", async () => {
    db.executeQuery.mockResolvedValueOnce(outcome({ JobFound: false, Recorded: false }));
    const res = await markJobViewed(post({ jobId: 999 }), ctx);
    expect(res.status).toBe(404);
    expect(res.jsonBody.error).toMatch(/job/i);
  });

  it("is 404 when no active user has this sign-in", async () => {
    db.executeQuery.mockResolvedValueOnce(outcome({ UserID: null, Recorded: false }));
    expect((await markJobViewed(post({ jobId: 7 }), ctx)).status).toBe(404);
  });

  it("records the first view, with the person from the token and a parameterised job id", async () => {
    db.executeQuery.mockResolvedValueOnce(outcome());
    const res = await markJobViewed(post({ jobId: 7 }), ctx);
    expect(res).toEqual({ jsonBody: { recorded: true }, status: 200 });
    const [, sql, params] = db.executeQuery.mock.calls[0];
    expect(params).toEqual([expect.objectContaining({ name: "Oid", value: "oid-fay" }), expect.objectContaining({ name: "JobID", value: 7 })]);
    expect(sql).not.toMatch(/\b7\b|oid-fay/);
  });

  it("does not record a repeat inside 30 minutes, and the statement only reads or inserts JobViews", async () => {
    db.executeQuery.mockResolvedValueOnce(outcome({ Recorded: false }));
    expect(await markJobViewed(post({ jobId: 7 }), ctx)).toEqual({ jsonBody: { recorded: false }, status: 200 });
    const sql: string = db.executeQuery.mock.calls[0][1];
    expect(sql).toMatch(/DATEADD\(MINUTE, -30, SYSUTCDATETIME\(\)\)/);
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|MERGE)\b/i);
    expect(sql.match(/INSERT INTO ([\w.]+)/gi)).toEqual(["INSERT INTO dbo.JobViews"]);
  });

  it("answers 500 and closes the connection when the database fails", async () => {
    db.executeQuery.mockRejectedValueOnce(new Error("boom"));
    expect((await markJobViewed(post({ jobId: 7 }), ctx)).status).toBe(500);
    expect(db.closeConnection).toHaveBeenCalled();
  });
});

describe("getJobViews", () => {
  it("is refused for a role that may not view jobs", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "Forbidden" } });
    expect((await getJobViews(get("7"), ctx)).status).toBe(403);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it.each([[undefined], [""], ["abc"], ["0"], ["1,2"], ["99999999999"]])("rejects jobId %p", async (id) => {
    expect((await getJobViews(get(id), ctx)).status).toBe(400);
  });

  it("returns the latest view per person, newest first, with names", async () => {
    db.executeQuery.mockResolvedValueOnce([
      { UserID: 9, DisplayName: "Sam Smith", ViewedAt: new Date("2026-11-28T03:00:00.000Z"), IsYou: false },
      { UserID: 5, DisplayName: "Fay", ViewedAt: new Date("2026-11-27T01:00:00.000Z"), IsYou: true },
    ]);
    const res = await getJobViews(get("7"), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({
      views: [
        { userId: 9, name: "Sam Smith", viewedAt: "2026-11-28T03:00:00.000Z", isYou: false },
        { userId: 5, name: "Fay", viewedAt: "2026-11-27T01:00:00.000Z", isYou: true },
      ],
    });
    const [, sql, params] = db.executeQuery.mock.calls[0];
    expect(sql).toMatch(/GROUP BY v\.UserID/);
    expect(sql).toMatch(/ORDER BY MAX\(v\.ViewedAt\) DESC/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(params).toEqual([expect.objectContaining({ name: "Oid", value: "oid-fay" }), expect.objectContaining({ name: "JobID", value: 7 })]);
  });

  it("returns an empty list when nobody has opened the job", async () => {
    db.executeQuery.mockResolvedValueOnce([]);
    expect((await getJobViews(get("7"), ctx)).jsonBody).toEqual({ views: [] });
  });
});
