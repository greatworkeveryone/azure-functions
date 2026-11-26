import { HttpRequest, type InvocationContext } from "@azure/functions";
import { AppRole } from "../auth";
import { executeQuery } from "../db";
import { getBuildingDirectory } from "./getBuildingDirectory";
jest.mock("@azure/functions", () => ({
  ...jest.requireActual("@azure/functions"),
  app: { http: jest.fn() },
}));
let roles: string[] = [AppRole.FACILITIES];
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: () => "token",
  requireRole: async (_r: unknown, allowed: string[]) =>
    jest.requireActual("../auth").rolesPassGate(roles, allowed) ? null : { status: 403 },
  rolesForRequest: async () => roles,
}));
jest.mock("../test-data", () => ({ showTestParam: async () => ({ name: "ShowTest", type: 0, value: false }) }));
jest.mock("../db", () => ({
  createRequestConnection: jest.fn(async () => ({})),
  closeConnection: jest.fn(),
  executeQuery: jest.fn(),
}));
const query = jest.mocked(executeQuery),
  ctx = { error: jest.fn() } as unknown as InvocationContext;
const request = (id = "14") =>
  new HttpRequest({ url: `http://localhost/api/getBuildingDirectory?buildingId=${id}`, method: "GET" });
const rows = [
  { TenantId: 1, LegalName: "Acme Pty Ltd", TradingName: "Acme", Status: "current", Expiry: new Date("2027-03-31T00:00:00Z"), PrimaryContactName: "Sam", PrimaryContactPhone: "0400 000 000", PrimaryContactEmail: "sam@acme.test", OccupancyId: "o1", Level: "Level 2", Area: "Suite 201", SizeSqm: 120 },
  { TenantId: 1, LegalName: "Acme Pty Ltd", TradingName: "Acme", Status: "current", Expiry: new Date("2027-03-31T00:00:00Z"), PrimaryContactName: "Sam", PrimaryContactPhone: "0400 000 000", PrimaryContactEmail: "sam@acme.test", OccupancyId: "o2", Level: "Level 2", Area: "Suite 202", SizeSqm: 80 },
  { TenantId: 2, LegalName: "Vacant", TradingName: null, Status: "current", Expiry: null, PrimaryContactName: null, PrimaryContactPhone: null, PrimaryContactEmail: null, OccupancyId: null, Level: null, Area: null, SizeSqm: null },
];
const agreedRows = [
  { TenantId: 1, ServiceKind: "cleaning", Frequency: "weekly" },
  { TenantId: 1, ServiceKind: "air_conditioning", Frequency: "" },
];
// The agreed-services query is told apart by its table; the SQL itself filters archived and out-of-date rows.
const isAgreedQuery = (sql: unknown) => /TenancyAgreedServices/.test(String(sql));
beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.FACILITIES];
  query.mockImplementation(async (_c, sql) => (isAgreedQuery(sql) ? agreedRows : rows));
});
it("refuses the baseline user before querying", async () => {
  roles = [AppRole.USER];
  expect((await getBuildingDirectory(request(), ctx)).status).toBe(403);
  expect(query).not.toHaveBeenCalled();
});
it.each(["0", "NaN", "1.5", "2147483648"])("rejects an invalid building (%s) before querying", async (id) => {
  expect((await getBuildingDirectory(request(id), ctx)).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
it("gives facilities each tenancy with its areas and on-site contact, and no lease end", async () => {
  const result = await getBuildingDirectory(request(), ctx);
  expect(result.status).toBe(200);
  const body = result.jsonBody as { tenancies: Record<string, unknown>[] };
  expect(body.tenancies).toHaveLength(2);
  expect(body.tenancies[0]).toMatchObject({ contact: { name: "Sam", phone: "0400 000 000" }, tenantId: 1 });
  expect((body.tenancies[0].occupancies as unknown[]).length).toBe(2);
  expect(body.tenancies[1].occupancies).toEqual([]);
  for (const tenancy of body.tenancies) expect(tenancy).not.toHaveProperty("expiry");
});
it.each([AppRole.ACCOUNTS, AppRole.DIRECTOR, AppRole.ADMIN])("adds the lease end for %s, who may see lease terms", async (role) => {
  roles = [role];
  const body = (await getBuildingDirectory(request(), ctx)).jsonBody as { tenancies: { expiry?: string | null }[] };
  expect(body.tenancies[0].expiry).toBe("2027-03-31");
  expect(body.tenancies[1].expiry).toBeNull();
});
it("never selects rent or archived records", async () => {
  await getBuildingDirectory(request(), ctx);
  const sql = String(query.mock.calls[0][1]);
  expect(sql).toMatch(/ArchivedAt IS NULL/);
  expect(sql).not.toMatch(/Rent|Deposit|Incentive/i);
});

describe("agreed services (UX5)", () => {
  type Body = { tenancies: { agreedServices?: { frequency: string | null; kind: string }[]; tenantId: number }[] };
  it.each([AppRole.FACILITIES, AppRole.ACCOUNTS, AppRole.DIRECTOR])("gives %s each tenancy's current services as kind and frequency", async (role) => {
    roles = [role];
    const body = (await getBuildingDirectory(request(), ctx)).jsonBody as Body;
    expect(body.tenancies[0].agreedServices).toEqual([
      { frequency: "weekly", kind: "cleaning" },
      { frequency: null, kind: "air_conditioning" },
    ]);
    expect(body.tenancies[1].agreedServices).toEqual([]);
  });
  it("gives a caller without the viewAgreedServices gate none, and never queries the table", async () => {
    roles = [AppRole.FACILITIES];
    // A role may pass the directory gate and not the services gate: model that by narrowing the gate.
    const actionRoles = jest.requireActual("../action-roles") as typeof import("../action-roles");
    const original = actionRoles.ACTION_ROLES.viewAgreedServices.gate;
    (actionRoles.ACTION_ROLES.viewAgreedServices as { gate: readonly AppRole[] }).gate = [AppRole.ADMIN];
    try {
      const body = (await getBuildingDirectory(request(), ctx)).jsonBody as Body;
      for (const tenancy of body.tenancies) expect(tenancy).not.toHaveProperty("agreedServices");
      expect(query.mock.calls.some((call) => isAgreedQuery(call[1]))).toBe(false);
    } finally {
      (actionRoles.ACTION_ROLES.viewAgreedServices as { gate: readonly AppRole[] }).gate = original;
    }
  });
  it("leaves archived and out-of-date services out in the query itself", async () => {
    await getBuildingDirectory(request(), ctx);
    const sql = String(query.mock.calls.find((call) => isAgreedQuery(call[1]))?.[1]);
    expect(sql).toMatch(/s\.ArchivedAt IS NULL/);
    expect(sql).toMatch(/s\.FromDate IS NULL OR s\.FromDate <= CAST\(GETDATE\(\) AS DATE\)/);
    expect(sql).toMatch(/s\.ToDate IS NULL OR s\.ToDate >= CAST\(GETDATE\(\) AS DATE\)/);
    expect(sql).not.toMatch(/Description|Notes|ClauseRef|Rent/);
  });
  it("runs two queries however many tenancies the building has", async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...rows[0], TenantId: 100 + i, OccupancyId: `o${i}` }));
    query.mockImplementation(async (_c, sql) => (isAgreedQuery(sql) ? agreedRows : many));
    await getBuildingDirectory(request(), ctx);
    expect(query).toHaveBeenCalledTimes(2);
  });
});
