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
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn(),
  };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createServiceRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
}));

type Res = { jsonBody?: unknown; status: number };
const auth = require("../auth") as { requireRole: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { closeConnection: jest.Mock; createServiceRequestConnection: jest.Mock; executeQuery: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const { getWelcomes } = require("./getWelcomes") as { getWelcomes: (r: HttpRequest, c: InvocationContext) => Promise<Res> };
const { markWelcomed } = require("./markWelcomed") as { markWelcomed: (r: HttpRequest, c: InvocationContext) => Promise<Res> };
const { readWelcomes, markWelcomed: storeMark } = require("../welcomes/store") as {
  readWelcomes: (c: unknown, oid: string) => Promise<string[] | null>;
  markWelcomed: (c: unknown, oid: string, f: "desktop" | "phone" | "tablet") => Promise<string[] | null>;
};
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
// Taken at load: beforeEach clears the mock's calls.
const registrations = Object.fromEntries(app.http.mock.calls.map((c: unknown[]) => [c[0], (c[1] as { methods: string[] }).methods]));

const ctx = { error: jest.fn(), log: jest.fn() } as unknown as InvocationContext;
const request = (body?: unknown): HttpRequest => ({ headers: { get: () => null }, json: jest.fn().mockResolvedValue(body) }) as unknown as HttpRequest;

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "fay@x.test", name: "Fay", oid: "oid-fay" });
  db.createServiceRequestConnection.mockResolvedValue({});
});

describe("registration", () => {
  it("registers a GET and a POST, each its own function", () => {
    expect(registrations.getWelcomes).toEqual(["GET"]);
    expect(registrations.markWelcomed).toEqual(["POST"]);
  });
});

describe("store", () => {
  it("reads by verified oid and active user, parameterised", async () => {
    db.executeQuery.mockResolvedValue([{ FormFactor: "desktop" }, { FormFactor: "phone" }]);
    expect(await readWelcomes({}, "oid-fay")).toEqual(["desktop", "phone"]);
    const [, sql, params] = db.executeQuery.mock.calls[0];
    expect(sql).toMatch(/EntraOid = @Oid AND u\.IsActive = 1/);
    expect(sql).toMatch(/ORDER BY w\.FormFactor/);
    expect(params).toEqual([{ name: "Oid", type: TYPES.NVarChar, value: "oid-fay" }]);
  });

  it("is [] for an active user never welcomed, null for no active user", async () => {
    db.executeQuery.mockResolvedValueOnce([{ FormFactor: null }]);
    expect(await readWelcomes({}, "oid-fay")).toEqual([]);
    db.executeQuery.mockResolvedValueOnce([]);
    expect(await readWelcomes({}, "oid-none")).toBeNull();
  });

  it("marks with an insert-if-not-exists, never an update or delete, then reads back", async () => {
    db.executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ FormFactor: "tablet" }]);
    expect(await storeMark({}, "oid-fay", "tablet")).toEqual(["tablet"]);
    const [, sql, params] = db.executeQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO dbo\.UserWelcomes/);
    expect(sql).toMatch(/NOT EXISTS/);
    expect(sql).not.toMatch(/UPDATE|DELETE|MERGE/i);
    expect(sql).not.toContain("tablet");
    expect(params).toEqual([
      { name: "FormFactor", type: TYPES.NVarChar, value: "tablet" },
      { name: "Oid", type: TYPES.NVarChar, value: "oid-fay" },
    ]);
  });
});

