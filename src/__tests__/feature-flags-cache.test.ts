/// <reference types="jest" />
// EFF-3: getFeatureFlags is read on every page load; the mapped result is held in the Function instance for 30 s and
// an edit clears its own instance's copy. Flags only: roles and approval limits are not cached here.
import type { HttpRequest, InvocationContext } from "@azure/functions";
import { clearRoleCache } from "../auth";
import { clearFeatureFlagCache, getFeatureFlags, upsertFeatureFlag } from "../functions/feature-flags";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn() } };
});
jest.mock("../db", () => ({
  closeConnection: jest.fn(),
  createRequestConnection: jest.fn(),
  createServiceConnection: jest.fn(),
  executeQuery: jest.fn(),
}));
const db = require("../db") as { createRequestConnection: jest.Mock; executeQuery: jest.Mock };

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}
const request = (body: unknown = {}, devRole = "admin"): HttpRequest =>
  ({
    headers: {
      get: (key: string) =>
        ({ authorization: `Bearer ${makeJwt({ name: "Ada", oid: "oid-ada", preferred_username: "ada@example.com" })}`, "x-dev-roles": devRole })[key.toLowerCase()] ?? null,
    },
    json: async () => body,
  }) as unknown as HttpRequest;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const flagReads = () => db.executeQuery.mock.calls.filter((c: unknown[]) => /FROM dbo\.FeatureFlags/.test(String(c[1]))).length;

let now = 1_000_000;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(Date, "now").mockImplementation(() => now);
  clearRoleCache();
  clearFeatureFlagCache();
  process.env.DEV_ROLE_OVERRIDE_ENABLED = "true";
  process.env.AZURE_FUNCTIONS_ENVIRONMENT = "Development";
  db.createRequestConnection.mockResolvedValue({});
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string) =>
    /FROM dbo\.FeatureFlags/.test(sql)
      ? [{ FeatureKey: "jobs", RoleName: "facilities", Visibility: "hidden", UpdatedAt: null, UpdatedBy: null }]
      : [],
  );
  now += 60_000;
});
afterEach(() => jest.restoreAllMocks());

describe("getFeatureFlags cache", () => {
  it("reads SQL once for reads within 30 seconds", async () => {
    const first = await getFeatureFlags(request(), ctx);
    now += 29_000;
    const second = await getFeatureFlags(request(), ctx);
    expect(flagReads()).toBe(1);
    expect(second.jsonBody).toEqual(first.jsonBody);
  });

  it("reads SQL again after 30 seconds", async () => {
    await getFeatureFlags(request(), ctx);
    now += 30_001;
    await getFeatureFlags(request(), ctx);
    expect(flagReads()).toBe(2);
  });

  it("an edit on this instance clears the cache", async () => {
    await getFeatureFlags(request(), ctx);
    expect((await upsertFeatureFlag(request({ featureKey: "jobs", roleName: "facilities", visibility: "enabled" }), ctx)).status).toBe(200);
    await getFeatureFlags(request(), ctx);
    expect(flagReads()).toBe(2);
  });

  it("still refuses an unauthenticated caller without touching the cache", async () => {
    await getFeatureFlags(request(), ctx);
    const noAuth = { headers: { get: () => null }, json: async () => ({}) } as unknown as HttpRequest;
    expect((await getFeatureFlags(noAuth, ctx)).status).toBe(401);
  });
});
