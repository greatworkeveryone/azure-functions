/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    requireRole: jest.fn().mockResolvedValue(null),
    rolesForRequest: jest.fn().mockResolvedValue(["admin"]),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ oid: "caller-oid", name: "Caller", email: "c@co.com" }),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
  };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
}));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

const auth = require("../auth") as { rolesForRequest: jest.Mock };
const db = require("../db") as { executeQuery: jest.Mock };
const { getAppUsers } = require("./users") as {
  getAppUsers: (req: HttpRequest, ctx: InvocationContext) => Promise<{ status: number; jsonBody?: { users: Array<Record<string, unknown>> } }>;
};
const ctx = { error: jest.fn(), log: jest.fn() } as unknown as InvocationContext;
const request = (query: Record<string, string> = {}) =>
  ({ headers: { get: () => null }, query: { get: (k: string) => query[k] ?? null } }) as unknown as HttpRequest;

const row = (over: Record<string, unknown>) => ({
  DisplayName: "Pat", Email: "pat@co.com", GrantID: null, InvitedAt: null, IsActive: true, IsMe: 0, RequestedByMe: 0, Role: "user", Status: "active", UserID: 1, ...over,
});
const includeParam = () => {
  const params = db.executeQuery.mock.calls[0][2] as Array<{ name: string; value: unknown }>;
  return params.find((p) => p.name === "IncludeInactive")?.value;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.executeQuery.mockReset();
  auth.rolesForRequest.mockResolvedValue(["admin"]);
});

describe("getAppUsers: deactivated people", () => {
  it("does not list an inactive person unless asked", async () => {
    db.executeQuery.mockResolvedValue([row({})]);
    await getAppUsers(request(), ctx);
    expect(includeParam()).toBe(false);
    expect(db.executeQuery.mock.calls[0][1]).toContain("u.IsActive = 1 OR @IncludeInactive = 1");
  });

  it("lists them, each row saying whether it is active, when an admin asks", async () => {
    db.executeQuery.mockResolvedValue([row({}), row({ IsActive: false, UserID: 2 })]);
    const res = await getAppUsers(request({ includeInactive: "1" }), ctx);
    expect(includeParam()).toBe(true);
    expect(res.jsonBody?.users.map((u) => [u.id, u.isActive])).toEqual([[1, true], [2, false]]);
  });

  it("lets a director ask too", async () => {
    auth.rolesForRequest.mockResolvedValue(["director"]);
    db.executeQuery.mockResolvedValue([]);
    await getAppUsers(request({ includeInactive: "1" }), ctx);
    expect(includeParam()).toBe(true);
  });

  it("ignores the flag for a caller who may not manage users", async () => {
    auth.rolesForRequest.mockResolvedValue(["facilities"]);
    db.executeQuery.mockResolvedValue([row({})]);
    const res = await getAppUsers(request({ includeInactive: "1" }), ctx);
    const [, sql, params] = db.executeQuery.mock.calls[0];
    expect(sql).toContain("IsActive = 1 AND EntraOid IS NOT NULL");
    expect(params).toBeUndefined();
    expect(res.jsonBody?.users[0].isActive).toBe(true);
  });

  it("only treats 1 as asking", async () => {
    db.executeQuery.mockResolvedValue([]);
    await getAppUsers(request({ includeInactive: "true" }), ctx);
    expect(includeParam()).toBe(false);
  });
});

describe("getAppUsers: who may load the people list", () => {
  it("lets the CFO load it, for the job assignee picker", async () => {
    const authMock = require("../auth") as { requireRole: jest.Mock };
    db.executeQuery.mockResolvedValue([]);
    await getAppUsers(request(), ctx);
    const allowed = authMock.requireRole.mock.calls[0][1] as string[];
    expect(allowed).toEqual(expect.arrayContaining(["cfo", "facilities", "accounts"]));
    expect(allowed).not.toContain("user");
  });
});
