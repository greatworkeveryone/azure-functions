/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

type Handler = (
  req: HttpRequest,
  ctx: InvocationContext,
) => Promise<{ status: number; jsonBody?: unknown; headers?: Record<string, string> }>;

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  type Bag = { __tenancyHandlers?: Record<string, Handler> };
  const g = globalThis as unknown as Bag;
  g.__tenancyHandlers = g.__tenancyHandlers ?? {};
  return {
    ...actual,
    app: {
      ...actual.app,
      http: (name: string, opts: { handler: Handler }): void => {
        (g.__tenancyHandlers as Record<string, Handler>)[name] = opts.handler;
      },
    },
  };
});

jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    extractToken:         jest.fn().mockReturnValue("mock-token"),
    requireRole:          jest.fn().mockResolvedValue(null),
    oidFromToken:         jest.fn().mockReturnValue("caller-oid-123"),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    errorResponse:        jest.fn().mockImplementation((msg: string, detail: string) => ({
      status: 500,
      jsonBody: { error: msg, detail },
    })),
  };
});

jest.mock("../db", () => ({
  beginTransaction:    jest.fn().mockResolvedValue(undefined),
  closeConnection:     jest.fn(),
  commitTransaction:   jest.fn().mockResolvedValue(undefined),
  createRequestConnection:    jest.fn(),
  executeQuery:        jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../tenant-register-cache", () => ({
  getCachedTenantList:         jest.fn().mockReturnValue(null),
  setCachedTenantList:         jest.fn(),
  getCachedTenantDetail:       jest.fn().mockReturnValue(null),
  setCachedTenantDetail:       jest.fn(),
  invalidateTenant:            jest.fn(),
  invalidateTenantAndBuilding: jest.fn(),
}));

jest.mock("../planner", () => ({
  resolveActivePlannerTasks: jest.fn().mockResolvedValue(undefined),
}));

// Ledger rows are asserted on the mock, never stored (PLAN WP19b owns storage).
jest.mock("../ledger");
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Test User", role: "accounts", userId: 7 }),
}));

const auth = require("../auth") as {
  extractToken:         jest.Mock;
  requireRole:          jest.Mock;
  oidFromToken:         jest.Mock;
  unauthorizedResponse: jest.Mock;
};
const db = require("../db") as {
  beginTransaction:    jest.Mock;
  closeConnection:     jest.Mock;
  commitTransaction:   jest.Mock;
  createRequestConnection:    jest.Mock;
  executeQuery:        jest.Mock;
  rollbackTransaction: jest.Mock;
};
const cache = require("../tenant-register-cache") as {
  getCachedTenantList:         jest.Mock;
  getCachedTenantDetail:       jest.Mock;
  invalidateTenant:            jest.Mock;
  invalidateTenantAndBuilding: jest.Mock;
};
const planner = require("../planner") as {
  resolveActivePlannerTasks: jest.Mock;
};

// Trigger the module's app.http registrations so the mock above captures
// every handler by name.
require("./tenancy");
const handlers = (globalThis as unknown as { __tenancyHandlers: Record<string, Handler> }).__tenancyHandlers;

function makeRequest(
  body: unknown,
  query: Record<string, string> = {},
  headers: Record<string, string> = {},
): HttpRequest {
  return {
    json: jest.fn().mockResolvedValue(body),
    query: {
      get: (k: string): string | null => query[k] ?? null,
    },
    headers: { get: (k: string): string | null => headers[k.toLowerCase()] ?? null },
  } as unknown as HttpRequest;
}

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

