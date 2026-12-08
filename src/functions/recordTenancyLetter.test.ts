/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status: number; jsonBody?: unknown }>;

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  type Bag = { __letterHandlers?: Record<string, Handler> };
  const g = globalThis as unknown as Bag;
  g.__letterHandlers = g.__letterHandlers ?? {};
  return {
    ...actual,
    app: {
      ...actual.app,
      http: (name: string, opts: { handler: Handler }): void => {
        (g.__letterHandlers as Record<string, Handler>)[name] = opts.handler;
      },
    },
  };
});

jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockImplementation((msg: string) => ({ status: 500, jsonBody: { error: msg } })),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    requireRole: jest.fn().mockResolvedValue(null),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ email: "a@x.com", name: "Ada", oid: "oid-1" }),
  };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn(),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../ledger");
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Ada Accounts", role: "accounts", userId: 1 }),
}));

const auth = require("../auth") as { extractToken: jest.Mock; requireRole: jest.Mock };
const db = require("../db") as { commitTransaction: jest.Mock; createRequestConnection: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const ledger = require("../ledger") as { record: jest.Mock };
const { _resetRateLimitForTests } = require("../rateLimit") as { _resetRateLimitForTests: () => void };
const { ACTION_ROLES } = require("../action-roles") as typeof import("../action-roles");
const { LEDGER_ACTIONS } = jest.requireActual("../ledger/actions") as typeof import("../ledger/actions");

require("./recordTenancyLetter");
const handler = (globalThis as unknown as { __letterHandlers: Record<string, Handler> }).__letterHandlers.recordTenancyLetter;
const makeRequest = (body: unknown): HttpRequest => ({ headers: { get: (): null => null }, json: jest.fn().mockResolvedValue(body) }) as unknown as HttpRequest;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitForTests();
  auth.extractToken.mockReturnValue("mock-token");
  auth.requireRole.mockResolvedValue(null);
  db.createRequestConnection.mockResolvedValue({ id: "conn" });
  db.executeQuery.mockResolvedValue([{ BuildingId: 3, TenantId: 12 }]);
});

describe("recordTenancyLetter", () => {
  it("is 401 without a token and 403 outside the Write a letter roles", async () => {
    auth.extractToken.mockReturnValue(null);
    expect((await handler(makeRequest({}), ctx)).status).toBe(401);
    auth.extractToken.mockReturnValue("t");
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: { error: "Forbidden" } });
    expect((await handler(makeRequest({ Action: "printed", Template: "T", TenantId: 12 }), ctx)).status).toBe(403);
    expect(auth.requireRole).toHaveBeenCalledWith(expect.anything(), ACTION_ROLES.recordLetter.gate);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", undefined],
    ["a bad action", { Action: "emailed", Template: "T", TenantId: 12 }],
    ["no template", { Action: "printed", Template: " ", TenantId: 12 }],
    ["a long template", { Action: "printed", Template: "x".repeat(201), TenantId: 12 }],
    ["a bad tenancy", { Action: "printed", Template: "T", TenantId: 1.5 }],
  ])("refuses %s", async (_label, body) => {
    expect((await handler(makeRequest(body), ctx)).status).toBe(400);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("is 404 for a tenancy that does not exist, and writes nothing", async () => {
    db.executeQuery.mockResolvedValue([]);
    expect((await handler(makeRequest({ Action: "copied", Template: "T", TenantId: 99 }), ctx)).status).toBe(404);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("writes one ledger row on the tenancy with the template name, never any text", async () => {
    const res = await handler(makeRequest({ Action: "printed", Body: "Dear Tenant, your rent is...", Template: " Rent review notice ", TenantId: 12 }), ctx);
    expect(res.status).toBe(200);
    expect(ledger.record).toHaveBeenCalledTimes(1);
    const entry = ledger.record.mock.calls[0][1];
    expect(entry).toMatchObject({ action: "tenancy.letter_printed", after: { template: "Rent review notice" }, buildingId: 3, subject: { id: 12, type: "tenancy" }, tenantId: 12 });
    expect(JSON.stringify(entry)).not.toContain("Dear Tenant");
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("records a copy under its own action", async () => {
    await handler(makeRequest({ Action: "copied", Template: "T", TenantId: 12 }), ctx);
    expect(ledger.record.mock.calls[0][1].action).toBe("tenancy.letter_copied");
  });

  it("rolls back and answers 500 when the ledger write fails", async () => {
    ledger.record.mockRejectedValueOnce(new Error("sql down"));
    expect((await handler(makeRequest({ Action: "printed", Template: "T", TenantId: 12 }), ctx)).status).toBe(500);
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("answers 429 once a person presses past the limit", async () => {
    let last = 200;
    for (let i = 0; i < 31; i += 1) last = (await handler(makeRequest({ Action: "copied", Template: "T", TenantId: 12 }), ctx)).status;
    expect(last).toBe(429);
  });

  it("has both ledger actions registered for the tenancy", () => {
    expect(LEDGER_ACTIONS["tenancy.letter_printed"].subjects).toEqual(["tenancy"]);
    expect(LEDGER_ACTIONS["tenancy.letter_copied"].subjects).toEqual(["tenancy"]);
  });
});
