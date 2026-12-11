/// <reference types="jest" />
// JA: an email turned into a job never saves unassigned silently: it gets the default for facilities jobs, or the
// "No default assignee is set" line when nobody resolves.
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } }));
jest.mock("../db", () => ({ beginTransaction: jest.fn(), closeConnection: jest.fn(), commitTransaction: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn(), rollbackTransaction: jest.fn() }));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn().mockResolvedValue(null),
  unauthorizedResponse: jest.fn(),
  verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ email: "ops@co.com", name: "Ops User", oid: "oid-1" }),
}));
jest.mock("../blob-storage", () => ({ generateReadSasUrl: jest.fn() }));
jest.mock("../graph", () => ({ graphFetchEmails: jest.fn() }));
jest.mock("../rateLimit", () => ({ checkRateLimit: jest.fn().mockReturnValue({ allowed: true, retryAfterMs: 0 }) }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }));
jest.mock("../jobStatusHelpers", () => ({ advanceJobStatus: jest.fn() }));
jest.mock("../planner", () => ({ resolveActivePlannerTasks: jest.fn() }));
jest.mock("../quote-decisions", () => ({ approveDirectorQuote: jest.fn(), rejectQuote: jest.fn() }));
jest.mock("../jobDefaultAssignee", () => ({ ...jest.requireActual("../jobDefaultAssignee"), resolveDefaultAssigneeCovered: jest.fn() }));

const db = require("../db") as { executeQuery: jest.Mock };
const defaults = require("../jobDefaultAssignee") as { resolveDefaultAssigneeCovered: jest.Mock };
require("./emails");
const registered = (require("@azure/functions") as { app: { http: jest.Mock } }).app.http.mock.calls.find((c: unknown[]) => c[0] === "promoteEmailToJob");
const promoteEmailToJob = (registered![1] as { handler: (r: HttpRequest, c: InvocationContext) => Promise<{ status?: number; jsonBody?: any }> }).handler;
const req = { headers: { get: () => null }, json: jest.fn().mockResolvedValue({ EmailID: 3 }), query: new URLSearchParams() } as unknown as HttpRequest;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const calls = (re: RegExp) => db.executeQuery.mock.calls.filter((c: unknown[]) => re.test(String(c[1])));
const params = (call: unknown[]) => Object.fromEntries((call[2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));

beforeEach(() => {
  jest.clearAllMocks();
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/SELECT EmailID, Subject/.test(sql) ? [{ EmailID: 3, Subject: "Leaking roof" }] : /INSERT INTO Jobs/.test(sql) ? [{ JobID: 77 }] : []));
});

it("saves the default for facilities jobs on the job it makes", async () => {
  defaults.resolveDefaultAssigneeCovered.mockResolvedValue({ name: "Fran Officer", source: "named", userId: 12 });
  const res = await promoteEmailToJob(req, ctx);
  expect(res).toMatchObject({ jsonBody: { jobId: 77 }, status: 200 });
  expect(defaults.resolveDefaultAssigneeCovered).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "facilities" }));
  expect(params(calls(/INSERT INTO Jobs/)[0])).toMatchObject({ AssignedTo: "Fran Officer", AssignedToUserID: 12 });
  expect(calls(/no_default|JobEvents/)).toHaveLength(0);
});

it("writes the no-default line when nobody resolves, and still makes the job", async () => {
  defaults.resolveDefaultAssigneeCovered.mockResolvedValue(null);
  expect((await promoteEmailToJob(req, ctx)).status).toBe(200);
  expect(params(calls(/INSERT INTO Jobs/)[0])).toMatchObject({ AssignedTo: null, AssignedToUserID: null });
  expect(params(calls(/INSERT INTO dbo\.JobEvents/)[0])).toMatchObject({ EventType: "no_default_assignee", JobID: 77, Text: "No default assignee is set for facilities jobs" });
});
