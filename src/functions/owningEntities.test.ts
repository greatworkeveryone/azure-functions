import { HttpRequest, type InvocationContext } from "@azure/functions";
import { AppRole } from "../auth";
import { executeQuery } from "../db";
import { mergeOwningEntity } from "./mergeOwningEntity";
import { archiveOwningEntity, getOwningEntities, restoreOwningEntity, saveOwningEntity } from "./owningEntities";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn() } }));
let roles: string[] = [AppRole.ADMIN];
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: () => "token",
  requireRole: async (_r: unknown, allowed: string[]) =>
    jest.requireActual("../auth").rolesPassGate(roles, allowed) ? null : { status: 403 },
  rolesForRequest: async () => roles,
  verifiedIdentityFromRequest: async () => ({ name: "Verified Admin", oid: "me" }),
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
const context = { error: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const sqls = () => query.mock.calls.map(([, sql]) => sql as string);
const json = (body: unknown) =>
  new HttpRequest({ method: "POST", url: "http://localhost/api/x", headers: { "Content-Type": "application/json" }, body: { string: JSON.stringify(body) } });
const VERSION = "00000000000007d1";
const entity = (over: Record<string, unknown> = {}) => ({ OwningEntityId: 2, Name: "Acme Pty Ltd", Abn: null, MyobCompanyFileId: null, ArchivedAt: null, RowVer: Buffer.from(VERSION, "hex"), ...over });
let handlers: (sql: string) => unknown[] | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.ADMIN];
  handlers = () => undefined;
  query.mockImplementation(async (_c, sql) => {
    const text = sql as string;
    return (handlers(text) ?? (text.includes("WITH (UPDLOCK,HOLDLOCK)") ? [entity()] : text.includes("OUTPUT") ? [{ OwningEntityId: 2 }] : text.includes("COUNT(*) AS N") ? [{ N: 0 }] : [])) as never;
  });
});

