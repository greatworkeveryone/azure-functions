import { HttpRequest, type InvocationContext } from "@azure/functions";
import { AppRole } from "../auth";
import { beginTransaction, commitTransaction, executeQuery, rollbackTransaction } from "../db";
import { saveBuildingRegister } from "./saveBuildingRegister";
jest.mock("@azure/functions", () => ({
  ...jest.requireActual("@azure/functions"),
  app: { http: jest.fn() },
}));
let roles: string[] = [AppRole.FACILITIES_APPROVAL];
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: () => "token",
  requireRole: async (_r: unknown, allowed: string[]) =>
    jest.requireActual("../auth").rolesPassGate(roles, allowed) ? null : { status: 403 },
  verifiedIdentityFromRequest: async () => ({ name: "Verified manager", oid: "manager-oid" }),
}));
jest.mock("../db", () => ({
  createRequestConnection: jest.fn(async () => ({})),
  closeConnection: jest.fn(),
  executeQuery: jest.fn(),
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
const query = jest.mocked(executeQuery);
const context = { error: jest.fn() } as unknown as InvocationContext;

const request = (patch: Record<string, unknown> = {}) =>
  new HttpRequest({
    method: "POST",
    url: "http://localhost/api/saveBuildingRegister",
    headers: { "Content-Type": "application/json" },
    body: {
      string: JSON.stringify({ buildingId: -7, revision: 0, profile: { lots: [], contacts: [] }, ...patch }),
    },
  });
beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.FACILITIES_APPROVAL];
  query.mockImplementation(async (_c, sql) =>
    sql.includes("FROM dbo.Buildings")
      ? [{ BuildingID: -7 }]
      : sql.includes("FROM dbo.Contractors")
        ? [{ ContractorID: 10, Active: true, Suspended: false }]
        : [],
  );
});
it("rejects ordinary facilities staff before querying or writing", async () => {
  roles = [AppRole.FACILITIES];
  expect((await saveBuildingRegister(request(), context)).status).toBe(403);
  expect(query).not.toHaveBeenCalled();
});
it("rejects invalid input before starting a transaction", async () => {
  expect((await saveBuildingRegister(request({ revision: -1 }), context)).status).toBe(400);
  expect(beginTransaction).not.toHaveBeenCalled();
});
it("stores the coverage and verified audit identity in one transaction", async () => {
  expect((await saveBuildingRegister(request({ actor: "forged" }), context)).status).toBe(200);
  expect(commitTransaction).toHaveBeenCalledTimes(1);
  const [, sql, params] = query.mock.calls.find(([, sql]) =>
    sql.startsWith("INSERT dbo.BuildingRegisterAudit"),
  )!;
  expect(sql).toContain("BeforeJson,AfterJson");
  expect(params).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "Actor", value: "Verified manager" }),
      expect.objectContaining({ name: "Oid", value: "manager-oid" }),
    ]),
  );
});
it("rejects a stale revision without changing coverage or audit", async () => {
  query.mockImplementation(async (_c, sql) =>
    sql.includes("FROM dbo.Buildings") ? [{ BuildingID: -7 }] : [{ Revision: 2, ProfileJson: "{}" }],
  );
  expect((await saveBuildingRegister(request(), context)).status).toBe(409);
  expect(rollbackTransaction).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.some(([, sql]) => /^(UPDATE|INSERT)/.test(sql))).toBe(false);
});
it("rolls back the coverage update when writing its audit fails", async () => {
  query.mockImplementation(async (_c, sql) => {
    if (sql.includes("FROM dbo.Buildings")) return [{ BuildingID: -7 }];
    if (sql.includes("FROM dbo.Contractors")) return [{ ContractorID: 10, Active: true, Suspended: false }];
    if (sql.startsWith("INSERT dbo.BuildingRegisterAudit")) throw new Error("audit failed");
    return [];
  });
  expect((await saveBuildingRegister(request(), context)).status).toBe(500);
  expect(rollbackTransaction).toHaveBeenCalledTimes(1);
  expect(commitTransaction).not.toHaveBeenCalled();
});
describe("owning entity", () => {
  const withEntity = (entity: Record<string, unknown> | undefined, current: number | null = null) =>
    query.mockImplementation(async (_c, sql) => {
      if (sql.includes("FROM dbo.Buildings")) return [{ BuildingID: -7 }];
      if (sql.includes("FROM dbo.OwningEntities")) return entity ? [entity] : [];
      if (sql.includes("FROM dbo.BuildingRegister")) return [{ Revision: 0, ProfileJson: "{}", OwningEntityId: current }];
      return [];
    });
  const saved = () => {
    const [, , params] = query.mock.calls.find(([, sql]) => sql.startsWith("UPDATE dbo.BuildingRegister") || sql.startsWith("INSERT dbo.BuildingRegister("))!;
    return Object.fromEntries((params ?? []).map((p) => [p.name, p.value]));
  };
  it("rejects a non-numeric id before a transaction, and an unknown or archived entity inside it", async () => {
    expect((await saveBuildingRegister(request({ profile: { owningEntityId: "3" } }), context)).status).toBe(400);
    expect(beginTransaction).not.toHaveBeenCalled();
    withEntity(undefined);
    expect((await saveBuildingRegister(request({ profile: { owningEntityId: 3 } }), context)).status).toBe(400);
    withEntity({ Name: "Old Co", ArchivedAt: new Date() });
    expect((await saveBuildingRegister(request({ profile: { owningEntityId: 3 } }), context)).status).toBe(400);
    expect(rollbackTransaction).toHaveBeenCalledTimes(2);
  });
  it("writes the id and the entity's name over whatever text was sent", async () => {
    withEntity({ Name: "Acme Pty Ltd", ArchivedAt: null });
    expect((await saveBuildingRegister(request({ profile: { owningEntityId: 3, ownershipEntity: "forged" } }), context)).status).toBe(200);
    const params = saved();
    expect(params.Entity).toBe(3);
    expect(JSON.parse(params.Plan as string)).toMatchObject({ owningEntityId: 3, ownershipEntity: "Acme Pty Ltd" });
  });
  it("keeps an entity the building already has after it was archived, so other fields can still be saved", async () => {
    withEntity({ Name: "Old Co", ArchivedAt: new Date() }, 3);
    expect((await saveBuildingRegister(request({ profile: { owningEntityId: 3 } }), context)).status).toBe(200);
    expect(saved().Entity).toBe(3);
  });
  it("clears the id with null and keeps the sent text for the older readers", async () => {
    withEntity(undefined, 3);
    expect((await saveBuildingRegister(request({ profile: { owningEntityId: null, ownershipEntity: "Legacy Co" } }), context)).status).toBe(200);
    expect(saved().Entity).toBeNull();
    expect(JSON.parse(saved().Plan as string).ownershipEntity).toBe("Legacy Co");
  });
});
