/// <reference types="jest" />
// EFF-1: the job payload carries the linked work request's myBuildings job code, so the Job Board no longer downloads
// every work request just to print it.
import type { HttpRequest, InvocationContext } from "@azure/functions";

export {};

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn().mockResolvedValue([]) }));
jest.mock("../auth", () => ({ ...jest.requireActual("../auth"), extractToken: jest.fn(() => "token"), requireRole: jest.fn().mockResolvedValue(null) }));

type Handler = (request: HttpRequest, context: InvocationContext) => Promise<unknown>;
const db = require("../db") as { executeQuery: jest.Mock };
require("./jobs");
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
const handler = (name: string): Handler => (app.http.mock.calls.find((c: unknown[]) => c[0] === name)![1] as { handler: Handler }).handler;
const context = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const jobSelects = () => db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1])).filter((sql: string) => /FROM Jobs\b/.test(sql) && /JobID, BuildingID/.test(sql));

describe("job reads include WorkRequestJobCode", () => {
  it("getJobs and getJob select the linked request's job code through a lookup, not a join that could multiply rows", async () => {
    await handler("getJobs")({ headers: { get: () => null }, query: new URLSearchParams() } as unknown as HttpRequest, context);
    await handler("getJob")({ headers: { get: () => null }, query: new URLSearchParams({ jobId: "5" }) } as unknown as HttpRequest, context);
    const selects = jobSelects();
    expect(selects.length).toBeGreaterThanOrEqual(2);
    for (const sql of selects) {
      expect(sql).toMatch(/\(SELECT wr\.JobCode FROM dbo\.WorkRequests wr WHERE wr\.WorkRequestID = Jobs\.WorkRequestID\) AS WorkRequestJobCode/);
    }
  });
});
