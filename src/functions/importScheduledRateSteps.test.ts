/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status: number; jsonBody?: any; headers?: Record<string, string> }>;

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  const g = globalThis as unknown as { __importHandlers?: Record<string, Handler> };
  g.__importHandlers = g.__importHandlers ?? {};
  return {
    ...actual,
    app: { ...actual.app, http: (name: string, opts: { handler: Handler }): void => { (g.__importHandlers as Record<string, Handler>)[name] = opts.handler; } },
  };
});

jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    extractToken: jest.fn().mockReturnValue("mock-token"),
    oidFromToken: jest.fn().mockReturnValue("caller-oid-123"),
    requireRole: jest.fn().mockResolvedValue(null),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    errorResponse: jest.fn().mockImplementation((msg: string, detail: string) => ({ status: 500, jsonBody: { error: msg, detail } })),
  };
});

jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../tenant-register-cache", () => ({ invalidateTenantAndBuilding: jest.fn() }));
jest.mock("../ledger");
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Test User", role: "accounts", userId: 7 }),
}));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true, retryAfterMs: 0 }) }));

const auth = require("../auth") as { requireRole: jest.Mock };
const db = require("../db") as Record<string, jest.Mock>;
const ledger = require("../ledger") as { newCorrelationId: jest.Mock; record: jest.Mock };
const rateLimit = require("../rateLimit") as { checkRateLimit: jest.Mock };
const cache = require("../tenant-register-cache") as { invalidateTenantAndBuilding: jest.Mock };
const { ACTION_ROLES } = require("../action-roles") as typeof import("../action-roles");

require("./importScheduledRateSteps");
const handler = (globalThis as unknown as { __importHandlers: Record<string, Handler> }).__importHandlers.importScheduledRateSteps;

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const req = (body: unknown) => ({ json: jest.fn().mockResolvedValue(body), query: { get: () => null }, headers: { get: () => null } }) as unknown as HttpRequest;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const month = (n: number) => `${2026 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}-01`;
const step = (n: number, over: Record<string, unknown> = {}) => ({ effectiveFrom: month(n), effectiveTo: month(n + 1), id: uuid(n), ratePercent: 3, ...over });
const steps = (count: number) => Array.from({ length: count }, (_, i) => step(i));
const body = (over: Record<string, unknown> = {}) => ({ BuildingId: 5, ScheduleVersion: 4, TenantId: 1, steps: steps(12), ...over });

function sqlCalls(fragment: string) {
  return db.executeQuery.mock.calls.filter(([, sql]: [unknown, string]) => sql.includes(fragment));
}

beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
  rateLimit.checkRateLimit.mockReturnValue({ allowed: true, retryAfterMs: 0 });
  db.createRequestConnection.mockResolvedValue({});
  ledger.newCorrelationId.mockReturnValue("corr-1");
  ledger.record.mockResolvedValue(undefined);
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
    if (sql.includes("FROM dbo.Tenants")) return [{ ScheduleVersion: 4, ScheduledRateSteps: null, RentPerAnnum: 100000 }];
    if (sql.includes("UPDATE dbo.Tenants")) return [{ ScheduleVersion: 5, RowVersion: Buffer.from("01", "hex") }];
    return [];
  });
});

