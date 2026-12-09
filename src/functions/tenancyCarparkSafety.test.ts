/// <reference types="jest" />
// BL-1: "Add carparks" is create-only. It never rewrites a bay that exists, and every
// carpark create and update is ledgered with before and after values.
import { HttpRequest, InvocationContext } from "@azure/functions";

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status: number; jsonBody?: any }>;

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  const g = globalThis as unknown as { __dl1Handlers?: Record<string, Handler> };
  g.__dl1Handlers = g.__dl1Handlers ?? {};
  return {
    ...actual,
    app: { ...actual.app, http: (name: string, opts: { handler: Handler }) => void ((g.__dl1Handlers as Record<string, Handler>)[name] = opts.handler), timer: jest.fn() },
  };
});
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("tok"),
  requireRole: jest.fn().mockResolvedValue(null),
  oidFromToken: jest.fn().mockReturnValue("oid"),
}));
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../tenant-register-cache", () => ({
  getCachedTenantDetail: jest.fn().mockReturnValue(null),
  getCachedTenantList: jest.fn().mockReturnValue(null),
  invalidateTenant: jest.fn(),
  invalidateTenantAndBuilding: jest.fn(),
  setCachedTenantDetail: jest.fn(),
  setCachedTenantList: jest.fn(),
}));
jest.mock("../planner", () => ({ resolveActivePlannerTasks: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true, retryAfterMs: 0 }) }));
jest.mock("../ledger");
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Ann Accounts", role: "accounts", userId: 7 }),
}));

const auth = jest.requireMock("../auth") as { requireRole: jest.Mock };
const db = jest.requireMock("../db") as Record<"beginTransaction" | "commitTransaction" | "executeQuery" | "rollbackTransaction", jest.Mock>;
const ledger = jest.requireMock("../ledger") as { newCorrelationId: jest.Mock; record: jest.Mock };

require("./tenancy");
const handlers = (globalThis as unknown as { __dl1Handlers: Record<string, Handler> }).__dl1Handlers;

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const post = (body: unknown) => ({ headers: { get: () => null }, json: async () => body, query: { get: () => null } }) as unknown as HttpRequest;

type Bay = Record<string, any>;
let store: Bay[];
let versionCounter = 0;
// 8 bytes like a real ROWVERSION; bumps on every write.
const nextVersion = () => Buffer.from((++versionCounter).toString(16).padStart(16, "0"), "hex");
const hex = (b: Buffer) => b.toString("hex");
const bay = (over: Bay): Bay => ({
  AllocationKind: "tenant", ArchivedAt: null, ArchivedBy: null, ArchiveReason: null, BuildingId: 5,
  CarparkId: "cp-B12", Comments: "sublet to X until June", CreatedAt: new Date("2026-01-01"), Identifier: "B12",
  RentPerAnnum: 2400, TenantId: 9, Type: "motorbike", UpdatedAt: new Date("2026-01-01"), Version: nextVersion(), ...over,
});

// A small in-memory dbo.Carparks: understands the lookups, INSERT and UPDATE the handlers send.
function fakeDb() {
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string, params: { name: string; value: any }[] = []) => {
    const p: Record<string, any> = Object.fromEntries(params.map((x) => [x.name, x.value]));
    if (/INSERT INTO dbo\.Carparks/.test(sql)) {
      store.push(bay({ Version: nextVersion(), AllocationKind: p.AllocationKind, BuildingId: p.BuildingId, CarparkId: p.Id, Comments: p.Comments, Identifier: p.Identifier, RentPerAnnum: p.RentPerAnnum, TenantId: p.TenantId, Type: p.Type }));
      return [];
    }
    if (/UPDATE dbo\.Carparks SET/.test(sql)) {
      const row = store.find((r) => r.CarparkId === p.Id);
      if (row) Object.assign(row, { Version: nextVersion(), AllocationKind: p.AllocationKind, Comments: p.Comments, Identifier: p.Identifier, RentPerAnnum: p.RentPerAnnum, TenantId: p.TenantId, Type: p.Type });
      return [];
    }
    if (/FROM dbo\.Carparks/.test(sql)) {
      const byId = /CarparkId = @Id/.test(sql) && !/CarparkId <> @Except/.test(sql);
      const byIdent = /Identifier = @Identifier/.test(sql);
      if (!byId && !byIdent) return store.filter((r) => r.BuildingId === p.BuildingId).map((r) => ({ ...r }));
      return store.filter((r) => p.Except == null || r.CarparkId !== p.Except).filter((r) => (byId && r.CarparkId === p.Id) || (byIdent && r.BuildingId === p.BuildingId && String(r.Identifier).toLowerCase() === String(p.Identifier).toLowerCase())).map((r) => ({ ...r }));
    }
    return [];
  });
}

