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
jest.mock("../assigneeCheck", () => ({ assigneeRefusal: jest.fn().mockResolvedValue(null) }));

import { ACTION_ROLES } from "../action-roles";
const support = require("../assetRegisterSupport") as { authorizeWrite: jest.Mock };
const db = require("../db") as { executeQuery: jest.Mock };
const ledger = require("../ledger") as { record: jest.Mock };
const { getJobDefaults, setJobDefault } = require("./jobDefaults") as Record<string, (r: HttpRequest, c: InvocationContext) => Promise<{ jsonBody?: any; status?: number }>>;
const req = (body: unknown) => ({ json: jest.fn().mockResolvedValue(body) }) as unknown as HttpRequest;
const ctx = { error: jest.fn() } as unknown as InvocationContext;
const body = { assigneeUserId: 9, kind: "maintenance", revision: 0, useBuildingAllocation: true };

beforeEach(() => {
  jest.clearAllMocks();
  support.authorizeWrite.mockResolvedValue({ caller: { name: "Connor", oid: "o" }, ok: true, token: "t" });
  db.executeQuery.mockResolvedValue([]);
});

it("is admin, director, facilities manager and CFO, exactly", () => {
  expect([...ACTION_ROLES.manageJobDefaults.gate].sort()).toEqual(["admin", "cfo", "director", "facilities_manager"]);
  expect(ACTION_ROLES.manageJobDefaults.match).toBe("exact");
});

it("lists the three kinds with their defaults", async () => {
  const res = await getJobDefaults(req(null), ctx);
  expect(res.jsonBody.defaults.map((d: any) => d.kind)).toEqual(["facilities", "maintenance", "admin"]);
  expect(res.jsonBody.defaults[0].useBuildingAllocation).toBe(true);
});

it("refuses a caller the gate refuses", async () => {
  support.authorizeWrite.mockResolvedValue({ ok: false, response: { status: 403 } });
  expect((await setJobDefault(req(body), ctx)).status).toBe(403);
  expect(db.executeQuery).not.toHaveBeenCalled();
});

it("inserts a first setting and ledgers it", async () => {
  const res = await setJobDefault(req(body), ctx);
  expect(res.status).toBe(200);
  expect(db.executeQuery.mock.calls.some((c: unknown[]) => /INSERT INTO dbo\.JobDefaultAssignees/.test(String(c[1])))).toBe(true);
  expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "job_defaults.set", subject: { id: "maintenance", type: "job_defaults" } }));
});

it("409s a stale save", async () => {
  db.executeQuery.mockResolvedValueOnce([{ AssigneeUserId: 2, Revision: 3, UseBuildingAllocation: true }]);
  const res = await setJobDefault(req(body), ctx);
  expect(res.status).toBe(409);
  expect(ledger.record).not.toHaveBeenCalled();
});

it("rejects a bad kind and a bad revision", async () => {
  expect((await setJobDefault(req({ ...body, kind: "x" }), ctx)).status).toBe(400);
  expect((await setJobDefault(req({ ...body, revision: "1" }), ctx)).status).toBe(400);
});

describe("getDefaultJobAssignee", () => {
  const { getDefaultJobAssignee } = require("./jobDefaults") as Record<string, (r: HttpRequest, c: InvocationContext) => Promise<{ jsonBody?: any; status?: number }>>;
  const get = (query: Record<string, string>) => ({ query: new URLSearchParams(query) }) as unknown as HttpRequest;

  it("answers null when nobody resolves, and refuses a bad kind", async () => {
    const res = await getDefaultJobAssignee(get({ buildingId: "3", kind: "facilities" }), ctx);
    expect(res).toMatchObject({ jsonBody: { assignee: null }, status: 200 });
    expect((await getDefaultJobAssignee(get({ kind: "x" }), ctx)).status).toBe(400);
  });
});

it("refuses a named person who cannot see jobs, and writes nothing (JA review)", async () => {
  const { assigneeRefusal } = require("../assigneeCheck") as { assigneeRefusal: jest.Mock };
  assigneeRefusal.mockResolvedValueOnce({ code: "assignee_cannot_view_jobs", error: "Pat Plain can't see jobs in Floorplan, so they can't be assigned one." });
  const res = await setJobDefault(req(body), ctx);
  expect(res.status).toBe(422);
  expect(res.jsonBody.error).toMatch(/can't see jobs/);
  expect(ledger.record).not.toHaveBeenCalled();
});