describe("importScheduledRateSteps", () => {
  it("is gated by the editTenancy roles", () => {
    expect(ACTION_ROLES.editTenancy.routes).toContain("importScheduledRateSteps");
  });

  it("refuses a role outside the gate and writes nothing", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "Forbidden" } });
    const res = await handler(req(body()), ctx);
    expect(res.status).toBe(403);
    expect(db.createRequestConnection).not.toHaveBeenCalled();
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(ledger.record).not.toHaveBeenCalled();
    expect(auth.requireRole.mock.calls[0][1]).toEqual(ACTION_ROLES.editTenancy.gate);
  });

  it("returns 429 past its own rate limit", async () => {
    rateLimit.checkRateLimit.mockReturnValue({ allowed: false, retryAfterMs: 30000 });
    const res = await handler(req(body()), ctx);
    expect(res.status).toBe(429);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("requires the schedule version", async () => {
    const withoutVersion = body();
    delete (withoutVersion as Record<string, unknown>).ScheduleVersion;
    const res = await handler(req(withoutVersion), ctx);
    expect(res.status).toBe(400);
    expect(res.jsonBody.error).toMatch(/ScheduleVersion/);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("refuses an empty paste and one over the row cap, writing nothing", async () => {
    expect((await handler(req(body({ steps: [] })), ctx)).status).toBe(400);
    const tooMany = await handler(req(body({ steps: steps(201) })), ctx);
    expect(tooMany.status).toBe(400);
    expect(tooMany.jsonBody.error).toMatch(/200/);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("a failure on row 7 of 12 writes nothing and names the row", async () => {
    const pasted = steps(12);
    pasted[6] = step(6, { ratePercent: 999 });
    const res = await handler(req(body({ steps: pasted })), ctx);
    expect(res.status).toBe(400);
    expect(res.jsonBody.rowErrors).toEqual([expect.objectContaining({ row: 7, error: expect.stringMatching(/ratePercent/) })]);
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(db.beginTransaction).not.toHaveBeenCalled();
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("refuses a repeated step id, naming the later row", async () => {
    const pasted = steps(3);
    pasted[2] = step(2, { id: uuid(0) });
    const res = await handler(req(body({ steps: pasted })), ctx);
    expect(res.status).toBe(400);
    expect(res.jsonBody.rowErrors[0].row).toBe(3);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("a stale version returns 409 and writes nothing", async () => {
    const res = await handler(req(body({ ScheduleVersion: 3 })), ctx);
    expect(res.status).toBe(409);
    expect(sqlCalls("UPDATE dbo.Tenants")).toHaveLength(0);
    expect(sqlCalls("INSERT INTO dbo.RentScheduleChangeLog")).toHaveLength(0);
    expect(ledger.record).not.toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("a row refused against the stored schedule rolls everything back", async () => {
    const exempt = { at: "2026-01-01T00:00:00Z", byName: "Dir", reason: "x" };
    const stored = [{ effectiveFrom: month(6), id: uuid(6), ratePercent: 2, ratchetExempt: exempt, effectiveTo: month(7) }];
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM dbo.Tenants")) return [{ ScheduleVersion: 4, ScheduledRateSteps: JSON.stringify(stored), RentPerAnnum: 100000 }];
      return [];
    });
    const pasted = steps(12);
    pasted[6] = step(6, { ratchetExempt: { ...exempt, reason: "different" } });
    const res = await handler(req(body({ steps: pasted })), ctx);
    expect([400, 403]).toContain(res.status);
    expect(res.jsonBody.rowErrors[0].row).toBe(7);
    expect(sqlCalls("UPDATE dbo.Tenants")).toHaveLength(0);
    expect(sqlCalls("INSERT INTO dbo.RentScheduleChangeLog")).toHaveLength(0);
    expect(db.rollbackTransaction).toHaveBeenCalled();
    // The only commit allowed is the refusal's own "denied" ledger row, never a step.
    expect(ledger.record.mock.calls.filter(([, e]: [unknown, { action: string }]) => e.action === "schedule.manual_edit")).toHaveLength(0);
  });

  it("writes 12 steps and 12 ledger rows under one correlation id, in one transaction", async () => {
    const res = await handler(req(body()), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.steps).toHaveLength(12);
    expect(res.jsonBody.scheduleVersion).toBe(5);
    expect(sqlCalls("UPDATE dbo.Tenants")).toHaveLength(1);
    expect(sqlCalls("INSERT INTO dbo.RentScheduleChangeLog")).toHaveLength(12);
    expect(ledger.record).toHaveBeenCalledTimes(12);
    const correlation = new Set(ledger.record.mock.calls.map(([, entry]: [unknown, { correlationId: string }]) => entry.correlationId));
    expect([...correlation]).toEqual(["corr-1"]);
    expect(ledger.record.mock.calls.every(([, e]: [unknown, { action: string }]) => e.action === "schedule.manual_edit")).toBe(true);
    expect(db.beginTransaction).toHaveBeenCalledTimes(1);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
    expect(cache.invalidateTenantAndBuilding).toHaveBeenCalledWith(1, 5);
  });

  it("a ledger failure part-way rolls the whole paste back", async () => {
    ledger.record.mockImplementation(async () => {
      if (ledger.record.mock.calls.length === 7) throw new Error("ledger down");
    });
    const res = await handler(req(body()), ctx);
    expect(res.status).toBe(500);
    expect(db.commitTransaction).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });
});
