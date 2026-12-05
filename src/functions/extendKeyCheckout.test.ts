/// <reference types="jest" />
// Extending a handover's due date. No SQL Server here: a small fake keeps the
// batch, its checkouts and the extension rows, applies the statements the handler
// sends, and rolls back with the transaction.
import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn() } };
});
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  errorResponse: jest.fn().mockReturnValue({ jsonBody: { error: "Error" }, status: 500 }),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn().mockResolvedValue(null),
  unauthorizedResponse: jest.fn().mockReturnValue({ jsonBody: { error: "Unauthorized" }, status: 401 }),
  verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ oid: "oid-ann", name: "Ann Officer", email: "ann@example.com" }),
}));
jest.mock("../db", () => ({
  beginTransaction: jest.fn(),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn(),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn(),
}));

import "./extendKeyCheckout";
import { AppRole } from "../auth";
import { EXTEND_KEY_CHECKOUT_ROLES } from "../keyRoles";

type Row = Record<string, unknown>;
type Param = { name: string; value: unknown };
type Handler = (request: HttpRequest, context: InvocationContext) => Promise<HttpResponseInit>;

const handler = (app.http as unknown as jest.Mock).mock.calls.find(([name]) => name === "extendKeyCheckout")![1].handler as Handler;
const auth = require("../auth") as Record<"extractToken" | "requireRole", jest.Mock>;
const db = require("../db") as Record<"beginTransaction" | "commitTransaction" | "executeQuery" | "rollbackTransaction", jest.Mock>;
const context = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const call = (body: unknown) =>
  handler(({ headers: { get: () => null }, json: async () => body, query: { get: () => null } }) as unknown as HttpRequest, context);

const NOW = new Date("2026-12-05T01:00:00Z");
const CURRENT = new Date("2026-11-29T00:00:00Z");

interface World { batch: Row | null; checkouts: Row[]; extensions: Row[] }
let world: World;
let snapshot: World | null;
let sql: string[];

const copy = (w: World): World => ({ batch: w.batch && { ...w.batch }, checkouts: w.checkouts.map((r) => ({ ...r })), extensions: w.extensions.map((r) => ({ ...r })) });

