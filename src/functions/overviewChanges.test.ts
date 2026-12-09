/// <reference types="jest" />
import type { HttpRequest, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
    requireRole: jest.fn().mockResolvedValue(null),
    rolesForRequest: jest.fn(),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn(),
  };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createServiceRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
}));

type Res = { jsonBody?: any; status: number };
const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { closeConnection: jest.Mock; createServiceRequestConnection: jest.Mock; executeQuery: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const { getChangesSinceLastLook } = require("./getChangesSinceLastLook") as { getChangesSinceLastLook: (r: HttpRequest, c: InvocationContext) => Promise<Res> };
const { markOverviewLooked } = require("./markOverviewLooked") as { markOverviewLooked: (r: HttpRequest, c: InvocationContext) => Promise<Res> };
const { readChanges, markLooked, scrubText } = require("../overviewChanges/store") as typeof import("../overviewChanges/store");
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
const registrations = Object.fromEntries(app.http.mock.calls.map((c: unknown[]) => [c[0], (c[1] as { methods: string[] }).methods]));

const ctx = { error: jest.fn(), log: jest.fn() } as unknown as InvocationContext;
const request = (body?: unknown): HttpRequest => ({ headers: { get: () => null }, json: jest.fn().mockResolvedValue(body) }) as unknown as HttpRequest;
const NOW = new Date("2026-11-30T02:00:00.000Z");
const opts = { mayReadJobs: true, showTest: false, now: NOW };
const DAY = 86_400_000;

const eventRow = (id: number, over: Record<string, unknown> = {}) => ({
  JobEventID: id, JobID: 7, CreatedAt: new Date(NOW.getTime() - id * 60_000), CreatedBy: "Sam", Text: null, NewStatus: "Work",
  ExpectedProgressDate: null, IsStalled: null, EventType: "status_change", PurchaseOrderID: null, QuoteID: null, InvoiceID: null,
  NewAssignee: null, NewAwaitingRole: null, CreationSource: null, JobTitle: "Leaking tap", BuildingName: "Harbour House", ...over,
});
const visit = (lookedAt: Date | null) => [{ UserID: 5, DisplayName: "Fay", LookedAt: lookedAt }];

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.rolesForRequest.mockResolvedValue(["facilities"]);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "fay@x.test", name: "Fay", oid: "oid-fay" });
  db.createServiceRequestConnection.mockResolvedValue({});
});

describe("registration", () => {
  it("registers a GET and a POST, each its own function", () => {
    expect(registrations.getChangesSinceLastLook).toEqual(["GET"]);
    expect(registrations.markOverviewLooked).toEqual(["POST"]);
  });
});

