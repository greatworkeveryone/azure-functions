/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn() } }));
jest.mock("../assetRegisterSupport", () => {
  const actual = jest.requireActual("../assetRegisterSupport");
  return { ...actual, authorizeWrite: jest.fn(), inTransaction: jest.fn(async (_c: unknown, fn: () => Promise<unknown>) => fn()) };
});
jest.mock("../db", () => ({ closeConnection: jest.fn(), createRequestConnection: jest.fn().mockResolvedValue({}), executeQuery: jest.fn() }));
jest.mock("../ledger", () => ({ record: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../ledger/actor", () => ({ resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Connor", role: "admin", userId: 1 }) }));

import { ACTION_ROLES } from "../action-roles";
import { AppRole } from "../auth";
const support = require("../assetRegisterSupport") as { authorizeWrite: jest.Mock; inTransaction: jest.Mock };
const db = require("../db") as { executeQuery: jest.Mock };
const ledger = require("../ledger") as { record: jest.Mock };
const { setFeatureStates } = require("./feature-flags") as { setFeatureStates: (r: HttpRequest, c: InvocationContext) => Promise<{ jsonBody?: any; status?: number }> };

const req = (body: unknown) => ({ json: jest.fn().mockResolvedValue(body) }) as unknown as HttpRequest;
const ctx = { error: jest.fn() } as unknown as InvocationContext;
const ROLES = Object.values(AppRole);
const merges = () => db.executeQuery.mock.calls.filter((c: unknown[]) => /MERGE dbo\.FeatureFlags/.test(String(c[1])));

beforeEach(() => {
  jest.clearAllMocks();
  support.authorizeWrite.mockResolvedValue({ caller: { name: "Connor", oid: "oid-c" }, ok: true, token: "t" });
  db.executeQuery.mockResolvedValue([]);
});

it("is admin only, exactly, and is on the manageFeatureFlags route list", () => {
  expect(ACTION_ROLES.manageFeatureFlags.gate).toEqual(["admin"]);
  expect(ACTION_ROLES.manageFeatureFlags.routes).toContain("setFeatureStates");
});

it("sets every named feature for every role in ONE transaction, one statement per feature", async () => {
  const res = await setFeatureStates(req({ featureKeys: ["jobs", "quotes", "keys"], visibility: "hidden" }), ctx);
  expect(res.status).toBe(200);
  expect(support.inTransaction).toHaveBeenCalledTimes(1);
  expect(merges()).toHaveLength(3);
  const roleParams = merges()[0][2].filter((p: { name: string }) => /^Role\d+$/.test(p.name)).map((p: { value: string }) => p.value);
  expect(roleParams.sort()).toEqual([...ROLES].sort());
  expect(res.jsonBody.featureFlags).toHaveLength(3 * ROLES.length);
  expect(new Set(res.jsonBody.featureFlags.map((r: { featureKey: string }) => r.featureKey))).toEqual(new Set(["jobs", "quotes", "keys"]));
  expect(res.jsonBody.featureFlags.every((r: { visibility: string; updatedBy: string }) => r.visibility === "hidden" && r.updatedBy === "Connor")).toBe(true);
});

it("ledgers each changed feature with its per-role state before and after", async () => {
  db.executeQuery.mockResolvedValueOnce([{ RoleName: "facilities", Visibility: "enabled" }, { RoleName: "admin", Visibility: "preview" }]).mockResolvedValue([]);
  await setFeatureStates(req({ featureKey: "jobs", visibility: "enabled" }), ctx);
  expect(ledger.record).toHaveBeenCalledTimes(1);
  const entry = ledger.record.mock.calls[0][1];
  expect(entry).toMatchObject({ action: "feature_flag.set_all", subject: { id: "jobs", type: "feature_flag" } });
  expect(entry.before.roles.facilities).toBe("enabled");
  expect(entry.before.roles.admin).toBe("preview");
  expect(entry.before.roles.director).toBeNull();
  expect(Object.values(entry.after.roles)).toEqual(ROLES.map(() => "enabled"));
});

it("writes and ledgers nothing for a feature that is already in that state for every role", async () => {
  db.executeQuery.mockResolvedValueOnce(ROLES.map((role) => ({ RoleName: role, Visibility: "hidden" })));
  const res = await setFeatureStates(req({ featureKeys: ["jobs"], visibility: "hidden" }), ctx);
  expect(res.status).toBe(200);
  expect(merges()).toHaveLength(0);
  expect(ledger.record).not.toHaveBeenCalled();
  expect(res.jsonBody.featureFlags).toHaveLength(ROLES.length);
});

it("refuses unknown keys, unknown states and malformed lists before touching the database", async () => {
  for (const body of [
    { featureKeys: ["jobs", "nope"], visibility: "enabled" },
    { featureKeys: ["jobs"], visibility: "on" },
    { featureKeys: [], visibility: "enabled" },
    { visibility: "enabled" },
  ]) expect((await setFeatureStates(req(body), ctx)).status).toBe(400);
  expect(db.executeQuery).not.toHaveBeenCalled();
});

it("is refused to anyone the gate refuses", async () => {
  support.authorizeWrite.mockResolvedValue({ ok: false, response: { status: 403 } });
  expect((await setFeatureStates(req({ featureKeys: ["jobs"], visibility: "enabled" }), ctx)).status).toBe(403);
  expect(db.executeQuery).not.toHaveBeenCalled();
});
