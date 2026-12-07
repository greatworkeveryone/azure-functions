/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn().mockResolvedValue(null),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
}));
jest.mock("../ledger", () => ({ newCorrelationId: jest.fn(() => "corr"), record: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../ledger/actor", () => ({ resolveLedgerActor: jest.fn() }));
jest.mock("../mybuildings-client", () => ({}));

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status?: number; jsonBody?: unknown }>;
const db = require("../db") as Record<string, jest.Mock>;
const { record } = require("../ledger") as { record: jest.Mock };
const { resolveLedgerActor } = require("../ledger/actor") as { resolveLedgerActor: jest.Mock };
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
require("./workRequests");
const hit = app.http.mock.calls.find((c: unknown[]) => c[0] === "resetWorkRequestLocal");
const resetWorkRequestLocal = (hit![1] as { handler: Handler }).handler;

const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const post = (body: unknown) =>
  ({ headers: { get: () => null }, json: jest.fn().mockResolvedValue(body), query: new URLSearchParams() }) as unknown as HttpRequest;
const ACTOR = { kind: "user", name: "Mia Manager", role: "facilities_approval", userId: 5 };
const OVERRIDE = { WorkRequestID: 4, Priority: "High", TotalCost: 1500, CostNotToExceed: 2000, WorkNotes: "Typed in Floorplan", UpdatedBy: "Mia Manager" };

/** Order of the interesting calls: ledger record, delete, commit. */
function order(): string[] {
  const calls: { at: number; label: string }[] = [];
  record.mock.invocationCallOrder.forEach((at) => calls.push({ at, label: "record" }));
  db.executeQuery.mock.calls.forEach((c, i) => {
    if (String(c[1]).startsWith("DELETE FROM WorkRequestOverrides")) calls.push({ at: db.executeQuery.mock.invocationCallOrder[i], label: "delete" });
  });
  db.commitTransaction.mock.invocationCallOrder.forEach((at) => calls.push({ at, label: "commit" }));
  return calls.sort((a, b) => a.at - b.at).map((c) => c.label);
}

beforeEach(() => {
  jest.clearAllMocks();
  resolveLedgerActor.mockResolvedValue(ACTOR);
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
    if (sql.includes("FROM WorkRequestOverrides")) return [OVERRIDE];
    if (sql.includes("FROM WorkRequests wr")) return [{ WorkRequestID: 4 }];
    return [];
  });
});

describe("resetWorkRequestLocal (BL-9)", () => {
  it("records the overrides it removes (before values) in the ledger, in the same transaction, before the delete", async () => {
    const res = await resetWorkRequestLocal(post({ WorkRequestID: 4 }), ctx);

    expect(res.status).toBe(200);
    expect(db.beginTransaction).toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][1]).toMatchObject({
      actor: ACTOR,
      before: expect.objectContaining({ CostNotToExceed: 2000, Priority: "High", TotalCost: 1500, WorkNotes: "Typed in Floorplan" }),
      subject: { id: 4, type: "work_request" },
    });
    expect(order()).toEqual(["record", "delete", "commit"]);
  });

  it("does not delete and does not commit when the ledger row cannot be written", async () => {
    record.mockRejectedValueOnce(new Error("ledger down"));

    const res = await resetWorkRequestLocal(post({ WorkRequestID: 4 }), ctx);

    expect(res.status).toBe(500);
    expect(order()).toEqual(["record"]);
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("writes no ledger row when there was no override to remove", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM WorkRequests wr") ? [{ WorkRequestID: 4 }] : []));

    const res = await resetWorkRequestLocal(post({ WorkRequestID: 4 }), ctx);

    expect(res.status).toBe(200);
    expect(record).not.toHaveBeenCalled();
  });

  it("answers 401 and touches nothing when the caller cannot be resolved", async () => {
    resolveLedgerActor.mockResolvedValueOnce(null);

    const res = await resetWorkRequestLocal(post({ WorkRequestID: 4 }), ctx);

    expect(res.status).toBe(401);
    expect(order()).toEqual([]);
  });
});
