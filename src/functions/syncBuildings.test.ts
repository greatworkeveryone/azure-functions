/// <reference types="jest" />
// BL-10: the buildings mirror never writes a blank over a stored name or address, and says how many rows changed.
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createRequestConnection: jest.fn().mockResolvedValue({ id: "connection" }),
  executeQuery: jest.fn(),
}));
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return { ...actual, extractToken: jest.fn().mockReturnValue("mock-token"), requireRole: jest.fn().mockResolvedValue(null) };
});
jest.mock("../mybuildings-client", () => ({ fetchAllBuildings: jest.fn() }));
jest.mock("./getBuildings", () => ({ clearBuildingsCache: jest.fn() }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));

const db = require("../db") as { executeQuery: jest.Mock };
const myb = require("../mybuildings-client") as { fetchAllBuildings: jest.Mock };
type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ jsonBody?: any; status?: number }>;
require("./syncBuildings");
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
const sync = (app.http.mock.calls.find((c: unknown[]) => c[0] === "syncBuildings")?.[1] as { handler: Handler }).handler;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const request = { headers: { get: () => null }, query: new URLSearchParams() } as unknown as HttpRequest;

const STORED = {
  Active: true, BuildingAddress: "1 Smith St", BuildingCode: "B1", BuildingName: "Smith House", ContactPhoneNumber: null,
  InvoicingAddress: "PO Box 1", LastModifiedDate: "2026-01-01", Levels: null, NLA: null, Region: "NT", RegionID: 1, ThirdPartySystem_BuildingID: null,
};
const UPSTREAM = { Active: true, BuildingAddress: "1 Smith St", BuildingCode: "B1", BuildingID: 5, BuildingName: "Smith House", InvoicingAddress: "PO Box 1", LastModifiedDate: "2026-01-01", Region: "NT", RegionID: 1 };
const updates = () => db.executeQuery.mock.calls.filter((c: unknown[]) => /UPDATE Buildings SET/.test(String(c[1])));
function stored(rows: Record<string, unknown>[]) {
  let i = 0;
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/FROM Buildings WHERE BuildingID/.test(sql) ? [{ Id: 1, ...rows[Math.min(i++, rows.length - 1)] }] : []));
}

beforeEach(() => jest.clearAllMocks());

describe("syncBuildings", () => {
  it("an upstream row with a blank name leaves the stored name alone", async () => {
    stored([STORED]);
    myb.fetchAllBuildings.mockResolvedValue([{ ...UPSTREAM, BuildingName: "  ", BuildingAddress: null, InvoicingAddress: "" }]);
    const res = await sync(request, ctx);
    const sql = String(updates()[0][1]);
    expect(sql).toMatch(/BuildingName=COALESCE\(NULLIF\(LTRIM\(RTRIM\(@BuildingName\)\), ''\), BuildingName\)/);
    expect(sql).toMatch(/BuildingAddress=COALESCE\(NULLIF\(LTRIM\(RTRIM\(@BuildingAddress\)\), ''\), BuildingAddress\)/);
    expect(sql).toMatch(/InvoicingAddress=COALESCE\(NULLIF\(LTRIM\(RTRIM\(@InvoicingAddress\)\), ''\), InvoicingAddress\)/);
    expect(res.jsonBody.changed).toBe(0);
  });

  it("counts a row whose name really changed", async () => {
    stored([STORED]);
    myb.fetchAllBuildings.mockResolvedValue([{ ...UPSTREAM, BuildingName: "Smith Tower" }]);
    const res = await sync(request, ctx);
    expect(res.jsonBody).toMatchObject({ changed: 1, inserted: 0, updated: 1 });
  });

  it("warns, with counts, when one run changes an unexpected volume", async () => {
    stored([STORED]);
    myb.fetchAllBuildings.mockResolvedValue(Array.from({ length: 30 }, (_, i) => ({ ...UPSTREAM, BuildingID: i + 1, BuildingName: `Renamed ${i}` })));
    const res = await sync(request, ctx);
    expect(res.jsonBody.changed).toBe(30);
    expect(ctx.warn).toHaveBeenCalledWith(expect.stringMatching(/changed 30 of 30 fetched rows/));
  });

  it("does not warn on an ordinary run", async () => {
    stored([STORED]);
    myb.fetchAllBuildings.mockResolvedValue([UPSTREAM]);
    await sync(request, ctx);
    expect(ctx.warn).not.toHaveBeenCalled();
  });
});