beforeEach(() => {
  jest.clearAllMocks();
  auth.extractToken.mockReturnValue("mock-token");
  auth.requireRole.mockResolvedValue(null);
  world = {
    batch: { Id: 4, ExpectedReturnAt: CURRENT },
    checkouts: [
      { BatchId: 4, KeyId: 7, KeyNumber: "EXT-003", CheckedInAt: null },
      { BatchId: 4, KeyId: 8, KeyNumber: "EXT-007", CheckedInAt: null },
    ],
    extensions: [],
  };
  snapshot = null;
  sql = [];
  db.beginTransaction.mockImplementation(async () => { snapshot = copy(world); });
  db.commitTransaction.mockImplementation(async () => { snapshot = null; });
  db.rollbackTransaction.mockImplementation(async () => { if (snapshot) world = snapshot; snapshot = null; });
  db.executeQuery.mockImplementation(async (_c: unknown, text: string, params: Param[] = []) => {
    const one = (n: string) => params.find((p) => p.name === n)?.value;
    sql.push(text);
    if (/SELECT DISTINCT KeyId FROM dbo\.KeyCheckouts/.test(text)) {
      return [...new Set(world.checkouts.filter((c) => c.BatchId === one("BatchId")).map((c) => c.KeyId as number))].sort().map((KeyId) => ({ KeyId }));
    }
    if (/FROM dbo\.Keys WITH \(UPDLOCK/.test(text)) return [{ Id: one("KeyId") }];
    if (/FROM dbo\.KeyCheckoutBatches WITH \(UPDLOCK/.test(text)) {
      return world.batch && world.batch.Id === one("BatchId") ? [{ ExpectedReturnAt: world.batch.ExpectedReturnAt, Now: NOW }] : [];
    }
    if (/SELECT k\.Id, k\.KeyNumber/.test(text)) {
      return world.checkouts.filter((c) => c.BatchId === one("BatchId") && c.CheckedInAt === null).map((c) => ({ Id: c.KeyId, KeyNumber: c.KeyNumber }));
    }
    if (/INSERT INTO dbo\.KeyCheckoutExtensions/.test(text)) {
      world.extensions.push({
        BatchId: one("BatchId"), PreviousExpectedReturnAt: one("Previous"), NewExpectedReturnAt: one("New"),
        Reason: one("Reason"), ExtendedById: one("ById"), ExtendedByName: one("ByName"),
      });
      return [];
    }
    if (/UPDATE dbo\.KeyCheckoutBatches SET ExpectedReturnAt/.test(text)) {
      world.batch!.ExpectedReturnAt = one("New");
      return [];
    }
    throw new Error(`unexpected SQL: ${text}`);
  });
});

const writes = () => sql.filter((t) => /^\s*(INSERT|UPDATE|DELETE)/i.test(t));

describe("extendKeyCheckout", () => {
  it("moves the due date and keeps the old one in the extension row", async () => {
    const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12", reason: "  Still on site  " });
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({
      batchId: 4,
      expectedReturnAt: new Date("2026-12-12T00:00:00Z"),
      previousExpectedReturnAt: CURRENT,
      keys: [{ id: 7, keyNumber: "EXT-003" }, { id: 8, keyNumber: "EXT-007" }],
    });
    expect(world.batch!.ExpectedReturnAt).toEqual(new Date("2026-12-12T00:00:00Z"));
    expect(world.extensions).toEqual([
      {
        BatchId: 4, PreviousExpectedReturnAt: CURRENT, NewExpectedReturnAt: new Date("2026-12-12T00:00:00Z"),
        Reason: "Still on site", ExtendedById: "oid-ann", ExtendedByName: "Ann Officer",
      },
    ]);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("inserts the extension row before it moves the batch", async () => {
    await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
    const w = writes();
    expect(w).toHaveLength(2);
    expect(w[0]).toMatch(/INSERT INTO dbo\.KeyCheckoutExtensions/);
    expect(w[1]).toMatch(/UPDATE dbo\.KeyCheckoutBatches/);
  });

  it("never overwrites history: a second extension records the first one's new date as its previous", async () => {
    await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
    await call({ batchId: 4, expectedReturnAt: "2026-12-20" });
    expect(world.extensions.map((e) => [e.PreviousExpectedReturnAt, e.NewExpectedReturnAt])).toEqual([
      [CURRENT, new Date("2026-12-12T00:00:00Z")],
      [new Date("2026-12-12T00:00:00Z"), new Date("2026-12-20T00:00:00Z")],
    ]);
    expect(sql.some((t) => /DELETE|TRUNCATE/i.test(t))).toBe(false);
  });

  it("sends a null reason when none or blank is given", async () => {
    await call({ batchId: 4, expectedReturnAt: "2026-12-12", reason: "   " });
    expect(world.extensions[0].Reason).toBeNull();
  });

  it("uses the keys still out only: a returned key is not named", async () => {
    world.checkouts[0].CheckedInAt = new Date("2026-12-01T00:00:00Z");
    const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
    expect(res.status).toBe(200);
    expect((res.jsonBody as { keys: unknown[] }).keys).toEqual([{ id: 8, keyNumber: "EXT-007" }]);
  });

  describe("refusals write nothing", () => {
    const untouched = () => {
      expect(world.extensions).toEqual([]);
      expect(world.batch!.ExpectedReturnAt).toEqual(CURRENT);
      expect(writes()).toEqual([]);
      expect(db.commitTransaction).not.toHaveBeenCalled();
    };

    it("409 when no key of the handover is still out", async () => {
      world.checkouts.forEach((c) => { c.CheckedInAt = new Date("2026-12-01T00:00:00Z"); });
      const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
      expect(res.status).toBe(409);
      expect(res.jsonBody).toMatchObject({ code: "NO_KEY_OUT" });
      untouched();
    });

    it("400 when the new date is not in the future", async () => {
      const res = await call({ batchId: 4, expectedReturnAt: "2026-12-04" });
      expect(res.status).toBe(400);
      expect(res.jsonBody).toMatchObject({ code: "DATE_NOT_FUTURE" });
      untouched();
    });

    it("400 DATE_TOO_FAR when the new date is more than a year from today, and 200 on the last day allowed", async () => {
      const res = await call({ batchId: 4, expectedReturnAt: "2027-12-06" });
      expect(res.status).toBe(400);
      expect(res.jsonBody).toMatchObject({ code: "DATE_TOO_FAR", error: expect.stringContaining("one year") });
      untouched();
      expect((await call({ batchId: 4, expectedReturnAt: "2027-12-05" })).status).toBe(200);
    });

    it("409 when the new date is not later than the current due date (a stale request)", async () => {
      world.batch!.ExpectedReturnAt = new Date("2026-12-20T00:00:00Z");
      const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
      expect(res.status).toBe(409);
      expect(res.jsonBody).toMatchObject({ code: "DATE_NOT_LATER" });
      expect(world.extensions).toEqual([]);
      expect(writes()).toEqual([]);
    });

    it("404 for a handover that does not exist", async () => {
      const res = await call({ batchId: 99, expectedReturnAt: "2026-12-12" });
      expect(res.status).toBe(404);
      untouched();
    });

    it.each([
      ["no batchId", { expectedReturnAt: "2026-12-12" }],
      ["a text batchId", { batchId: "4", expectedReturnAt: "2026-12-12" }],
      ["no date", { batchId: 4 }],
      ["a date that is not ISO", { batchId: 4, expectedReturnAt: "12/12/2026" }],
      ["a reason that is not text", { batchId: 4, expectedReturnAt: "2026-12-12", reason: 5 }],
      ["a reason over 500 characters", { batchId: 4, expectedReturnAt: "2026-12-12", reason: "x".repeat(501) }],
    ])("400 for %s, before the database is touched", async (_n, body) => {
      const res = await call(body);
      expect(res.status).toBe(400);
      expect(db.executeQuery).not.toHaveBeenCalled();
      expect(db.beginTransaction).not.toHaveBeenCalled();
    });

    it("rolls back when a write fails half way", async () => {
      const base = db.executeQuery.getMockImplementation()!;
      db.executeQuery.mockImplementation(async (c: unknown, text: string, p: Param[]) => {
        if (/UPDATE dbo\.KeyCheckoutBatches/.test(text)) throw new Error("boom");
        return base(c, text, p);
      });
      const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
      expect(res.status).toBe(500);
      expect(world.extensions).toEqual([]);
      expect(world.batch!.ExpectedReturnAt).toEqual(CURRENT);
    });
  });

  describe("who may", () => {
    it("is gated on the check-in allowlist", async () => {
      await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
      expect(auth.requireRole).toHaveBeenCalledWith(expect.anything(), EXTEND_KEY_CHECKOUT_ROLES);
      expect([...EXTEND_KEY_CHECKOUT_ROLES].sort()).toEqual(
        [AppRole.ADMIN, AppRole.DIRECTOR, AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL].sort(),
      );
    });

    it("refuses a caller the gate refuses, and writes nothing", async () => {
      auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "Forbidden" } });
      const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
      expect(res.status).toBe(403);
      expect(db.executeQuery).not.toHaveBeenCalled();
    });

    it("401 without a token", async () => {
      auth.extractToken.mockReturnValue(null);
      const res = await call({ batchId: 4, expectedReturnAt: "2026-12-12" });
      expect(res.status).toBe(401);
      expect(db.executeQuery).not.toHaveBeenCalled();
    });
  });
});
