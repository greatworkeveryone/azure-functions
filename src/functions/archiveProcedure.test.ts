/// <reference types="jest" />
// DE-4: a procedure made by mistake can be archived and restored; nothing is deleted, the versions stay.
import type { HttpRequest } from "@azure/functions";
import { InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn() } };
});
jest.mock("../auth", () => ({
  AppRole: { ACCOUNTS: "accounts", ACCOUNTS_APPROVAL: "accounts_manager", ADMIN: "admin", DIRECTOR: "director", FACILITIES: "facilities", FACILITIES_APPROVAL: "facilities_manager", USER: "user" },
  errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
  extractToken: jest.fn().mockReturnValue("mock-token"),
  forbiddenResponse: jest.fn().mockImplementation((detail?: string) => ({ status: 403, jsonBody: { error: detail ?? "Forbidden" } })),
  requireRole: jest.fn().mockResolvedValue(null),
  rolesForRequest: jest.fn().mockResolvedValue(["director"]),
  serviceUnavailableResponse: jest.fn().mockReturnValue({ status: 503, jsonBody: { error: "Unavailable" } }),
  unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
  userInfoFromToken: jest.fn().mockReturnValue({ email: "connor@rp.com.au", name: "Connor" }),
}));
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  createServiceRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn().mockResolvedValue([]),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../ledger", () => ({ record: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../ledger/actor", () => ({ resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Connor", role: "director", userId: 1 }) }));

const auth = require("../auth") as { requireRole: jest.Mock; rolesForRequest: jest.Mock };
const db = require("../db") as { commitTransaction: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const ledger = require("../ledger") as { record: jest.Mock };
import { archiveProcedure, restoreProcedure } from "./archiveProcedure";
import { getProcedures } from "./getProcedures";

const ctx = new InvocationContext();
const req = (body: unknown, query = "") => ({ json: async () => body, query: new URLSearchParams(query) }) as unknown as HttpRequest;
const POLICY = { Audience: "all", EndorsementAuthority: "team" };
const sqls = () => db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1]));

beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
  auth.rolesForRequest.mockResolvedValue(["director"]);
  db.executeQuery.mockResolvedValue([POLICY]);
});

describe("archiveProcedure", () => {
  it("stamps ArchivedAt and ArchivedBy, touches no version, deletes nothing, and ledgers it", async () => {
    const res = await archiveProcedure(req({ slug: "key-handover" }), ctx);
    expect(res).toMatchObject({ jsonBody: { ok: true }, status: 200 });
    const update = sqls().find((sql) => /^UPDATE/.test(sql))!;
    expect(update).toMatch(/UPDATE dbo\.Procedures SET ArchivedAt = SYSUTCDATETIME\(\), ArchivedBy = @By WHERE Slug = @Slug AND ArchivedAt IS NULL/);
    expect(sqls().join("\n")).not.toMatch(/DELETE|ProcedureVersions/);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "procedure.archive", subject: { id: "key-handover", type: "procedure" } }));
    expect(db.commitTransaction).toHaveBeenCalled();
  });

  it("is a no-op, writing nothing, for a procedure already archived", async () => {
    db.executeQuery.mockResolvedValue([{ ...POLICY, ArchivedAt: new Date("2026-12-01") }]);
    const res = await archiveProcedure(req({ slug: "key-handover" }), ctx);
    expect(res).toMatchObject({ jsonBody: { ok: true, unchanged: true }, status: 200 });
    expect(sqls().some((sql) => /^UPDATE/.test(sql))).toBe(false);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it("refuses someone who cannot publish, before reading anything", async () => {
    auth.requireRole.mockResolvedValue({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect((await archiveProcedure(req({ slug: "x" }), ctx)).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("refuses a manager of another team's procedure, as publishing does", async () => {
    auth.rolesForRequest.mockResolvedValue(["facilities_manager"]);
    db.executeQuery.mockResolvedValue([{ Audience: "accounts", EndorsementAuthority: "team" }]);
    const res = await archiveProcedure(req({ slug: "x" }), ctx);
    expect(res.status).toBe(403);
    expect(sqls().some((sql) => /^UPDATE/.test(sql))).toBe(false);
  });

  it("404s an unknown slug, 400s a missing one", async () => {
    db.executeQuery.mockResolvedValue([]);
    expect((await archiveProcedure(req({ slug: "nope" }), ctx)).status).toBe(404);
    expect((await archiveProcedure(req({}), ctx)).status).toBe(400);
  });

  it("says plainly that it is not switched on when migration 227 has not been applied", async () => {
    db.executeQuery.mockRejectedValue(new Error("Invalid column name 'ArchivedAt'."));
    const res = await archiveProcedure(req({ slug: "x" }), ctx);
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.jsonBody)).toMatch(/migration 227/);
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });
});

describe("restoreProcedure", () => {
  it("clears the pair and ledgers it", async () => {
    db.executeQuery.mockResolvedValue([{ ...POLICY, ArchivedAt: new Date("2026-12-01") }]);
    expect(await restoreProcedure(req({ slug: "key-handover" }), ctx)).toMatchObject({ jsonBody: { ok: true }, status: 200 });
    expect(sqls().find((sql) => /^UPDATE/.test(sql))).toMatch(/SET ArchivedAt = NULL, ArchivedBy = NULL WHERE Slug = @Slug AND ArchivedAt IS NOT NULL/);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "procedure.restore" }));
  });

  it("is a no-op for one that is not archived", async () => {
    expect(await restoreProcedure(req({ slug: "key-handover" }), ctx)).toMatchObject({ jsonBody: { unchanged: true }, status: 200 });
    expect(ledger.record).not.toHaveBeenCalled();
  });
});