describe("readChanges", () => {
  it("is null for no active user", async () => {
    db.executeQuery.mockResolvedValueOnce([]);
    expect(await readChanges({} as never, "oid-none", opts)).toBeNull();
  });

  it("never looked: since null, no changes, and the events are never read", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(null));
    expect(await readChanges({} as never, "oid-fay", opts)).toEqual({ since: null, changes: [] });
    expect(db.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("reads from the stored time", async () => {
    const stored = new Date(NOW.getTime() - 2 * DAY);
    db.executeQuery.mockResolvedValueOnce(visit(stored)).mockResolvedValueOnce([]);
    expect((await readChanges({} as never, "oid-fay", opts))?.since).toBe(stored.toISOString());
    expect(db.executeQuery.mock.calls[1][2].find((p: { name: string }) => p.name === "Since").value).toEqual(stored);
  });

  it("reads a time older than 14 days as 14 days ago", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - 40 * DAY))).mockResolvedValueOnce([]);
    const floor = new Date(NOW.getTime() - 14 * DAY);
    expect((await readChanges({} as never, "oid-fay", opts))?.since).toBe(floor.toISOString());
    expect(db.executeQuery.mock.calls[1][2].find((p: { name: string }) => p.name === "Since").value).toEqual(floor);
  });

  it("asks for at most 20, newest first, parameterised; the caller's own events and unreadable jobs are filtered in SQL", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce([]);
    await readChanges({} as never, "oid-fay", { ...opts, callerName: "Fay Token" });
    const [, sql, params] = db.executeQuery.mock.calls[1];
    expect(sql).toMatch(/SELECT TOP \(20\)/);
    expect(sql).toMatch(/ORDER BY e\.CreatedAt DESC/);
    expect(sql).toMatch(/j\.AssignedToUserID = @UserID OR j\.CreatedById = @Oid/);
    expect(sql).toMatch(/e\.CreatedBy <> @DisplayName AND e\.CreatedBy <> @CallerName/);
    expect(sql).toMatch(/j\.IsArchived = 0/);
    expect(sql).toMatch(/j\.IsTest = 0 OR @ShowTest = 1/);
    expect(sql).not.toContain("oid-fay");
    expect(sql).not.toMatch(/UPDATE|DELETE|INSERT/i);
    expect(Object.fromEntries(params.map((p: { name: string; value: unknown }) => [p.name, p.value]))).toMatchObject({
      Oid: "oid-fay", UserID: 5, DisplayName: "Fay", CallerName: "Fay Token", ShowTest: false,
    });
  });

  it("caps the list at 20 even if the database returns more", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => eventRow(i + 1));
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce(rows);
    const { changes } = (await readChanges({} as never, "oid-fay", opts))!;
    expect(changes).toHaveLength(20);
    expect(changes.map((c) => c.eventId)).toEqual(rows.slice(0, 20).map((r) => r.JobEventID));
  });

  it("a caller who may not read jobs gets [] and no events are read", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY)));
    const res = await readChanges({} as never, "oid-fay", { ...opts, mayReadJobs: false });
    expect(res?.changes).toEqual([]);
    expect(db.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("a caller who may not read jobs hears only that a job they raised was acknowledged or done, in fixed words, with no ids", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce([
      eventRow(1, { EventType: "acknowledged", NewStatus: null, Text: "Acknowledged by Sam: quote for $9,000 pending" }),
      eventRow(2, { EventType: "status_change", NewStatus: "Done", Text: "Closed, invoice 77 paid", InvoiceID: 77, QuoteID: 3, NewAssignee: "Contractor Co" }),
      eventRow(3, { EventType: "info_requested", NewStatus: null, Text: "Which floor? Acme quoted $900" }),
    ]);
    const res = await readChanges({} as never, "oid-una", { ...opts, mayReadJobs: false, raiserOnly: true });
    const [, sql] = db.executeQuery.mock.calls[1];
    expect(sql).toMatch(/j\.CreatedById = @Oid AND \(e\.EventType IN \(N'acknowledged', N'info_requested'\) OR e\.NewStatus = N'Done'\)/);
    expect(sql).not.toMatch(/AssignedToUserID = @UserID/);
    expect(res?.changes.map((c) => c.event.Text)).toEqual(["Acknowledged by facilities", "Marked done", "Facilities need more information"]);
    expect(res?.changes[1].event).toMatchObject({ InvoiceID: null, NewAssignee: null, QuoteID: null });
  });

  it("carries what the frontend needs to say it and link to it", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce([eventRow(1, { Text: "On site now" , EventType: "comment", NewStatus: null})]);
    const [c] = (await readChanges({} as never, "oid-fay", opts))!.changes;
    expect(c).toMatchObject({ eventId: 1, jobId: 7, jobTitle: "Leaking tap", buildingName: "Harbour House", by: "Sam" });
    expect(c.at).toBe(new Date(NOW.getTime() - 60_000).toISOString());
    expect(c.event).toMatchObject({ JobEventID: 1, JobID: 7, EventType: "comment", Text: "On site now", CreatedBy: "Sam" });
  });

  it("carries no amount: money events lose their text, other text loses its figures, and no amount field exists", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce([
      eventRow(1, { EventType: "payment_made", Text: "Recorded a payment of $12,500.00", NewStatus: null }),
      eventRow(2, { EventType: "quote_approved", Text: "Approved quote 261101-QT-7-ABC-1 for AUD 9,000", NewStatus: null, QuoteID: 3 }),
      eventRow(3, { EventType: "comment", Text: "Told them about $450 and 2,000 dollars", NewStatus: null }),
    ]);
    const { changes } = (await readChanges({} as never, "oid-fay", opts))!;
    expect(changes[0].event.Text).toBeNull();
    expect(changes[1].event.Text).toBeNull();
    expect(changes[2].event.Text).toBe("Told them about an amount and an amount");
    const json = JSON.stringify(changes);
    expect(json).not.toMatch(/\$|12,500|9,000|\b450\b|Amount"/);
    expect(Object.keys(changes[0].event).some((k) => /amount|cost|price|total/i.test(k))).toBe(false);
  });
});

describe("scrubText", () => {
  it("keeps text with no figure", () => {
    expect(scrubText("comment", "Plumber booked for Tuesday")).toBe("Plumber booked for Tuesday");
    expect(scrubText("comment", null)).toBeNull();
  });
});