beforeEach(() => {
  jest.clearAllMocks();
  auth.extractToken.mockReturnValue("mock-token");
  auth.requireRole.mockResolvedValue(null);
  auth.oidFromToken.mockReturnValue("caller-oid-123");
  auth.unauthorizedResponse.mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } });
  db.createRequestConnection.mockResolvedValue({});
  db.closeConnection.mockImplementation(() => undefined);
  db.beginTransaction.mockResolvedValue(undefined);
  db.commitTransaction.mockResolvedValue(undefined);
  db.rollbackTransaction.mockResolvedValue(undefined);
  cache.getCachedTenantList.mockReturnValue(null);
  cache.getCachedTenantDetail.mockReturnValue(null);
  planner.resolveActivePlannerTasks.mockResolvedValue(undefined);
});

// P6-1 (rule 6): editing a suite carries the UpdatedAt it loaded; a suite someone else saved since is refused,
// untouched, with the row as it now stands. No version (old client) is accepted and logged.
const LOADED = new Date("2026-12-01T01:02:03.456Z");
const body = { Area: "A1", BuildingId: 5, Level: "G", Notes: "mine", OccupancyId: "occ-1", SizeSqm: 100, TenantId: 1 };
const stored = { Area: "A1", BuildingId: 5, Level: "G", Notes: "theirs", OccupancyId: "occ-1", SizeSqm: 210, TenantId: 1, UpdatedAt: new Date("2026-12-01T01:09:00.000Z") };
const sqlCalls = () => db.executeQuery.mock.calls.map(([, sql]: [unknown, string]) => sql);

function given(updatedAt: Date) {
  db.executeQuery
    .mockResolvedValueOnce([{ RentPerAnnum: 50000 }])
    .mockResolvedValueOnce([{ ...stored, UpdatedAt: updatedAt }])
    .mockResolvedValue([stored]);
}

describe("upsertOccupancy against the version it loaded", () => {
  it("saves when the loaded UpdatedAt still matches", async () => {
    given(LOADED);
    const res = await handlers.upsertOccupancy(makeRequest({ ...body, ExpectedUpdatedAt: LOADED.toISOString() }), ctx);
    expect(res.status).toBe(200);
    expect(sqlCalls().some((sql) => sql.includes("UPDATE dbo.TenantOccupancies"))).toBe(true);
  });

  it("refuses a stale save with 409 OCCUPANCY_STALE and the current row, writing nothing", async () => {
    given(new Date("2026-12-01T01:09:00.000Z"));
    const res = await handlers.upsertOccupancy(makeRequest({ ...body, ExpectedUpdatedAt: LOADED.toISOString() }), ctx);
    expect(res.status).toBe(409);
    const json = res.jsonBody as { code: string; currentState: { sizeSqm: number } };
    expect(json.code).toBe("OCCUPANCY_STALE");
    expect(json.currentState.sizeSqm).toBe(210);
    expect(sqlCalls().some((sql) => sql.includes("UPDATE dbo.TenantOccupancies"))).toBe(false);
    expect(sqlCalls().some((sql) => sql.includes("TenantOccupancyHistory"))).toBe(false);
    expect(db.commitTransaction).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("accepts a request with no version (old client) and logs it", async () => {
    given(LOADED);
    const res = await handlers.upsertOccupancy(makeRequest(body), ctx);
    expect(res.status).toBe(200);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining("without a version accepted"));
  });

  it("does not ask an add (no suite there yet) for a version", async () => {
    db.executeQuery.mockResolvedValueOnce([{ RentPerAnnum: 50000 }]).mockResolvedValueOnce([]).mockResolvedValue([stored]);
    const res = await handlers.upsertOccupancy(makeRequest({ ...body, ExpectedUpdatedAt: LOADED.toISOString() }), ctx);
    expect(res.status).toBe(200);
  });

  it("refuses a version that is not a timestamp", async () => {
    given(LOADED);
    const res = await handlers.upsertOccupancy(makeRequest({ ...body, ExpectedUpdatedAt: "soon" }), ctx);
    expect(res.status).toBe(400);
    expect(sqlCalls().some((sql) => sql.includes("UPDATE dbo.TenantOccupancies"))).toBe(false);
  });
});
