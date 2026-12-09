import { HttpRequest, type InvocationContext } from "@azure/functions";
import { readFileSync } from "fs";
import { join } from "path";
import { AppRole } from "../auth";
import { executeQuery } from "../db";
import { findDestructiveStatements } from "../migrate-files";
import { parseSectionName, parseSectionVersion } from "../librarySections";
import {
  archiveLibrarySection,
  getLibrarySections,
  mergeLibrarySections,
  reorderLibrarySections,
  restoreLibrarySection,
  saveLibrarySection,
} from "./librarySections";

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
const section = (over: Record<string, unknown> = {}) => ({ SectionId: 2, Name: "Fire", OwnerUserId: null, ArchivedAt: null, RowVer: Buffer.from(VERSION, "hex"), SortOrder: 10, ...over });
let handlers: (sql: string) => unknown[] | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.ADMIN];
  handlers = () => undefined;
  query.mockImplementation(async (_c, sql) => {
    const text = sql as string;
    return (handlers(text) ?? (text.includes("WITH (UPDLOCK,HOLDLOCK)") ? [section()] : text.includes("OUTPUT") ? [{ SectionId: 2, Slug: "a" }] : [])) as never;
  });
});

describe("who", () => {
  it("lets facilities managers and admin write, and refuses everyone else; any reader reads", async () => {
    roles = [AppRole.FACILITIES];
    expect((await saveLibrarySection(json({ name: "Fire" }), context)).status).toBe(403);
    roles = [AppRole.FACILITIES_APPROVAL];
    expect((await saveLibrarySection(json({ name: "Fire" }), context)).status).toBe(201);
    roles = [AppRole.USER];
    expect((await getLibrarySections(json({}), context)).status).toBe(200);
    expect((await archiveLibrarySection(json({}), context)).status).toBe(403);
  });
  it("gives readers no counts and no archived sections", async () => {
    roles = [AppRole.USER];
    await getLibrarySections(new HttpRequest({ method: "GET", url: "http://localhost/api/x?includeArchived=true" }), context);
    const [, sql, params = []] = query.mock.calls[0];
    expect(params.find((p) => p.name === "All")?.value).toBe(false);
    expect(sql).toContain("ORDER BY s.SortOrder,s.Name");
  });
});

describe("create, rename and owner", () => {
  it("creates at the end of the list and audits it", async () => {
    handlers = (sql) => (sql.startsWith("INSERT dbo.LibrarySections") ? [{ SectionId: 7 }] : undefined);
    const result = await saveLibrarySection(json({ name: "  Fire   safety " }), context);
    expect(result).toMatchObject({ status: 201, jsonBody: { sectionId: 7 } });
    const insert = query.mock.calls.find(([, sql]) => (sql as string).startsWith("INSERT dbo.LibrarySections"));
    expect(JSON.stringify(insert![2])).toContain("Fire safety");
    expect(sqls().some((s) => s.startsWith("INSERT dbo.LibrarySectionAudit"))).toBe(true);
  });
  it("refuses a duplicate name, naming whether the clash is archived", async () => {
    handlers = (sql) => (sql.includes("WHERE Name=@Name") ? [{ SectionId: 3, ArchivedAt: new Date() }] : undefined);
    const result = await saveLibrarySection(json({ name: "Fire" }), context);
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.jsonBody)).toContain("archived");
  });
  it("checks the version: a stale rename answers 409 with the reload message", async () => {
    handlers = (sql) => (sql.startsWith("UPDATE s SET Name") ? [] : undefined);
    const result = await saveLibrarySection(json({ sectionId: 2, name: "Fire safety", rowVersion: VERSION }), context);
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.jsonBody)).toContain("Reload");
    const update = query.mock.calls.find(([, sql]) => (sql as string).startsWith("UPDATE s SET Name"));
    expect(update![1]).toContain("s.RowVer=CONVERT(BINARY(8),@Version,2)");
  });
  it("needs a version to change a section, and an active person as owner", async () => {
    expect((await saveLibrarySection(json({ sectionId: 2, name: "Fire" }), context)).status).toBe(400);
    handlers = (sql) => (sql.includes("FROM dbo.AppUsers") ? [] : undefined);
    expect((await saveLibrarySection(json({ name: "Fire", ownerUserId: 99 }), context)).status).toBe(400);
  });
});

describe("reorder", () => {
  it("refuses a list that is not exactly the live sections", async () => {
    handlers = (sql) => (sql.includes("WHERE ArchivedAt IS NULL") ? [{ SectionId: 1 }, { SectionId: 2 }] : undefined);
    expect((await reorderLibrarySections(json({ sectionIds: [1] }), context)).status).toBe(409);
    expect((await reorderLibrarySections(json({ sectionIds: [2, 1] }), context)).status).toBe(200);
    expect(sqls().some((s) => s.includes("OPENJSON(@Order)"))).toBe(true);
  });
});