const newRow = (over: Record<string, unknown> = {}) => ({
  AllocationKind: "vacant", BuildingId: 5, CarparkId: "fresh-1", Comments: null, Identifier: "B12", RentPerAnnum: null, TenantId: null, Type: "carBay", ...over,
});
const sqls = () => db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1]));
const actions = () => ledger.record.mock.calls.map((c: unknown[]) => (c[1] as { action: string }).action);

beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
  versionCounter = 0;
  store = [bay({})];
  ledger.newCorrelationId.mockReturnValue("6f9619ff-8b86-d011-b42d-00c04fc964ff");
  fakeDb();
});

describe("upsertCarparksBulk is create-only", () => {
  it("leaves an existing bay's rent, comments, type and tenant unchanged when a row names it", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [newRow()] }), ctx);
    expect(res.status).toBe(200);
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ CarparkId: "cp-B12", Comments: "sublet to X until June", RentPerAnnum: 2400, TenantId: 9, Type: "motorbike", AllocationKind: "tenant" });
    expect(sqls().some((s) => /UPDATE dbo\.Carparks/.test(s))).toBe(false);
    expect(res.jsonBody.results[0]).toMatchObject({ ok: false, alreadyExists: true, identifier: "B12", existingIdentifier: "B12" });
    expect(res.jsonBody.successCount).toBe(0);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("matches the existing bay case-insensitively and reports the stored identifier", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [newRow({ Identifier: "b12" })] }), ctx);
    expect(res.jsonBody.results[0]).toMatchObject({ alreadyExists: true, existingIdentifier: "B12" });
  });

  it("refuses a bay that exists archived, without writing", async () => {
    store[0].ArchivedAt = new Date("2026-05-01");
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [newRow()] }), ctx);
    expect(res.jsonBody.results[0]).toMatchObject({ ok: false, alreadyExists: true });
    expect(store).toHaveLength(1);
    expect(store[0].RentPerAnnum).toBe(2400);
  });

  it("still adds the other rows, in one transaction, and ledgers each create", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [newRow(), newRow({ CarparkId: "fresh-2", Identifier: "B13" }), newRow({ CarparkId: "fresh-3", Identifier: "B14" })] }), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.successCount).toBe(2);
    expect(res.jsonBody.failureCount).toBe(1);
    expect(store.map((r) => r.Identifier)).toEqual(["B12", "B13", "B14"]);
    expect(db.beginTransaction).toHaveBeenCalledTimes(1);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
    expect(actions()).toEqual(["carpark.create", "carpark.create"]);
    expect(ledger.record.mock.calls[0][1]).toMatchObject({ after: expect.objectContaining({ identifier: "B13" }), buildingId: 5, subject: { id: "fresh-2", type: "carpark" } });
  });

  it("refuses a repeated identifier inside the same request and adds it once", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [newRow({ Identifier: "C1" }), newRow({ CarparkId: "fresh-2", Identifier: "c1" })] }), ctx);
    expect(store.filter((r) => r.Identifier.toLowerCase() === "c1")).toHaveLength(1);
    expect(res.jsonBody.results[1]).toMatchObject({ ok: false, alreadyExists: true });
  });

  it("rolls everything back and writes nothing when a statement fails", async () => {
    const real = db.executeQuery.getMockImplementation() as (...a: unknown[]) => Promise<unknown>;
    db.executeQuery.mockImplementation(async (c: unknown, sql: string, p: unknown) => {
      if (/INSERT INTO dbo\.Carparks/.test(sql) && store.length >= 2) throw new Error("boom");
      return real(c, sql, p);
    });
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [newRow({ Identifier: "B20" }), newRow({ CarparkId: "f2", Identifier: "B21" })] }), ctx);
    expect(res.status).toBe(500);
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });
});

