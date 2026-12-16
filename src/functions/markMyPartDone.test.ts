/// <reference types="jest" />
// "My part is done": only the person the job is assigned to, on an open job. One history event and one notice;
// a second press inside the window writes and notifies nothing more; no status or money column is touched.
import { HttpRequest, InvocationContext } from "@azure/functions";
import { partDoneVerdict } from "../jobPartDone";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn() } }));
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn() }));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("t"),
  requireRole: jest.fn().mockResolvedValue(null),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401 }),
  verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ name: "Sam Contractor-Handler", oid: "oid-sam" }),
}));
jest.mock("../escalation/engine", () => ({ raise: jest.fn().mockResolvedValue({ created: true, escalation: {} }) }));
jest.mock("../escalation/adapters", () => ({}));
jest.mock("../ledger/actor", () => ({ resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Sam", role: "user", userId: 5 }) }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn() } }));

const db = require("../db") as { executeQuery: jest.Mock };
const engine = require("../escalation/engine") as { raise: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
require("./markMyPartDone");
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
const handler = (app.http.mock.calls.find((c: unknown[]) => c[0] === "markMyPartDone")![1] as { handler: (r: HttpRequest, c: InvocationContext) => Promise<{ jsonBody?: any; status?: number }> }).handler;
const ctx = { error: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const call = (body: unknown) => handler({ json: async () => body } as unknown as HttpRequest, ctx);

const job = (extra: Record<string, unknown> = {}) => ({ AssignedToUserID: 5, CallerUserID: 5, IsArchived: false, JobID: 7, OwnerUserID: 9, RecentAt: null, Status: "In progress", ...extra });
const given = (row: Record<string, unknown> | null) => db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM dbo.Jobs j") ? (row ? [row] : []) : []));
const writes = () => db.executeQuery.mock.calls.filter((c) => /INSERT|UPDATE/.test(String(c[1])));

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  engine.raise.mockResolvedValue({ created: true, escalation: {} });
});

describe("markMyPartDone", () => {
  it("the assignee writes one event and sends one notice to the owner", async () => {
    given(job());
    const res = await call({ jobId: 7, note: "  Left the keys at reception  " });
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({ alreadyTold: false, notified: true, toldWho: "the person who raised this job" });
    expect(writes()).toHaveLength(1);
    expect(String(writes()[0][1])).toContain("INSERT INTO dbo.JobEvents");
    expect(JSON.stringify(writes()[0][2])).toContain("Left the keys at reception");
    expect(engine.raise).toHaveBeenCalledTimes(1);
    expect(engine.raise.mock.calls[0][1]).toMatchObject({ policyKey: "job.part_done", subjectId: "7", userTargets: [9] });
  });

  it("changes no status and no money column", async () => {
    given(job());
    await call({ jobId: 7 });
    expect(db.executeQuery.mock.calls.some((c) => /UPDATE|Status\s*=|Quotes|PurchaseOrders|Invoices/i.test(String(c[1]).replace(/SELECT[\s\S]*?FROM dbo\.Jobs j[\s\S]*?WHERE j\.JobID = @JobID/, "")))).toBe(false);
  });

  it("a second press inside the window writes and notifies nothing more", async () => {
    given(job({ RecentAt: new Date() }));
    const res = await call({ jobId: 7 });
    expect(res.status).toBe(200);
    expect(res.jsonBody.alreadyTold).toBe(true);
    expect(writes()).toHaveLength(0);
    expect(engine.raise).not.toHaveBeenCalled();
  });

  it("refuses anyone but the assignee with 403, writing nothing", async () => {
    given(job({ CallerUserID: 6 }));
    expect((await call({ jobId: 7 })).status).toBe(403);
    given(job({ CallerUserID: null }));
    expect((await call({ jobId: 7 })).status).toBe(403);
    given(job({ AssignedToUserID: null }));
    expect((await call({ jobId: 7 })).status).toBe(403);
    expect(writes()).toHaveLength(0);
    expect(engine.raise).not.toHaveBeenCalled();
  });

  it("refuses a done or archived job with 409, writing nothing", async () => {
    given(job({ Status: "Done" }));
    expect((await call({ jobId: 7 })).status).toBe(409);
    given(job({ IsArchived: true }));
    expect((await call({ jobId: 7 })).status).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  it("a stranger on a done job gets 403, not 409", async () => {
    given(job({ CallerUserID: 6, Status: "Done" }));
    expect((await call({ jobId: 7 })).status).toBe(403);
  });

  it("keeps the note, and still saves the event when no notice can be written", async () => {
    given(job());
    expect((await call({ jobId: 7, note: "x".repeat(501) })).status).toBe(400);
    expect(writes()).toHaveLength(0);
    engine.raise.mockRejectedValueOnce(new Error("policy_inactive"));
    const res = await call({ jobId: 7 });
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({ notified: false, toldWho: null });
    expect(writes()).toHaveLength(1);
  });

  it("does not notify when the assignee is the owner", async () => {
    given(job({ OwnerUserID: 5 }));
    const res = await call({ jobId: 7 });
    expect(res.jsonBody).toMatchObject({ notified: false });
    expect(engine.raise).not.toHaveBeenCalled();
  });

  it("404 for a job that does not exist", async () => {
    given(null);
    expect((await call({ jobId: 7 })).status).toBe(404);
  });
});

describe("partDoneVerdict", () => {
  it("is the assignee on an open job only", () => {
    const open = { assignedToUserId: 5, isArchived: false, status: "New" };
    expect(partDoneVerdict(open, 5).ok).toBe(true);
    expect(partDoneVerdict(open, 6)).toMatchObject({ status: 403 });
    expect(partDoneVerdict({ ...open, status: "Done" }, 5)).toMatchObject({ status: 409 });
  });
});
