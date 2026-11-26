/// <reference types="jest" />
// UX2: the services agreed with a tenant. Roles (view: the tenancy desk and facilities; edit: the tenancy
// desk), validation, version conflicts, archive with a reason, and the ledger entry for each change.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpRequest, InvocationContext } from "@azure/functions";
import { findDestructiveStatements } from "../migrate-files";

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status: number; jsonBody?: any }>;

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  const g = globalThis as unknown as { __uxHandlers?: Record<string, Handler> };
  g.__uxHandlers = g.__uxHandlers ?? {};
  return {
    ...actual,
    app: { ...actual.app, http: (name: string, opts: { handler: Handler }) => void ((g.__uxHandlers as Record<string, Handler>)[name] = opts.handler), timer: jest.fn() },
  };
});
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("tok"),
  requireRole: jest.fn().mockResolvedValue(null),
}));
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../test-data", () => ({ showTestParam: jest.fn().mockResolvedValue({ name: "ShowTest", type: 0, value: false }) }));
jest.mock("../ledger");
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Ann Accounts", role: "accounts_manager", userId: 7 }),
}));

import { ACTION_ROLES } from "../action-roles";
import { AppRole } from "../auth";

const auth = jest.requireMock("../auth") as { requireRole: jest.Mock };
const db = jest.requireMock("../db") as Record<"commitTransaction" | "executeQuery" | "rollbackTransaction", jest.Mock>;
const ledger = jest.requireMock("../ledger") as { record: jest.Mock };

require("./agreedServices");
const handlers = (globalThis as unknown as { __uxHandlers: Record<string, Handler> }).__uxHandlers;

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const post = (body: unknown) => ({ headers: { get: () => null }, json: async () => body, query: new URLSearchParams() }) as unknown as HttpRequest;
const get = (query: string) => ({ headers: { get: () => null }, query: new URLSearchParams(query) }) as unknown as HttpRequest;

const VALID = { Description: "Cleaned three evenings a week", Frequency: "Mon, Wed, Fri", PaidBy: "outgoings", ServiceKind: "cleaning", TenantId: 7 };
const storedRow = (over: Record<string, unknown> = {}) => ({
  AgreedServiceId: "svc-1", ArchivedAt: null, BuildingId: 3, ClauseRef: null, ContractorId: null, ContractorName: null, CreatedAt: new Date(),
  CreatedByName: "Ann Accounts", Description: "Cleaned three evenings a week", Frequency: "Mon, Wed, Fri", FromDate: null, Notes: null,
  PaidBy: "outgoings", ServiceKind: "cleaning", TenantId: 7, ToDate: null, UpdatedAt: new Date(), UpdatedByName: "Ann Accounts", Version: 3, ...over,
});

let stored: Record<string, unknown> | null;
beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
  stored = storedRow();
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
    if (/FROM dbo\.Tenants WITH/.test(sql)) return [{ ArchivedAt: null, BuildingId: 3 }];
    if (/WITH \(UPDLOCK, HOLDLOCK\)/.test(sql)) return stored ? [stored] : [];
    if (/WHERE s\.AgreedServiceId = @Id/.test(sql)) return stored ? [stored] : [];
    return [];
  });
});

const ran = (pattern: RegExp) => db.executeQuery.mock.calls.some((call: unknown[]) => pattern.test(String(call[1])));