describe("getWelcomes", () => {
  it("returns the role gate's refusal before reading the identity or the database", async () => {
    auth.requireRole.mockResolvedValueOnce({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect(await getWelcomes(request(), ctx)).toEqual({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect(auth.verifiedIdentityFromRequest).not.toHaveBeenCalled();
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("returns the caller's welcomed form factors", async () => {
    db.executeQuery.mockResolvedValue([{ FormFactor: "desktop" }, { FormFactor: "phone" }]);
    expect(await getWelcomes(request(), ctx)).toEqual({ jsonBody: { welcomed: ["desktop", "phone"] }, status: 200 });
    expect(db.closeConnection).toHaveBeenCalled();
  });

  it("returns [] when none", async () => {
    db.executeQuery.mockResolvedValue([{ FormFactor: null }]);
    expect((await getWelcomes(request(), ctx)).jsonBody).toEqual({ welcomed: [] });
  });

  it("is 401 without a verified token and never reads the database", async () => {
    auth.verifiedIdentityFromRequest.mockResolvedValue(null);
    expect((await getWelcomes(request(), ctx)).status).toBe(401);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it("is 404 when the sign-in has no active user", async () => {
    db.executeQuery.mockResolvedValue([]);
    const res = await getWelcomes(request(), ctx);
    expect(res).toEqual({ jsonBody: { error: "No active user for this sign-in" }, status: 404 });
  });

  it("is 429 after a burst", async () => {
    db.executeQuery.mockResolvedValue([]);
    let last = 0;
    for (let i = 0; i < 25; i += 1) last = (await getWelcomes(request(), ctx)).status;
    expect(last).toBe(429);
  });

  it("is a 500 that closes the connection when the database fails", async () => {
    db.executeQuery.mockRejectedValue(new Error("down"));
    expect((await getWelcomes(request(), ctx)).status).toBe(500);
    expect(db.closeConnection).toHaveBeenCalled();
  });
});

describe("markWelcomed", () => {
  it.each(["desktop", "phone", "tablet"])("records %s for the signed-in person and returns the list", async (formFactor) => {
    db.executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ FormFactor: formFactor }]);
    const res = await markWelcomed(request({ formFactor }), ctx);
    expect(res).toEqual({ jsonBody: { welcomed: [formFactor] }, status: 200 });
    expect(db.executeQuery.mock.calls[0][2].map((p: { value: unknown }) => p.value)).toEqual([formFactor, "oid-fay"]);
  });

  it("is idempotent: marking twice is 200 both times", async () => {
    db.executeQuery.mockResolvedValue([{ FormFactor: "phone" }]);
    expect((await markWelcomed(request({ formFactor: "phone" }), ctx)).status).toBe(200);
    expect((await markWelcomed(request({ formFactor: "phone" }), ctx)).jsonBody).toEqual({ welcomed: ["phone"] });
  });

  it.each([undefined, null, {}, { formFactor: "watch" }, { formFactor: "Desktop" }, { formFactor: 1 }, { formFactor: null }, "desktop"])(
    "is 400 for body %j, and writes nothing",
    async (body) => {
      const res = await markWelcomed(request(body), ctx);
      expect(res).toEqual({ jsonBody: { error: "formFactor must be desktop, phone or tablet" }, status: 400 });
      expect(db.executeQuery).not.toHaveBeenCalled();
    },
  );

  it("ignores a user id or email in the body: the identity comes from the token", async () => {
    db.executeQuery.mockResolvedValue([{ FormFactor: "desktop" }]);
    await markWelcomed(request({ formFactor: "desktop", email: "boss@x.test", userId: 99 }), ctx);
    expect(db.executeQuery.mock.calls[0][2].map((p: { value: unknown }) => p.value)).toEqual(["desktop", "oid-fay"]);
  });

  it("is 401 without a verified token and writes nothing", async () => {
    auth.verifiedIdentityFromRequest.mockResolvedValue(null);
    expect((await markWelcomed(request({ formFactor: "desktop" }), ctx)).status).toBe(401);
    expect(db.createServiceRequestConnection).not.toHaveBeenCalled();
  });

  it("is 404 when the sign-in has no active user", async () => {
    db.executeQuery.mockResolvedValue([]);
    expect((await markWelcomed(request({ formFactor: "desktop" }), ctx)).status).toBe(404);
  });

  it("is 429 after a burst", async () => {
    db.executeQuery.mockResolvedValue([{ FormFactor: "desktop" }]);
    let last = 0;
    for (let i = 0; i < 25; i += 1) last = (await markWelcomed(request({ formFactor: "desktop" }), ctx)).status;
    expect(last).toBe(429);
  });

  it("is a 500 that closes the connection when the database fails", async () => {
    db.executeQuery.mockRejectedValue(new Error("down"));
    expect((await markWelcomed(request({ formFactor: "desktop" }), ctx)).status).toBe(500);
    expect(db.closeConnection).toHaveBeenCalled();
  });
});
