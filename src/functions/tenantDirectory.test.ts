/// <reference types="jest" />
// UX2: the tenant register read. Facilities read it, but never see rent.
import { HttpRequest, InvocationContext } from "@azure/functions";

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status: number; jsonBody?: any }>;

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  const g = globalThis as unknown as { __tdHandlers?: Record<string, Handler> };
  g.__tdHandlers = g.__tdHandlers ?? {};
  return {
    ...actual,
    app: { ...actual.app, http: (name: string, opts: { handler: Handler }) => void ((g.__tdHandlers as Record<string, Handler>)[name] = opts.handler), timer: jest.fn() },
  };
});
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("tok"),
  requireRole: jest.fn().mockResolvedValue(null),
  rolesForRequest: jest.fn(),
}));
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn() }));
jest.mock("../test-data", () => ({ showTestParam: jest.fn().mockResolvedValue({ name: "ShowTest", type: 0, value: false }) }));

import { ACTION_ROLES } from "../action-roles";
import { AppRole } from "../auth";

const auth = jest.requireMock("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock };
const db = jest.requireMock("../db") as { executeQuery: jest.Mock };
require("./tenantDirectory");
const handler = (globalThis as unknown as { __tdHandlers: Record<string, Handler> }).__tdHandlers.getTenantDirectory;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const req = (query = "") => ({ headers: { get: () => null }, query: new URLSearchParams(query) }) as unknown as HttpRequest;

beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
  auth.rolesForRequest.mockResolvedValue([AppRole.ACCOUNTS]);
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) =>
    /FROM dbo\.TenantOccupancies/.test(sql)
      ? [{ Area: "Suite 4", Level: "Level 3", TenantId: 7 }, { Area: "", Level: "Level 4", TenantId: 7 }]
      : [{ BuildingId: 3, Commencement: new Date("2024-01-01"), NextReviewDate: new Date("2027-01-01"), Expiry: new Date("2027-01-31"), LegalName: "Acme Pty Ltd", OpenJobs: 2, PrimaryContactName: "Jo", RentPerAnnum: 120000, Status: "current", TenantId: 7 }],
  );
});

it("is gated by the roles table's viewTenantRegister: the tenancy desk and facilities", async () => {
  await handler(req(), ctx);
  expect(auth.requireRole.mock.calls[0][1]).toEqual(ACTION_ROLES.viewTenantRegister.gate);
  expect(ACTION_ROLES.viewTenantRegister.gate).toEqual(expect.arrayContaining([AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS]));
  auth.requireRole.mockResolvedValue({ jsonBody: {}, status: 403 });
  expect((await handler(req(), ctx)).status).toBe(403);
});

it("gives the tenancy desk the rent, and the premises and open job count", async () => {
  const res = await handler(req("buildingId=3"), ctx);
  expect(res.status).toBe(200);
  expect(res.jsonBody.tenants[0]).toMatchObject({ expiry: "2027-01-31", openJobs: 2, premises: ["Level 3 / Suite 4", "Level 4"], rentPerAnnum: 120000, tenantId: 7 });
  expect(String(db.executeQuery.mock.calls[0][1])).toMatch(/t\.BuildingId = @BuildingId/);
  expect(db.executeQuery.mock.calls[0][2]).toEqual(expect.arrayContaining([expect.objectContaining({ name: "BuildingId", value: 3 })]));
});

it("withholds rent and review figures from facilities, server-side", async () => {
  auth.rolesForRequest.mockResolvedValue([AppRole.FACILITIES]);
  const res = await handler(req(), ctx);
  expect(res.jsonBody.tenants[0].rentPerAnnum).toBeNull();
  expect(res.jsonBody.tenants[0].nextReviewDate).toBeNull();
  const payload = JSON.stringify(res.jsonBody);
  expect(payload).not.toContain("120000");
  expect(payload).not.toMatch(/rentPerAnnum":\d/);
  expect(payload).not.toContain("2027-01-01");
});

it("leaves archived tenancies out and refuses a bad building id", async () => {
  await handler(req(), ctx);
  expect(String(db.executeQuery.mock.calls[0][1])).toMatch(/t\.ArchivedAt IS NULL/);
  expect((await handler(req("buildingId=x"), ctx)).status).toBe(400);
});
