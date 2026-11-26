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
beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.FACILITIES];
  query.mockResolvedValue(rows);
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