describe("who", () => {
  it.each([AppRole.ADMIN, AppRole.DIRECTOR])("lets %s manage the list", async (role) => {
    roles = [role];
    expect((await saveOwningEntity(json({ name: "Acme" }), context)).status).toBe(201);
  });
  it.each([AppRole.FACILITIES, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.USER])("refuses %s every write, before any query", async (role) => {
    roles = [role];
    for (const handler of [saveOwningEntity, archiveOwningEntity, restoreOwningEntity, mergeOwningEntity])
      expect((await handler(json({ name: "Acme", owningEntityId: 2, fromEntityId: 2, intoEntityId: 3, rowVersion: VERSION }), context)).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
  it("lets a facilities manager add an owner (no MYOB link, audited as added from the picker) but nothing else", async () => {
    roles = [AppRole.FACILITIES_APPROVAL];
    handlers = (sql) => (sql.includes("FROM dbo.MyobCompanyFiles WHERE") ? [] : undefined);
    expect((await saveOwningEntity(json({ name: "Acme", myobCompanyFileId: "nope" }), context)).status).toBe(201);
    const insert = query.mock.calls.find(([, sql]) => String(sql).includes("INSERT dbo.OwningEntities"));
    expect(insert?.[2]?.find((p) => p.name === "File")?.value).toBeNull();
    const audit = query.mock.calls.find(([, sql]) => String(sql).includes("INSERT dbo.OwningEntityAudit"));
    expect(String(audit?.[2]?.find((p) => p.name === "Detail")?.value)).toContain('"addedFromPicker":true');
    query.mockClear();
    for (const handler of [archiveOwningEntity, restoreOwningEntity, mergeOwningEntity])
      expect((await handler(json({ owningEntityId: 2, fromEntityId: 2, intoEntityId: 3, rowVersion: VERSION }), context)).status).toBe(403);
    expect((await saveOwningEntity(json({ name: "Acme 2", owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
  it("lets a building-register reader read, with names only and no archived rows or counts", async () => {
    roles = [AppRole.FACILITIES];
    handlers = (sql) => (sql.includes("BuildingCount") ? [entity({ Abn: "12 345 678 901", BuildingCount: 4 })] : undefined);
    const res = await getOwningEntities(new HttpRequest({ method: "GET", url: "http://localhost/api/x?includeArchived=true" }), context);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ entities: [{ owningEntityId: 2, name: "Acme Pty Ltd", archivedAt: null }], companyFiles: [] });
    expect(query.mock.calls[0][2]?.find((p) => p.name === "All")?.value).toBe(false);
  });
  it("gives a manager the ABN, count, version and the company files to choose from", async () => {
    handlers = (sql) =>
      sql.includes("BuildingCount") ? [entity({ Abn: "12 345 678 901", BuildingCount: 4, MyobCompanyFileName: "RP Holdings" })] : sql.includes("FROM dbo.MyobCompanyFiles ORDER") ? [{ CompanyFileId: "f1", Name: "RP Holdings" }] : undefined;
    const res = await getOwningEntities(new HttpRequest({ method: "GET", url: "http://localhost/api/x?includeArchived=true" }), context);
    expect(res.jsonBody).toMatchObject({ entities: [{ abn: "12 345 678 901", buildingCount: 4, rowVersion: VERSION, myobCompanyFileName: "RP Holdings" }], companyFiles: [{ id: "f1", name: "RP Holdings" }] });
    expect(query.mock.calls[0][2]?.find((p) => p.name === "All")?.value).toBe(true);
  });
  it("names the buildings each entity is used by, for a manager only", async () => {
    handlers = (sql) => (sql.includes("BuildingCount") ? [entity({ BuildingCount: 1 })] : sql.includes("FROM dbo.BuildingRegister r LEFT JOIN dbo.Buildings") ? [{ OwningEntityId: 2, BuildingId: 7, BuildingName: "Tower A" }] : undefined);
    const res = await getOwningEntities(new HttpRequest({ method: "GET", url: "http://localhost/api/x" }), context);
    expect(res.jsonBody).toMatchObject({ entities: [{ buildings: [{ buildingId: 7, name: "Tower A" }] }] });
    roles = [AppRole.FACILITIES];
    const reader = await getOwningEntities(new HttpRequest({ method: "GET", url: "http://localhost/api/x" }), context);
    expect(JSON.stringify(reader.jsonBody)).not.toContain("Tower A");
  });
});

describe("save", () => {
  it("rejects a bad name, ABN, company file or missing version before any write", async () => {
    expect((await saveOwningEntity(json({ name: " " }), context)).status).toBe(400);
    expect((await saveOwningEntity(json({ name: "A", abn: "12" }), context)).status).toBe(400);
    expect((await saveOwningEntity(json({ name: "A", owningEntityId: 2 }), context)).status).toBe(400);
    handlers = (sql) => (sql.includes("FROM dbo.MyobCompanyFiles WHERE") ? [] : undefined);
    expect((await saveOwningEntity(json({ name: "A", myobCompanyFileId: "nope" }), context)).status).toBe(400);
    expect(sqls().some((sql) => /INSERT dbo\.OwningEntities|UPDATE e SET/.test(sql))).toBe(false);
  });
  it("refuses a name another live entity has, case-insensitively", async () => {
    handlers = (sql) => (sql.includes("COLLATE Latin1_General_100_CI_AS") ? [{ OwningEntityId: 9 }] : undefined);
    expect((await saveOwningEntity(json({ name: "ACME PTY LTD" }), context)).status).toBe(409);
  });
  it("creates with an audit row, and a stale change is a 409", async () => {
    expect((await saveOwningEntity(json({ name: "Acme", abn: "51824753556" }), context)).status).toBe(201);
    expect(sqls().some((s) => s.includes("INSERT dbo.OwningEntityAudit"))).toBe(true);
    handlers = (sql) => (sql.startsWith("UPDATE e SET Name") ? [] : undefined);
    expect((await saveOwningEntity(json({ name: "Acme 2", owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(409);
  });
  it("will not change an archived entity", async () => {
    handlers = (sql) => (sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [entity({ ArchivedAt: new Date() })] : undefined);
    expect((await saveOwningEntity(json({ name: "Acme", owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(409);
  });
});

describe("archive and restore", () => {
  it("archives and restores with an audit row each, and never deletes", async () => {
    expect((await archiveOwningEntity(json({ owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(200);
    handlers = (sql) => (sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [entity({ ArchivedAt: new Date() })] : undefined);
    expect((await restoreOwningEntity(json({ owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(200);
    expect(sqls().filter((s) => s.includes("INSERT dbo.OwningEntityAudit"))).toHaveLength(2);
    expect(sqls().some((s) => /\bDELETE\b/i.test(s))).toBe(false);
  });
  it("refuses to restore while a live entity has the name", async () => {
    handlers = (sql) =>
      sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [entity({ ArchivedAt: new Date() })] : sql.includes("COLLATE Latin1_General_100_CI_AS") ? [{ OwningEntityId: 9 }] : undefined;
    expect((await restoreOwningEntity(json({ owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(409);
  });
  it("answers 404 for an unknown entity and 409 for one already in that state", async () => {
    handlers = (sql) => (sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [] : undefined);
    expect((await archiveOwningEntity(json({ owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(404);
    handlers = () => undefined;
    expect((await restoreOwningEntity(json({ owningEntityId: 2, rowVersion: VERSION }), context)).status).toBe(409);
  });
});

describe("merge", () => {
  const MERGE = { fromEntityId: 2, intoEntityId: 3, rowVersion: VERSION };
  const building = { BuildingId: 7, ProfileJson: JSON.stringify({ ownershipEntity: "Acme P/L", owningEntityId: 2, notes: "keep" }), Revision: 4 };
  it("rejects missing, equal or malformed ids before any query", async () => {
    for (const bad of [{}, { ...MERGE, intoEntityId: 2 }, { ...MERGE, rowVersion: "x" }, { ...MERGE, fromEntityId: "2" }])
      expect((await mergeOwningEntity(json(bad), context)).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
  it("moves each building by positive selection, audits each move and the merge, archives the source, deletes nothing", async () => {
    handlers = (sql) => (sql.includes("FROM dbo.BuildingRegister WITH") ? [building] : undefined);
    const res = await mergeOwningEntity(json(MERGE), context);
    expect(res).toMatchObject({ status: 200, jsonBody: { merged: true, buildingsMoved: 1 } });
    const all = sqls();
    expect(all.some((s) => s.includes("WHERE OwningEntityId=@From"))).toBe(true);
    expect(all.filter((s) => s.includes("INSERT dbo.OwningEntityAudit"))).toHaveLength(2);
    expect(all.filter((s) => s.includes("INSERT dbo.BuildingRegisterAudit"))).toHaveLength(1);
    expect(all.some((s) => s.includes("SET ArchivedAt=SYSUTCDATETIME()"))).toBe(true);
    expect(all.some((s) => /\bDELETE\b|<>\s*@From|NOT IN/i.test(s))).toBe(false);
    const update = query.mock.calls.find(([, sql]) => String(sql).startsWith("UPDATE dbo.BuildingRegister"));
    const after = JSON.parse(String(update?.[2]?.find((p) => p.name === "After")?.value));
    expect(after).toMatchObject({ owningEntityId: 3, ownershipEntity: "Acme Pty Ltd", notes: "keep" });
    expect(update?.[2]?.find((p) => p.name === "Revision")?.value).toBe(5);
  });
  it("is a 409 when the source version is stale or the target is archived, and moves nothing", async () => {
    handlers = (sql) => (sql.startsWith("UPDATE e SET ArchivedAt") ? [] : undefined);
    expect((await mergeOwningEntity(json(MERGE), context)).status).toBe(409);
    handlers = (sql) => (sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [entity({ ArchivedAt: new Date() })] : undefined);
    expect((await mergeOwningEntity(json(MERGE), context)).status).toBe(409);
    expect(sqls().some((s) => s.startsWith("UPDATE dbo.BuildingRegister"))).toBe(false);
  });
});