describe("archive", () => {
  const send = () => archiveLibrarySection(json({ sectionId: 2, rowVersion: VERSION, reason: "No longer used by anyone" }), context);
  it("is refused while procedures use it, with the count", async () => {
    handlers = (sql) => (sql.includes("COUNT(*)") ? [{ N: 3 }] : undefined);
    const result = await send();
    expect(result.status).toBe(409);
    expect(result.jsonBody).toMatchObject({ code: "in_use", procedureCount: 3 });
    expect(sqls().some((s) => s.startsWith("UPDATE s SET ArchivedAt"))).toBe(false);
  });
  it("archives an empty section with who and why", async () => {
    handlers = (sql) => (sql.includes("COUNT(*)") ? [{ N: 0 }] : undefined);
    expect((await send()).status).toBe(200);
    expect(sqls().some((s) => s.includes("ArchiveReason=@Reason"))).toBe(true);
  });
  it("needs a reason", async () => {
    expect((await archiveLibrarySection(json({ sectionId: 2, rowVersion: VERSION, reason: "short" }), context)).status).toBe(400);
  });
});

describe("restore", () => {
  const send = (over = {}) => restoreLibrarySection(json({ sectionId: 2, rowVersion: VERSION, ...over }), context);
  const archived = { ArchivedAt: "2026-12-01T00:00:00Z", ArchivedBy: "A", ArchiveReason: "No longer used by anyone" };
  it("brings an archived section back at the end of the list, clearing who archived it, and audits it", async () => {
    handlers = (sql) => (sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [section(archived)] : undefined);
    expect((await send()).status).toBe(200);
    const update = sqls().find((text) => text.includes("ArchivedAt=NULL"));
    expect(update).toContain("MAX(SortOrder)");
    expect(update).toContain("s.ArchivedAt IS NOT NULL");
    expect(sqls().some((text) => text.startsWith("INSERT dbo.LibrarySectionAudit"))).toBe(true);
    expect(JSON.stringify(query.mock.calls.map(([, , params]) => params))).toContain("restored");
  });
  it("refuses a section that is not archived, and a stale version", async () => {
    expect((await send()).status).toBe(409);
    handlers = (sql) => (sql.includes("WITH (UPDLOCK,HOLDLOCK)") ? [section(archived)] : sql.includes("ArchivedAt=NULL") ? [] : undefined);
    expect((await send()).status).toBe(409);
  });
  it("needs the version it was shown, and the same gate as archiving", async () => {
    expect((await send({ rowVersion: undefined })).status).toBe(400);
    roles = [AppRole.USER];
    expect((await send()).status).toBe(403);
    roles = [AppRole.FACILITIES];
    expect((await send()).status).toBe(403);
  });
});

describe("merge", () => {
  const send = (over = {}) => mergeLibrarySections(json({ fromSectionId: 2, intoSectionId: 5, fromRowVersion: VERSION, ...over }), context);
  it("moves the procedures, archives the emptied section, and audits both sides", async () => {
    handlers = (sql) => (sql.startsWith("UPDATE dbo.Procedures SET SectionId") ? [{ Slug: "a" }, { Slug: "b" }] : undefined);
    const result = await send();
    expect(result).toMatchObject({ status: 200, jsonBody: { merged: true, moved: 2 } });
    expect(sqls().filter((s) => s.startsWith("INSERT dbo.LibrarySectionAudit")).length).toBe(2);
    expect(sqls().some((s) => /Category\s*=/.test(s))).toBe(false);
  });
  it("answers 409 when the source changed, and 400 when merging into itself", async () => {
    handlers = (sql) => (sql.startsWith("UPDATE s SET ArchivedAt") ? [] : undefined);
    expect((await send()).status).toBe(409);
    expect((await send({ intoSectionId: 2 })).status).toBe(400);
  });
});

describe("helpers and the migrations", () => {
  it("parses names and versions strictly", () => {
    expect(parseSectionName(" a  b ")).toBe("a b");
    expect(parseSectionName("")).toBeNull();
    expect(parseSectionName("x".repeat(101))).toBeNull();
    expect(parseSectionVersion("00000000000007D1")).toBe(VERSION);
    expect(parseSectionVersion("zz")).toBeNull();
  });
  it("keeps the new column lengths inside the table's: name 100, reason 500, who 160", () => {
    const sql = readFileSync(join(__dirname, "..", "..", "migrations", "216_library_sections.sql"), "utf8");
    expect(sql).toMatch(/Name\s+NVARCHAR\(100\) NOT NULL/);
    expect(sql).toMatch(/ArchiveReason NVARCHAR\(500\)/);
    expect(sql).toMatch(/CreatedBy\s+NVARCHAR\(160\)/);
  });
  it("216 and 217 pass the migration scan: nothing destructive, the backfill only fills NULLs", () => {
    for (const file of ["215_document_supersede.sql", "216_library_sections.sql", "217_library_sections_backfill.sql"])
      expect(findDestructiveStatements(readFileSync(join(__dirname, "..", "..", "migrations", file), "utf8"))).toEqual([]);
    const backfill = readFileSync(join(__dirname, "..", "..", "migrations", "217_library_sections_backfill.sql"), "utf8");
    expect(backfill).toContain("WHERE p.SectionId IS NULL");
    expect(backfill).not.toMatch(/SET\s+p\.Category|Category\s*=/);
  });
});
