/// <reference types="jest" />
// DL-11: an archived lease document can be brought back by the roles that archive it, ledgered.
import { HttpRequest, InvocationContext } from "@azure/functions";
import { AppRole, clearRoleCache, rolesPassGate } from "../auth";
import { ALL_ROLES } from "../action-roles";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { ...actual.app, http: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  createServiceConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../ledger");
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Ann Accounts", role: "accounts_manager", userId: 7 }),
}));

import { restoreTenancyDocument } from "./restoreTenancyDocument";

const db = jest.requireMock("../db") as { commitTransaction: jest.Mock; executeQuery: jest.Mock };
const ledger = jest.requireMock("../ledger") as { record: jest.Mock };

function makeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${enc({ alg: "none" })}.${enc(payload)}.sig`;
}
const req = (roles: string, body: unknown): HttpRequest => {
  const headers: Record<string, string> = { authorization: `Bearer ${makeJwt({ oid: "o", name: "T" })}`, "x-dev-roles": roles };
  return { headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, json: async () => body, query: { get: () => null } } as unknown as HttpRequest;
};
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const sqls = () => (db.executeQuery.mock.calls as unknown[][]).map((c) => c[1] as string);
let docRow: Record<string, unknown> | null;
// The attachment's own tenancy. The lookup answers only when the TenantId parameter matches it AND the SQL
// really filters on it, so dropping `ta.TenantId = @TenantId` from the query lets another tenancy's file through.
let attachmentTenant = 7;

beforeEach(() => {
  jest.clearAllMocks();
  clearRoleCache();
  process.env.DEV_ROLE_OVERRIDE_ENABLED = "true";
  process.env.AZURE_FUNCTIONS_ENVIRONMENT = "Development";
  docRow = { ArchivedAt: new Date("2026-11-01"), ArchivedBy: "Ann", BuildingId: 3, OriginalName: "lease.pdf" };
  attachmentTenant = 7;
  db.executeQuery.mockImplementation(async (_c: unknown, sql: string, params: { name: string; value: unknown }[] = []) => {
    if (!sql.includes("FROM dbo.TenancyAttachments")) return [];
    const asked = params.find((p) => p.name === "TenantId")?.value;
    const filtersOnTenant = /WHERE[\s\S]*ta\.TenantId\s*=\s*@TenantId/.test(sql);
    return docRow && (!filtersOnTenant || asked === attachmentTenant) ? [docRow] : [];
  });
});

describe("restoreTenancyDocument", () => {
  const body = { AttachmentID: 12, TenantId: 7 };

  it.each(["accounts", "accounts_manager", "admin", "director"])("lets %s restore, clearing the stamp and ledgering it", async (role) => {
    const res = await restoreTenancyDocument(req(role, body), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ restored: true, attachmentId: 12 });
    expect(sqls().some((s) => /ArchivedAt = NULL, ArchivedBy = NULL/.test(s))).toBe(true);
    expect(ledger.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "tenancy.document_restore", subject: { id: 7, type: "tenancy" } }),
    );
    expect(db.commitTransaction).toHaveBeenCalled();
  });

  it.each(ALL_ROLES.filter((role) => !rolesPassGate([role], [AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.ADMIN, AppRole.DIRECTOR])))("refuses %s with 403", async (role) => {
    expect((await restoreTenancyDocument(req(role, body), ctx)).status).toBe(403);
    expect(sqls().some((s) => /ArchivedAt = NULL/.test(s))).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("refuses a file that belongs to another tenancy with 404, restoring nothing", async () => {
    attachmentTenant = 8;
    expect((await restoreTenancyDocument(req("admin", body), ctx)).status).toBe(404);
    expect(sqls().some((s) => /ArchivedAt = NULL/.test(s))).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("is idempotent: a document that is not archived is left alone", async () => {
    docRow = { ArchivedAt: null, BuildingId: 3, OriginalName: "lease.pdf" };
    const res = await restoreTenancyDocument(req("admin", body), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ restored: false, attachmentId: 12 });
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("answers 404 for a file that isn't on this tenancy and 400 for a bad body", async () => {
    docRow = null;
    expect((await restoreTenancyDocument(req("admin", body), ctx)).status).toBe(404);
    expect((await restoreTenancyDocument(req("admin", { TenantId: 7 }), ctx)).status).toBe(400);
  });
});
