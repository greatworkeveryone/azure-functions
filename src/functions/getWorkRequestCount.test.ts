/// <reference types="jest" />
// EFF-1: a number for the Overview without downloading up to 5,000 wide rows. Same people as getWorkRequests; same
// overlay-aware last-modified rule and the same "linked to a job" test as its unlinkedOnly list.
import type { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn() } };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn().mockResolvedValue([{ Total: 7 }]),
}));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("tok"),
  requireRole: jest.fn().mockResolvedValue(null),
}));

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status?: number; jsonBody?: Record<string, unknown> }>;
const db = require("../db") as { executeQuery: jest.Mock };
const auth = require("../auth") as { requireRole: jest.Mock };
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
require("./getWorkRequestCount");
const handler = (app.http.mock.calls.find((c: unknown[]) => c[0] === "getWorkRequestCount")![1] as { handler: Handler }).handler;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const get = (query: string) => ({ headers: { get: () => null }, query: new URLSearchParams(query) }) as unknown as HttpRequest;
const sqlOf = () => String(db.executeQuery.mock.calls[0][1]);
const paramsOf = () => Object.fromEntries((db.executeQuery.mock.calls[0][2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));

beforeEach(() => jest.clearAllMocks());

describe("getWorkRequestCount", () => {
  it("is gated to the people who read the work request list (the Incoming readers)", async () => {
    const { ACTION_ROLES } = require("../action-roles");
    await handler(get(""), ctx);
    expect(auth.requireRole.mock.calls[0][1]).toEqual([...ACTION_ROLES.viewEmailRouting.gate]);
  });

  it("returns the count and reads no row data", async () => {
    const res = await handler(get("unlinkedOnly=true&statusId=1&since=2026-11-16T00:00:00.000Z"), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ count: 7 });
    expect(sqlOf()).toMatch(/^SELECT COUNT\(\*\) AS Total FROM WorkRequests wr/);
    expect(sqlOf()).toMatch(/NOT EXISTS \(SELECT 1 FROM Jobs j WHERE j\.WorkRequestID = wr\.WorkRequestID\)/);
    expect(sqlOf()).toMatch(/wr\.StatusID = @StatusID/);
    expect(sqlOf()).toMatch(/wr\.LastModifiedDate > o\.UpdatedAt/);
    expect(paramsOf()).toMatchObject({ StatusID: 1 });
    expect(paramsOf().Since).toEqual(new Date("2026-11-16T00:00:00.000Z"));
  });

  it("counts everything when no filter is given", async () => {
    await handler(get(""), ctx);
    expect(sqlOf()).not.toMatch(/NOT EXISTS|StatusID|@Since/);
  });

  it.each(["statusId=1x", "statusId=abc", "since=yesterday", "since="])("refuses %p with 400 before reading", async (query) => {
    const res = await handler(get(query), ctx);
    expect(res.status).toBe(400);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});