describe("markLooked", () => {
  it("upserts by verified oid with one parameter and returns the time", async () => {
    const at = new Date("2026-11-30T02:00:00.000Z");
    db.executeQuery.mockResolvedValueOnce([{ LookedAt: at }]);
    expect(await markLooked({} as never, "oid-fay")).toBe(at.toISOString());
    const [, sql, params] = db.executeQuery.mock.calls[0];
    expect(sql).toMatch(/SYSUTCDATETIME\(\)/);
    expect(sql).not.toMatch(/DELETE|TRUNCATE|DROP/i);
    expect(sql).not.toContain("oid-fay");
    expect(params).toEqual([{ name: "Oid", type: TYPES.NVarChar, value: "oid-fay" }]);
  });

  it("is null for no active user", async () => {
    db.executeQuery.mockResolvedValueOnce([]);
    expect(await markLooked({} as never, "oid-none")).toBeNull();
  });
});

describe("getChangesSinceLastLook", () => {
  it("returns the role gate's refusal first", async () => {
    auth.requireRole.mockResolvedValueOnce({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect((await getChangesSinceLastLook(request(), ctx)).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("answers { since, changes } for the signed-in person", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce([eventRow(1)]);
    const res = await getChangesSinceLastLook(request(), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.changes).toHaveLength(1);
    expect(typeof res.jsonBody.since).toBe("string");
    expect(db.closeConnection).toHaveBeenCalled();
  });

  it("answers { since: null, changes: [] } for someone who never looked", async () => {
    db.executeQuery.mockResolvedValueOnce(visit(null));
    expect((await getChangesSinceLastLook(request(), ctx)).jsonBody).toEqual({ since: null, changes: [] });
  });

  it("a role that may not read jobs gets [] and not an error", async () => {
    auth.rolesForRequest.mockResolvedValue(["somebody-else"]);
    db.executeQuery.mockResolvedValueOnce(visit(new Date(NOW.getTime() - DAY))).mockResolvedValueOnce([]);
    const res = await getChangesSinceLastLook(request(), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.changes).toEqual([]);
  });

  it("is 401 without a verified token", async () => {
    auth.verifiedIdentityFromRequest.mockResolvedValue(null);
    expect((await getChangesSinceLastLook(request(), ctx)).status).toBe(401);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it("is 404 when the sign-in has no active user", async () => {
    db.executeQuery.mockResolvedValue([]);
    expect((await getChangesSinceLastLook(request(), ctx)).status).toBe(404);
  });

  it("is 429 after a burst", async () => {
    db.executeQuery.mockResolvedValue(visit(null));
    let last = 0;
    for (let i = 0; i < 25; i += 1) last = (await getChangesSinceLastLook(request(), ctx)).status;
    expect(last).toBe(429);
  });

  it("is a 500 that closes the connection when the database fails", async () => {
    db.executeQuery.mockRejectedValue(new Error("down"));
    expect((await getChangesSinceLastLook(request(), ctx)).status).toBe(500);
    expect(db.closeConnection).toHaveBeenCalled();
  });
});

describe("markOverviewLooked", () => {
  it("records the visit for the token's person and returns { lookedAt }, ignoring the body", async () => {
    const at = new Date("2026-11-30T02:00:00.000Z");
    db.executeQuery.mockResolvedValueOnce([{ LookedAt: at }]);
    const res = await markOverviewLooked(request({ userId: 99, email: "boss@x.test" }), ctx);
    expect(res).toEqual({ jsonBody: { lookedAt: at.toISOString() }, status: 200 });
    expect(db.executeQuery.mock.calls[0][2].map((p: { value: unknown }) => p.value)).toEqual(["oid-fay"]);
  });

  it("is 401 without a verified token and writes nothing", async () => {
    auth.verifiedIdentityFromRequest.mockResolvedValue(null);
    expect((await markOverviewLooked(request(), ctx)).status).toBe(401);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it("is 404 when the sign-in has no active user", async () => {
    db.executeQuery.mockResolvedValue([]);
    expect((await markOverviewLooked(request(), ctx)).status).toBe(404);
  });

  it("is 429 after a burst", async () => {
    db.executeQuery.mockResolvedValue([{ LookedAt: new Date() }]);
    let last = 0;
    for (let i = 0; i < 25; i += 1) last = (await markOverviewLooked(request(), ctx)).status;
    expect(last).toBe(429);
  });
});