describe("upsertCarparksBulk is bounded and reads back as one act (DF-2)", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => newRow({ CarparkId: `n-${i}`, Identifier: `Z${i}` }));

  it("accepts 200 rows", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: many(200) }), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.successCount).toBe(200);
  });

  it("refuses 201 rows with a 400, opening no transaction and writing nothing", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: many(201) }), ctx);
    expect(res.status).toBe(400);
    expect(res.jsonBody.code).toBe("CARPARK_BATCH_TOO_LARGE");
    expect(db.beginTransaction).not.toHaveBeenCalled();
    expect(sqls().some((s) => /INSERT INTO dbo\.Carparks/.test(s))).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("refuses 400 rows the same way", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: many(400) }), ctx);
    expect(res.status).toBe(400);
  });

  it("gives every ledger row of one batch the same correlation id", async () => {
    await handlers.upsertCarparksBulk(post({ Carparks: many(3) }), ctx);
    const ids = ledger.record.mock.calls.map((c: unknown[]) => (c[1] as { correlationId?: string }).correlationId);
    expect(ids).toHaveLength(3);
    expect(ids.every((id) => id === "6f9619ff-8b86-d011-b42d-00c04fc964ff")).toBe(true);
    expect(ledger.newCorrelationId).toHaveBeenCalledTimes(1);
  });
});

describe("getCarparks returns the row version (DF-4)", () => {
  it("encodes Version as hex rowVersion", async () => {
    const res = await handlers.getCarparks({ headers: { get: () => null }, json: async () => ({}), query: { get: (k: string) => (k === "buildingId" ? "5" : null) } } as unknown as HttpRequest, ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.carparks[0].rowVersion).toBe(hex(store[0].Version));
  });
});