describe("who may read and who may write", () => {
  it("reads are the tenancy desk and facilities; writes are the tenancy desk and facilities managers", async () => {
    await handlers.getAgreedServices(get("tenancyId=7"), ctx);
    await handlers.upsertAgreedService(post(VALID), ctx);
    await handlers.archiveAgreedService(post({ AgreedServiceId: "svc-1", Reason: "x", Version: 3 }), ctx);
    await handlers.unarchiveAgreedService(post({ AgreedServiceId: "svc-1", Reason: "x", Version: 3 }), ctx);
    const gates = auth.requireRole.mock.calls.map((call: unknown[]) => call[1]);
    expect(gates).toEqual([ACTION_ROLES.viewAgreedServices.gate, ACTION_ROLES.editAgreedServices.gate, ACTION_ROLES.editAgreedServices.gate, ACTION_ROLES.editAgreedServices.gate]);
    expect(gates[0]).toEqual(expect.arrayContaining([AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.DIRECTOR]));
    expect(gates[1]).toEqual([AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.ADMIN, AppRole.DIRECTOR, AppRole.FACILITIES_APPROVAL]);
    expect(gates[1]).not.toContain(AppRole.FACILITIES);
  });

  it.each(["getAgreedServices", "upsertAgreedService", "archiveAgreedService", "unarchiveAgreedService"])("%s answers 403 before touching the database", async (name) => {
    auth.requireRole.mockResolvedValue({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect((await handlers[name](name === "getAgreedServices" ? get("tenancyId=7") : post(VALID), ctx)).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("reading", () => {
  it("lists by one tenancy or several, leaving archived services out unless asked", async () => {
    const res = await handlers.getAgreedServices(get("tenancyIds=7,9"), ctx);
    expect(res.status).toBe(200);
    const sql = String(db.executeQuery.mock.calls[0][1]);
    expect(sql).toMatch(/s\.TenantId IN \(@T0, @T1\)/);
    expect(sql).toMatch(/s\.ArchivedAt IS NULL/);
    await handlers.getAgreedServices(get("tenancyId=7&includeArchived=true"), ctx);
    expect(String(db.executeQuery.mock.calls[1][1])).not.toMatch(/s\.ArchivedAt IS NULL/);
  });

  it.each(["", "tenancyId=abc", "tenancyIds=1,x", "buildingId=1.5"])("refuses the query %p", async (query) => {
    expect((await handlers.getAgreedServices(get(query), ctx)).status).toBe(400);
  });
});

describe("creating", () => {
  it("writes the row with the building of the tenancy, the actor from the token, and a ledger entry", async () => {
    const res = await handlers.upsertAgreedService(post(VALID), ctx);
    expect(res.status).toBe(201);
    const insert = db.executeQuery.mock.calls.find((call: unknown[]) => /INSERT INTO dbo\.TenancyAgreedServices/.test(String(call[1])))!;
    const params = Object.fromEntries((insert[2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));
    expect(params).toMatchObject({ BuildingId: 3, ByName: "Ann Accounts", PaidBy: "outgoings", ServiceKind: "cleaning", TenantId: 7 });
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "agreed_service.create", buildingId: 3, tenantId: 7 }));
    expect(db.commitTransaction).toHaveBeenCalled();
  });

  it("ignores a PaidBy or actor smuggled in the body that the server does not own", async () => {
    await handlers.upsertAgreedService(post({ ...VALID, CreatedByName: "Somebody Else", ById: "x" }), ctx);
    const insert = db.executeQuery.mock.calls.find((call: unknown[]) => /INSERT INTO/.test(String(call[1])))!;
    const names = (insert[2] as { name: string }[]).map((p) => p.name);
    expect(names.filter((n) => n === "ByName")).toHaveLength(1);
    expect((insert[2] as { name: string; value: unknown }[]).find((p) => p.name === "ByName")?.value).toBe("Ann Accounts");
  });

  it.each([
    ["no description", { Description: "  " }],
    ["an unknown kind", { ServiceKind: "gardening" }],
    ["an unknown payer", { PaidBy: "tenant" }],
    ["a date that is not one", { FromDate: "01/02/2026" }],
    ["an end before the start", { FromDate: "2026-05-01", ToDate: "2026-04-01" }],
    ["a contractor that is not an id", { ContractorId: "acme" }],
  ])("refuses %s with 400 and writes nothing", async (_label, over) => {
    expect((await handlers.upsertAgreedService(post({ ...VALID, ...over }), ctx)).status).toBe(400);
    expect(ran(/INSERT|UPDATE/)).toBe(false);
  });

  it("refuses a tenancy that is not there (404) or archived (409)", async () => {
    db.executeQuery.mockImplementationOnce(async () => []);
    expect((await handlers.upsertAgreedService(post(VALID), ctx)).status).toBe(404);
    db.executeQuery.mockImplementationOnce(async () => [{ ArchivedAt: new Date(), BuildingId: 3 }]);
    expect((await handlers.upsertAgreedService(post(VALID), ctx)).status).toBe(409);
    expect(ran(/INSERT/)).toBe(false);
  });
});

describe("editing", () => {
  const EDIT = { ...VALID, AgreedServiceId: "svc-1", Version: 3 };

  it("applies the edit under the version the person read, bumps it, and ledgers before and after", async () => {
    const res = await handlers.upsertAgreedService(post({ ...EDIT, Frequency: "Daily" }), ctx);
    expect(res.status).toBe(200);
    const update = db.executeQuery.mock.calls.find((call: unknown[]) => /UPDATE dbo\.TenancyAgreedServices/.test(String(call[1])))!;
    expect(String(update[1])).toMatch(/Version = Version \+ 1/);
    expect(String(update[1])).toMatch(/AND Version = @Expected/);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "agreed_service.edit", after: expect.any(Object), before: expect.any(Object) }));
  });

  it("answers 409 naming who changed it when the version is stale, and writes nothing", async () => {
    stored = storedRow({ UpdatedByName: "Bea Director", Version: 4 });
    const res = await handlers.upsertAgreedService(post(EDIT), ctx);
    expect(res.status).toBe(409);
    expect(res.jsonBody.error).toContain("Bea Director");
    expect(ran(/UPDATE dbo\.TenancyAgreedServices/)).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("needs a version to edit, and refuses an archived service", async () => {
    expect((await handlers.upsertAgreedService(post({ ...VALID, AgreedServiceId: "svc-1" }), ctx)).status).toBe(400);
    stored = storedRow({ ArchivedAt: new Date() });
    expect((await handlers.upsertAgreedService(post(EDIT), ctx)).status).toBe(409);
  });

  it("rolls back, and answers 400, when the ledger refuses the entry", async () => {
    const { LedgerValidationError } = jest.requireMock("../ledger") as { LedgerValidationError: new (m: string) => Error };
    ledger.record.mockRejectedValueOnce(new LedgerValidationError("no reason"));
    const res = await handlers.upsertAgreedService(post(EDIT), ctx);
    expect(res.status).toBe(400);
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });
});

describe("archiving: a service is archived with a reason, never deleted", () => {
  const BODY = { AgreedServiceId: "svc-1", Reason: "Contract with the cleaner ended", Version: 3 };

  it("stamps who and why, ledgers it with the reason, and runs no DELETE", async () => {
    const res = await handlers.archiveAgreedService(post(BODY), ctx);
    expect(res.status).toBe(200);
    expect(ran(/SET ArchivedAt = SYSUTCDATETIME\(\), ArchivedBy = @ByName, ArchiveReason = @Reason/)).toBe(true);
    expect(ran(/DELETE/i)).toBe(false);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "agreed_service.archive", reason: BODY.Reason }));
  });

  it.each([{ Reason: "  " }, { Reason: undefined }, { Version: undefined }, { AgreedServiceId: "" }])("needs a reason, a version and an id (%p)", async (over) => {
    expect((await handlers.archiveAgreedService(post({ ...BODY, ...over }), ctx)).status).toBe(400);
    expect(ran(/UPDATE/)).toBe(false);
  });

  it("answers 409 on a stale version, and when it is already archived", async () => {
    stored = storedRow({ Version: 9 });
    expect((await handlers.archiveAgreedService(post(BODY), ctx)).status).toBe(409);
    stored = storedRow({ ArchivedAt: new Date() });
    expect((await handlers.archiveAgreedService(post(BODY), ctx)).status).toBe(409);
    expect(ran(/UPDATE dbo\.TenancyAgreedServices/)).toBe(false);
  });

  it("restores an archived service with a reason", async () => {
    stored = storedRow({ ArchivedAt: new Date() });
    const res = await handlers.unarchiveAgreedService(post(BODY), ctx);
    expect(res.status).toBe(200);
    expect(ran(/SET ArchivedAt = NULL/)).toBe(true);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "agreed_service.unarchive" }));
  });
});

describe("migration 202", () => {
  const sql = readFileSync(join(__dirname, "..", "..", "migrations", "202_tenancy_agreed_services.sql"), "utf8");

  it("is additive (no destructive statement) and safe to run twice (every create is guarded)", () => {
    expect(findDestructiveStatements(sql)).toEqual([]);
    expect(sql).toMatch(/IF OBJECT_ID\(N'dbo\.TenancyAgreedServices', N'U'\) IS NULL/);
    expect(sql.match(/CREATE INDEX/g)).toHaveLength(2);
    expect(sql.match(/IF NOT EXISTS \(SELECT 1 FROM sys\.indexes/g)).toHaveLength(2);
  });

  it("carries the version, archive columns, kind list and payer list the routes rely on", () => {
    for (const column of ["Version", "ArchivedAt", "ArchivedBy", "ArchiveReason", "CreatedById", "UpdatedById", "ContractorId", "ClauseRef"]) {
      expect(sql).toContain(column);
    }
    for (const kind of ["cleaning", "air_conditioning", "security", "waste", "grounds", "lift", "fire_services", "pest_control", "car_parking", "after_hours_access", "utilities", "signage", "other"]) {
      expect(sql).toContain(`N'${kind}'`);
    }
  });
});
