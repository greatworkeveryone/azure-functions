/// <reference types="jest" />
// DL-11: an archived inspection can be brought back, by the roles that may archive, ledgered.
import { HttpRequest, InvocationContext } from "@azure/functions";
import { clearRoleCache } from "../auth";
import { _resetRateLimitForTests } from "../rateLimit";
import { getInspections, restoreInspection } from "./inspections";

jest.mock("../db", () => ({
  beginTransaction: jest.fn(),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn(),
  createRequestConnection: jest.fn(),
  createServiceConnection: jest.fn(),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn(),
}));

jest.mock("../blob-storage", () => ({
  deleteBlob: jest.fn(),
  generateReadSasUrl: jest.fn(() => "https://example.test/blob?sas"),
  uploadBlob: jest.fn(),
}));

const db = require("../db") as {
  commitTransaction: jest.Mock;
  createRequestConnection: jest.Mock;
  createServiceConnection: jest.Mock;
  executeQuery: jest.Mock;
  rollbackTransaction: jest.Mock;
};

const CALLER_OID = "oid-tester";

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

function req(roles: string, body?: unknown): HttpRequest {
  const headers: Record<string, string> = {
    authorization: `Bearer ${makeJwt({ oid: CALLER_OID, name: "Test User", preferred_username: "t@example.com" })}`,
    "x-dev-roles": roles,
  };
  return {
    headers: { get: (key: string) => headers[key.toLowerCase()] ?? null },
    json: async () => body,
    query: { get: () => null },
  } as unknown as HttpRequest;
}

const ctx = (): InvocationContext => ({ error: jest.fn(), log: jest.fn(), warn: jest.fn() }) as unknown as InvocationContext;

type Row = Record<string, unknown>;
type SqlCall = [unknown, string, { name: string; value: unknown }[]];
const calls = (substr: string): SqlCall[] => (db.executeQuery.mock.calls as SqlCall[]).filter(([, sql]) => sql.includes(substr));
const paramsOf = (call: SqlCall): Record<string, unknown> => Object.fromEntries(call[2].map((p) => [p.name, p.value]));

/** Row as the locked in-transaction read returns it. */
function locked(overrides: Row = {}): Row {
  return {
    Id: 7, BuildingId: 10, Status: "draft", Revision: 4, CreatedById: CALLER_OID,
    CompletedAt: null, FirstCompletedAt: null, ArchivedAt: new Date("2026-11-01T00:00:00Z"), MergedIntoId: null, Title: "Level 2", Points: 0, Levels: 0, OperationLogs: 0, MergeTargets: 0,
    RaisedJobs: 0, SourceJobs: 0,
    ...overrides,
  };
}


function mockRow(row: Row): void {
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
    if (sql.includes("WITH (UPDLOCK, HOLDLOCK)") && sql.includes("FROM dbo.Inspections")) return [row];
    return [];
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  clearRoleCache();
  _resetRateLimitForTests();
  db.createRequestConnection.mockResolvedValue({});
  db.createServiceConnection.mockResolvedValue({});
  db.rollbackTransaction.mockResolvedValue(undefined);
  process.env.DEV_ROLE_OVERRIDE_ENABLED = "true";
  process.env.AZURE_FUNCTIONS_ENVIRONMENT = "Development";
});

describe("restoreInspection", () => {
  it("clears the archive stamp, bumps the revision and writes a ledger row", async () => {
    mockRow(locked());
    const res = await restoreInspection(req("facilities_manager", { InspectionId: 7 }), ctx());
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ restored: true });
    const update = calls("ArchivedAt = NULL");
    expect(update).toHaveLength(1);
    expect(update[0][1]).toContain("Revision = Revision + 1");
    expect(calls("DELETE")).toHaveLength(0);
    const ledger = calls("INSERT INTO dbo.DecisionLedger");
    expect(ledger).toHaveLength(1);
    expect(paramsOf(ledger[0])).toMatchObject({ Action: "inspection.restore", SubjectType: "inspection", SubjectId: "7" });
    expect(db.commitTransaction).toHaveBeenCalled();
  });

  it.each(["admin", "director", "facilities_manager"])("lets %s restore any inspection", async (role) => {
    mockRow(locked({ CreatedById: "someone-else" }));
    expect((await restoreInspection(req(role, { InspectionId: 7 }), ctx())).status).toBe(200);
  });

  it("lets plain facilities restore their own, not someone else's", async () => {
    mockRow(locked());
    expect((await restoreInspection(req("facilities", { InspectionId: 7 }), ctx())).status).toBe(200);
    mockRow(locked({ CreatedById: "someone-else" }));
    const res = await restoreInspection(req("facilities", { InspectionId: 7 }), ctx());
    expect(res.status).toBe(403);
    expect(calls("ArchivedAt = NULL")).toHaveLength(1);
  });

  it.each(["accounts", "accounts_manager", "cfo"])("refuses %s with 403 and changes nothing", async (role) => {
    mockRow(locked());
    const res = await restoreInspection(req(role, { InspectionId: 7 }), ctx());
    expect(res.status).toBe(403);
    expect(calls("ArchivedAt = NULL")).toHaveLength(0);
    expect(calls("INSERT INTO dbo.DecisionLedger")).toHaveLength(0);
  });

  it("is idempotent: an inspection that is not archived is left alone and not ledgered", async () => {
    mockRow(locked({ ArchivedAt: null }));
    const res = await restoreInspection(req("admin", { InspectionId: 7 }), ctx());
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ restored: false });
    expect(calls("ArchivedAt = NULL")).toHaveLength(0);
    expect(calls("INSERT INTO dbo.DecisionLedger")).toHaveLength(0);
  });

  it.each([
    ["Status merged", { Status: "merged" }],
    ["MergedIntoId set", { MergedIntoId: 9 }],
  ])("refuses an inspection merged away (%s) with a plain message", async (_l, extra) => {
    mockRow(locked(extra));
    const res = await restoreInspection(req("admin", { InspectionId: 7 }), ctx());
    expect(res.status).toBe(409);
    expect(res.jsonBody.error).toMatch(/merged into another/);
    expect(calls("ArchivedAt = NULL")).toHaveLength(0);
    expect(calls("INSERT INTO dbo.DecisionLedger")).toHaveLength(0);
  });

  it("answers 404 for an unknown inspection and 400 without an id", async () => {
    mockRow(locked());
    db.executeQuery.mockResolvedValue([]);
    expect((await restoreInspection(req("admin", { InspectionId: 7 }), ctx())).status).toBe(404);
    expect((await restoreInspection(req("admin", {}), ctx())).status).toBe(400);
  });
});

describe("getInspections archived filter", () => {
  const listReq = (archived: boolean): HttpRequest => {
    const r = req("facilities_manager");
    (r as unknown as { query: { get: (k: string) => string | null } }).query = { get: (k) => (k === "archived" && archived ? "true" : null) };
    return r;
  };
  it("lists only non-archived by default and only archived when asked", async () => {
    db.executeQuery.mockResolvedValue([]);
    await getInspections(listReq(false), ctx());
    expect(paramsOf(calls("FROM dbo.Inspections i")[0])).toMatchObject({ OnlyArchived: 0 });
    db.executeQuery.mockClear();
    await getInspections(listReq(true), ctx());
    const call = calls("FROM dbo.Inspections i")[0];
    expect(paramsOf(call)).toMatchObject({ OnlyArchived: 1 });
    expect(call[1]).toMatch(/@OnlyArchived = 1 AND i\.ArchivedAt IS NOT NULL/);
  });
});