describe("getProcedures and the archive", () => {
  const row = (slug: string) => ({
    Audience: "all", Category: "Field work", Owner: null, Slug: slug, SortOrder: 1, ApprovedAt: null, ApprovedBy: null, BlocksJson: "[]",
    CreatedAt: new Date("2026-08-01"), CreatedBy: "Connor", PublishedAt: null, ReviewDue: null, Status: "published", Summary: "", Title: slug,
    VersionId: `v-${slug}`, VersionNo: 1,
  });
  const archivedRows = [{ ArchivedAt: new Date("2026-12-01T00:00:00Z"), ArchivedBy: "Connor", Slug: "old" }];
  const answer = (archived: unknown[] | Error) =>
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (/WHERE ArchivedAt IS NOT NULL/.test(sql)) {
        if (archived instanceof Error) throw archived;
        return archived;
      }
      return [row("live"), row("old")];
    });
  const slugs = (res: { jsonBody?: unknown }) => (res.jsonBody as { procedures: { slug: string }[] }).procedures.map((p) => p.slug);

  it("leaves archived procedures out of the library, with every version kept in the database", async () => {
    answer(archivedRows);
    expect(slugs(await getProcedures(req({}), ctx))).toEqual(["live"]);
  });

  it("returns only the archived ones, flagged, when an editor asks", async () => {
    answer(archivedRows);
    const res = await getProcedures(req({}, "archived=true"), ctx);
    expect(slugs(res)).toEqual(["old"]);
    expect((res.jsonBody as { procedures: Record<string, unknown>[] }).procedures[0]).toMatchObject({ archivedAt: "2026-12-01T00:00:00.000Z", archivedBy: "Connor" });
  });

  it("gives a reader who is not an editor the live list even if they ask for the archive", async () => {
    answer(archivedRows);
    auth.requireRole.mockImplementation((_r: unknown, allowed: string[]) => Promise.resolve(allowed.includes("user") ? null : { status: 403, jsonBody: {} }));
    expect(slugs(await getProcedures(req({}, "archived=true"), ctx))).toEqual(["live"]);
  });

  it("lists everything, as before, when the archive columns do not exist yet", async () => {
    answer(new Error("Invalid column name 'ArchivedAt'."));
    expect(slugs(await getProcedures(req({}), ctx))).toEqual(["live", "old"]);
  });
});
