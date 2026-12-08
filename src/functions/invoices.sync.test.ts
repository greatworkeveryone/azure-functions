/// <reference types="jest" />
// BL-10: the invoice mirror never writes a blank name over a stored one, and says how many rows changed.
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});

jest.mock("../db", () => {
  const actual = jest.requireActual("../db");
  return {
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    buildUpdateSet: actual.buildUpdateSet,
    closeConnection: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    createRequestConnection: jest.fn().mockResolvedValue({}),
    executeQuery: jest.fn(),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    requireRole: jest.fn().mockResolvedValue(null),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn().mockResolvedValue({
      email: "ann@randazzo.properties",
      name: "Ann Accounts",
      oid: "ann-oid",
    }),
  };
});

jest.mock("../approval-limits-db", () => ({ getCachedApprovalLimits: jest.fn().mockResolvedValue([]) }));
jest.mock("../mybuildings-client", () => ({ fetchInvoices: jest.fn() }));
jest.mock("../mybuildings-client", () => ({ fetchInvoices: jest.fn() }));
jest.mock("../planner", () => ({ resolveActivePlannerTasks: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../jobPlannerSync", () => ({ syncJobActionTriggersStandalone: jest.fn().mockResolvedValue(undefined) }));

const db = require("../db") as { executeQuery: jest.Mock };
const myb = require("../mybuildings-client") as { fetchInvoices: jest.Mock };
require("./invoices");
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ jsonBody?: any; status?: number }>;
const sync = (app.http.mock.calls.find((c: unknown[]) => c[0] === "syncInvoices")?.[1] as { handler: Handler }).handler;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const request = { headers: { get: () => null }, json: jest.fn().mockResolvedValue({ queryParams: "statusid=17" }), query: new URLSearchParams() } as unknown as HttpRequest;

const STORED = {
  BuildingID: 5, BuildingName: "Smith House", ContractorID: 9, ContractorName: "Acme", DateApproved: "2026-01-02", GLAccountCode: "6100", GSTAmount: 10,
  InvoiceAmount: 100, InvoiceDate: "2026-01-01", InvoiceNumber: "A1", InvoicePDFURL: null, JobCode: "J1", Status: "Approved", StatusID: 17, TotalAmount: 110, WorkRequestID: 3,
};
const UPSTREAM = { ...STORED, InvoiceID: 1 };
const updates = () => db.executeQuery.mock.calls.filter((c: unknown[]) => /UPDATE Invoices SET/.test(String(c[1])));
const stored = () => db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/FROM Invoices WHERE InvoiceID/.test(sql) ? [{ Id: 1, ...STORED }] : []));

beforeEach(() => jest.clearAllMocks());

describe("syncInvoices", () => {
  it("an upstream row with a blank name leaves the stored name alone", async () => {
    stored();
    myb.fetchInvoices.mockResolvedValue([{ ...UPSTREAM, BuildingName: "", ContractorName: " " }]);
    const res = await sync(request, ctx);
    const sql = String(updates()[0][1]);
    expect(sql).toMatch(/BuildingName=COALESCE\(NULLIF\(LTRIM\(RTRIM\(@BuildingName\)\), ''\), BuildingName\)/);
    expect(sql).toMatch(/ContractorName=COALESCE\(NULLIF\(LTRIM\(RTRIM\(@ContractorName\)\), ''\), ContractorName\)/);
    expect(res.jsonBody).toMatchObject({ changed: 0, updated: 1 });
  });

  it("counts a row that really changed, and warns on an unexpected volume", async () => {
    stored();
    myb.fetchInvoices.mockResolvedValue(Array.from({ length: 25 }, (_, i) => ({ ...UPSTREAM, InvoiceID: i + 1, StatusID: 18 })));
    const res = await sync(request, ctx);
    expect(res.jsonBody.changed).toBe(25);
    expect(ctx.warn).toHaveBeenCalledWith(expect.stringMatching(/syncInvoices: changed 25 of 25/));
  });
});