describe("upsertCarpark (single bay) matches by id only", () => {
  const edit = (over: Record<string, unknown> = {}) => ({ rowVersion: hex(store[0].Version), ...newRow({ CarparkId: "cp-B12", Comments: "kept", RentPerAnnum: 2500, AllocationKind: "tenant", TenantId: 9, Type: "motorbike" }), ...over });

  it("updates by CarparkId and ledgers before and after", async () => {
    const res = await handlers.upsertCarpark(post(edit()), ctx);
    expect(res.status).toBe(200);
    expect(store[0].RentPerAnnum).toBe(2500);
    const call = ledger.record.mock.calls[0][1];
    expect(call.action).toBe("carpark.update");
    expect(call.before).toMatchObject({ rentPerAnnum: 2400, comments: "sublet to X until June" });
    expect(call.after).toMatchObject({ rentPerAnnum: 2500, comments: "kept" });
    expect(call.subject).toEqual({ id: "cp-B12", type: "carpark" });
  });

  it("answers 409 and changes nothing when an unknown CarparkId names an identifier already in use", async () => {
    const res = await handlers.upsertCarpark(post(edit({ CarparkId: "fresh-9" })), ctx);
    expect(res.status).toBe(409);
    expect(res.jsonBody.error).toMatch(/B12/);
    expect(store).toHaveLength(1);
    expect(store[0].RentPerAnnum).toBe(2400);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("answers 409 when editing a bay to another bay's identifier", async () => {
    store.push(bay({ CarparkId: "cp-B13", Identifier: "B13", RentPerAnnum: 100 }));
    const res = await handlers.upsertCarpark(post(edit({ CarparkId: "cp-B13", Identifier: "B12" })), ctx);
    expect(res.status).toBe(409);
    expect(store[1]).toMatchObject({ Identifier: "B13", RentPerAnnum: 100 });
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("creates a new bay with a fresh id and ledgers carpark.create", async () => {
    const res = await handlers.upsertCarpark(post(edit({ CarparkId: "fresh-9", Identifier: "B99" })), ctx);
    expect(res.status).toBe(200);
    expect(store.map((r) => r.Identifier)).toEqual(["B12", "B99"]);
    expect(actions()).toEqual(["carpark.create"]);
  });

  it("keeps refusing an archived bay with 409 CARPARK_ARCHIVED", async () => {
    store[0].ArchivedAt = new Date();
    const res = await handlers.upsertCarpark(post(edit()), ctx);
    expect(res.status).toBe(409);
    expect(res.jsonBody.code).toBe("CARPARK_ARCHIVED");
    expect(store[0].RentPerAnnum).toBe(2400);
  });

  it("refuses a caller whose role is not allowed, writing nothing", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "Forbidden" } });
    const res = await handlers.upsertCarpark(post(edit()), ctx);
    expect(res.status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("upsertCarpark edit carries the row version (DF-4, rule 6)", () => {
  const edit = (over: Record<string, unknown> = {}) => ({ ...newRow({ CarparkId: "cp-B12", Comments: "mine", RentPerAnnum: 2500, AllocationKind: "tenant", TenantId: 9, Type: "motorbike" }), ...over });

  it("refuses an edit that sends no version, writing nothing", async () => {
    const res = await handlers.upsertCarpark(post(edit()), ctx);
    expect(res.status).toBe(400);
    expect(res.jsonBody.code).toBe("ROW_VERSION_REQUIRED");
    expect(store[0].RentPerAnnum).toBe(2400);
    expect(sqls().some((s) => /UPDATE dbo\.Carparks/.test(s))).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("answers 409 CARPARK_STALE with the current bay when someone else edited it first, and writes nothing", async () => {
    const readWith = hex(store[0].Version);
    store[0].RentPerAnnum = 3000; // the other person's save
    store[0].Version = nextVersion();
    const res = await handlers.upsertCarpark(post(edit({ rowVersion: readWith })), ctx);
    expect(res.status).toBe(409);
    expect(res.jsonBody.code).toBe("CARPARK_STALE");
    expect(res.jsonBody.currentState).toMatchObject({ carparkId: "cp-B12", rentPerAnnum: 3000 });
    expect(store[0].RentPerAnnum).toBe(3000);
    expect(ledger.record).not.toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("saves when the version matches, returns the new version, and the old one is then stale", async () => {
    const readWith = hex(store[0].Version);
    const res = await handlers.upsertCarpark(post(edit({ rowVersion: readWith })), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.carpark.rowVersion).not.toBe(readWith);
    expect(res.jsonBody.carpark.rowVersion).toBe(hex(store[0].Version));
    const again = await handlers.upsertCarpark(post(edit({ rowVersion: readWith, RentPerAnnum: 1 })), ctx);
    expect(again.status).toBe(409);
    expect(store[0].RentPerAnnum).toBe(2500);
  });

  it("a malformed version is refused like a missing one", async () => {
    const res = await handlers.upsertCarpark(post(edit({ rowVersion: "nope" })), ctx);
    expect(res.status).toBe(400);
  });

  it("adding a new bay through this route needs no version", async () => {
    const res = await handlers.upsertCarpark(post(edit({ CarparkId: "fresh-9", Identifier: "B99" })), ctx);
    expect(res.status).toBe(200);
  });
});

describe("column lengths (P6-3)", () => {
  it("one over-long bay is reported by row and does not roll back the others", async () => {
    const res = await handlers.upsertCarparksBulk(post({ Carparks: [
      newRow({ CarparkId: "f1", Identifier: "C1" }),
      newRow({ CarparkId: "f2", Identifier: "x".repeat(61) }),
      newRow({ CarparkId: "f3", Identifier: "C3" }),
    ] }), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.successCount).toBe(2);
    expect(res.jsonBody.results[1]).toMatchObject({ ok: false });
    expect(res.jsonBody.results[1].error).toMatch(/^Row 2: Identifier is too long: 61 characters, at most 60/);
    expect(store.map((r) => r.Identifier)).toEqual(["B12", "C1", "C3"]);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("a single bay with a long identifier is a 400 naming the field", async () => {
    const res = await handlers.upsertCarpark(post(newRow({ Identifier: "y".repeat(61) })), ctx);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.jsonBody)).toContain("Identifier");
  });

  it("an occupancy note over 500 and a tenant name over 255 are refused by field name before any SQL", async () => {
    db.executeQuery.mockClear();
    const occ = await handlers.upsertOccupancy(post({ Area: "A", BuildingId: 5, Level: "1", Notes: "n".repeat(501), OccupancyId: "o1", SizeSqm: 10, TenantId: 9 }), ctx);
    expect(occ.status).toBe(400);
    expect(occ.jsonBody).toMatchObject({ code: "FIELD_TOO_LONG", field: "Notes" });
    const ten = await handlers.upsertRegisterTenant(post({ BuildingId: 5, LegalName: "L".repeat(256) }), ctx);
    expect(ten.status).toBe(400);
    expect(ten.jsonBody).toMatchObject({ code: "FIELD_TOO_LONG", field: "LegalName" });
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});
