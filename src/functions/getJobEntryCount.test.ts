/// <reference types="jest" />
import type { InvocationContext } from "@azure/functions";

export {};

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), timer: jest.fn() } }));
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn(), executeQuery: jest.fn() }));
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  requireRole: jest.fn(),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
  verifiedIdentityFromRequest: jest.fn(),
}));

import { getJobEntryCount } from "./getJobEntryCount";
import { get, paramsOf } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const db = require("../db") as { createRequestConnection: jest.Mock; executeQuery: jest.Mock };
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
  auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "x@example.com", name: "Pat", oid: "oid-pat" });
  db.createRequestConnection.mockResolvedValue({});
  db.executeQuery.mockResolvedValue([{ HandEntered: 31 }]);
});

describe("getJobEntryCount", () => {
  it("returns the caller's own count and the two numbers, ignoring any oid in the query", async () => {
    const res = (await getJobEntryCount(get({ oid: "someone-else" }), ctx)) as { jsonBody: unknown; status: number };
    expect(res).toEqual({ jsonBody: { count: 31, headsUpAt: 30, limit: 40 }, status: 200 });
    expect(paramsOf(db.executeQuery.mock.calls[0])).toEqual({ Oid: "oid-pat" });
  });
  it("is refused for a role that cannot edit jobs", async () => {
    auth.requireRole.mockResolvedValue({ status: 403, jsonBody: {} });
    expect(((await getJobEntryCount(get({}), ctx)) as { status: number }).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});
