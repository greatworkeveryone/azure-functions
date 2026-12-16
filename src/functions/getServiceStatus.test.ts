/// <reference types="jest" />
import type { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn() } };
});
jest.mock("../db", () => ({ closeConnection: jest.fn(), createServiceRequestConnection: jest.fn().mockResolvedValue({}) }));
jest.mock("../auth", () => ({ ...jest.requireActual("../auth"), extractToken: jest.fn().mockReturnValue("t"), requireRole: jest.fn().mockResolvedValue(null) }));
jest.mock("../serviceStatus", () => ({ readServiceStatus: jest.fn().mockResolvedValue({ myobConnected: false }) }));

const auth = jest.requireMock("../auth") as { requireRole: jest.Mock };
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
require("./getServiceStatus");
const handler = (app.http.mock.calls.find((c: unknown[]) => c[0] === "getServiceStatus")![1] as { handler: (r: HttpRequest, c: InvocationContext) => Promise<{ status?: number; jsonBody?: unknown }> }).handler;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

describe("getServiceStatus", () => {
  it("is open to any signed-in user and answers the status", async () => {
    const res = await handler({ headers: { get: () => null } } as unknown as HttpRequest, ctx);
    expect(auth.requireRole.mock.calls[0][1]).toEqual(["user"]);
    expect(res).toMatchObject({ jsonBody: { myobConnected: false }, status: 200 });
  });
});
