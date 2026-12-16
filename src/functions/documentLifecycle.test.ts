import { HttpRequest, type InvocationContext } from "@azure/functions";
import { AppRole } from "../auth";
import { executeQuery } from "../db";
import { uploadBlob } from "../blob-storage";
import { parseReason, replaceRegisterDocument, restoreRegisterDocument, undoRegisterDocumentReplacement, withdrawRegisterDocument } from "./documentLifecycle";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn() } }));
let roles: string[] = [AppRole.FACILITIES];
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: () => "token",
  requireRole: async (_r: unknown, allowed: string[]) =>
    jest.requireActual("../auth").rolesPassGate(roles, allowed) ? null : { status: 403 },
  rolesForRequest: async () => roles,
  verifiedIdentityFromRequest: async () => ({ name: "Verified Staff", oid: "me" }),
}));
jest.mock("../db", () => ({
  createRequestConnection: jest.fn(async () => ({})),
  closeConnection: jest.fn(),
  executeQuery: jest.fn(),
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../test-data", () => ({ showTestData: async () => false }));
jest.mock("../rateLimit", () => ({ checkRateLimit: () => ({ allowed: true }) }));
jest.mock("../blob-storage", () => ({ downloadBlob: jest.fn(), uploadBlob: jest.fn(), deleteBlob: jest.fn() }));
jest.mock("./getProcedures", () => ({ getProcedures: jest.fn() }));

const query = jest.mocked(executeQuery);
const context = { error: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;
const sqls = () => query.mock.calls.map(([, sql]) => sql as string);
const json = (body: unknown) =>
  new HttpRequest({ method: "POST", url: "http://localhost/api/x", headers: { "Content-Type": "application/json" }, body: { string: JSON.stringify(body) } });
const base = {
  ArchivedAt: null,
  ArchiveReason: null,
  ArchivedBy: null,
  BuildingId: -7,
  Category: "General",
  ContractorId: null,
  CreatedByOid: "me",
  DocumentId: 4,
  ExpiresOn: new Date("2027-01-31"),
  InsuranceType: null,
  IssuedOn: new Date("2026-02-01"),
  Kind: "certificate",
  Notes: "n",
  OwnerName: "Facilities",
  Revision: 3,
  ReviewDue: null,
  ServiceCategory: "General",
  SupersededAt: null,
  TenantId: null,
  Title: "Fire certificate",
};
let row: Record<string, unknown>;
let cleared: Record<string, unknown>[] = [{ DocumentId: 4 }];
const replaceReq = (meta: Record<string, unknown>, over: Partial<{ type: string; bytes: Buffer }> = {}) =>
  ({
    formData: async () =>
      new Map<string, unknown>([
        ["metadata", JSON.stringify(meta)],
        ["file", { type: over.type ?? "application/pdf", name: "new.pdf", size: 9, arrayBuffer: async () => over.bytes ?? Buffer.from("%PDF-test") }],
      ]),
  }) as unknown as HttpRequest;

beforeEach(() => {
  jest.clearAllMocks();
  roles = [AppRole.FACILITIES];
  row = { ...base };
  cleared = [{ DocumentId: 4 }];
  jest.mocked(uploadBlob).mockResolvedValue({ blobName: "documentation/new.pdf" } as never);
  query.mockImplementation(async (_c, sql) => {
    const text = sql as string;
    if (text.includes("FROM dbo.RegisterDocuments d")) return [row];
    if (text.includes("FROM dbo.Buildings")) return [{ BuildingID: -7 }];
    if (text.startsWith("INSERT dbo.RegisterDocuments ")) return [{ DocumentId: 9 }];
    if (text.includes("SupersededByDocumentId=@New")) return [{ DocumentId: 4 }];
    if (text.includes("SupersededByDocumentId=NULL,SupersededAt=NULL")) return cleared;
    return [];
  });
});

describe("replace with a newer copy", () => {
  it("stores the new file as a new row carrying the old one's details, then marks the old one replaced, in one transaction", async () => {
    const result = await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3, expiresOn: "2028-01-31" }), context);
    expect(result.status).toBe(201);
    expect(result.jsonBody).toEqual({ documentId: 9, replacedDocumentId: 4 });
    const insert = query.mock.calls.find(([, sql]) => (sql as string).startsWith("INSERT dbo.RegisterDocuments "));
    const values = Object.fromEntries((insert![2] as { name: string; value: unknown }[]).map((p) => [p.name, p.value]));
    expect(values).toMatchObject({ Title: "Fire certificate", Kind: "certificate", Building: -7, Issue: "2026-02-01", Expiry: "2028-01-31", Owner: "Facilities", Blob: "documentation/new.pdf" });
    const mark = query.mock.calls.find(([, sql]) => (sql as string).includes("SupersededByDocumentId=@New"));
    expect(mark![1]).toContain("WHERE DocumentId=@Old AND Revision=@Revision AND SupersededAt IS NULL AND ArchivedAt IS NULL");
    expect(sqls().filter((s) => s.startsWith("INSERT dbo.RegisterDocumentAudit")).length).toBe(2);
    expect(sqls().some((s) => /DELETE/i.test(s))).toBe(false);
  });
  it("answers 409 and writes nothing when the old row changed under the update", async () => {
    query.mockImplementation(async (_c, sql) => {
      const text = sql as string;
      if (text.includes("FROM dbo.RegisterDocuments d")) return [row];
      if (text.includes("FROM dbo.Buildings")) return [{ BuildingID: -7 }];
      if (text.startsWith("INSERT dbo.RegisterDocuments ")) return [{ DocumentId: 9 }];
      return [];
    });
    const result = await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3 }), context);
    expect(result.status).toBe(409);
    expect(sqls().some((s) => s.startsWith("INSERT dbo.RegisterDocumentAudit"))).toBe(false);
  });
  it("answers 409 for a stale revision before storing a file", async () => {
    expect((await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 2 }), context)).status).toBe(409);
    expect(uploadBlob).not.toHaveBeenCalled();
  });
  it.each([
    ["a replaced document", { SupersededAt: new Date() }],
    ["a withdrawn document", { ArchivedAt: new Date() }],
  ])("refuses %s as the target", async (_label, over) => {
    row = { ...base, ...over };
    const result = await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3 }), context);
    expect(result.status).toBe(409);
    expect(uploadBlob).not.toHaveBeenCalled();
  });
  it("lets only the uploader or a manager replace", async () => {
    row = { ...base, CreatedByOid: "someone-else" };
    expect((await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3 }), context)).status).toBe(403);
    roles = [AppRole.DIRECTOR];
    expect((await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3 }), context)).status).toBe(201);
  });
  it("refuses a file whose contents do not match its type, and a role outside the gate", async () => {
    expect((await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3 }, { bytes: Buffer.from("MZ-not-pdf") }), context)).status).toBe(400);
    roles = [AppRole.USER];
    expect((await replaceRegisterDocument(replaceReq({ documentId: 4, revision: 3 }), context)).status).toBe(403);
  });
});

describe("withdraw", () => {
  it.each(["", "too short", "x".repeat(501), 42])("needs a reason of 10 to 500 characters: %p", async (reason) => {
    expect((await withdrawRegisterDocument(json({ documentId: 4, revision: 3, reason }), context)).status).toBe(400);
    expect(sqls().some((s) => s.startsWith("UPDATE"))).toBe(false);
  });
  it("trims the reason", () => {
    expect(parseReason("  uploaded the wrong file  ")).toBe("uploaded the wrong file");
    expect(parseReason("123456789")).toBeNull();
  });
  it("archives with who, when and why, and audits it", async () => {
    const result = await withdrawRegisterDocument(json({ documentId: 4, revision: 3, reason: "Uploaded the wrong building" }), context);
    expect(result.status).toBe(200);
    const update = query.mock.calls.find(([, sql]) => (sql as string).startsWith("UPDATE dbo.RegisterDocuments SET ArchivedAt"));
    expect(update![1]).toContain("ArchivedBy=@By,ArchiveReason=@Reason");
    expect(update![1]).toContain("AND Revision=@Revision AND ArchivedAt IS NULL AND SupersededAt IS NULL");
    expect(JSON.stringify(update![2])).toContain("Uploaded the wrong building");
    expect(sqls().some((s) => s.startsWith("INSERT dbo.RegisterDocumentAudit"))).toBe(true);
  });
  it("answers 409 for a stale revision, a replaced document and an already withdrawn one", async () => {
    const send = () => withdrawRegisterDocument(json({ documentId: 4, revision: 3, reason: "Uploaded the wrong building" }), context);
    row = { ...base, Revision: 4 };
    expect((await send()).status).toBe(409);
    row = { ...base, SupersededAt: new Date() };
    expect((await send()).status).toBe(409);
    row = { ...base, ArchivedAt: new Date() };
    expect((await send()).status).toBe(409);
  });
  it("is the uploader's or a manager's to do", async () => {
    row = { ...base, CreatedByOid: "someone-else" };
    expect((await withdrawRegisterDocument(json({ documentId: 4, revision: 3, reason: "Uploaded the wrong building" }), context)).status).toBe(403);
  });
});

describe("restore", () => {
  it("is for admin and directors, and only brings back a withdrawn document", async () => {
    row = { ...base, ArchivedAt: new Date(), ArchivedBy: "A", ArchiveReason: "wrong file" };
    expect((await restoreRegisterDocument(json({ documentId: 4, revision: 3 }), context)).status).toBe(403);
    roles = [AppRole.ADMIN];
    expect((await restoreRegisterDocument(json({ documentId: 4, revision: 3 }), context)).status).toBe(200);
    expect(sqls().some((s) => s.includes("ArchivedAt=NULL,ArchivedBy=NULL,ArchiveReason=NULL"))).toBe(true);
    row = { ...base, ArchivedAt: new Date(), SupersededAt: new Date() };
    expect((await restoreRegisterDocument(json({ documentId: 4, revision: 3 }), context)).status).toBe(409);
  });
});

describe("undo replacement", () => {
  it("is for admin and directors, clears the superseded marker, logs it and leaves the newer copy alone", async () => {
    row = { ...base, SupersededAt: new Date(), SupersededByDocumentId: 9 };
    expect((await undoRegisterDocumentReplacement(json({ documentId: 4, revision: 3 }), context)).status).toBe(403);
    roles = [AppRole.DIRECTOR];
    const res = await undoRegisterDocumentReplacement(json({ documentId: 4, revision: 3 }), context);
    expect(res.status).toBe(200);
    const update = sqls().filter((s) => s.includes("SupersededByDocumentId=NULL,SupersededAt=NULL"));
    expect(update).toHaveLength(1);
    expect(update[0]).toContain("Revision=Revision+1");
    expect(sqls().some((s) => s.includes("ArchivedAt=SYSUTCDATETIME()"))).toBe(false);
    const audit = query.mock.calls.find(([, sql]) => (sql as string).includes("INSERT dbo.RegisterDocumentAudit"));
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit![2])).toContain("replacement_undone");
  });

  it("refuses a stale revision and a document that was never replaced", async () => {
    roles = [AppRole.ADMIN];
    row = { ...base, SupersededAt: new Date(), SupersededByDocumentId: 9 };
    expect((await undoRegisterDocumentReplacement(json({ documentId: 4, revision: 2 }), context)).status).toBe(409);
    row = { ...base };
    expect((await undoRegisterDocumentReplacement(json({ documentId: 4, revision: 3 }), context)).status).toBe(409);
    expect(sqls().some((s) => s.includes("SupersededByDocumentId=NULL"))).toBe(false);
  });

  it("answers 409 and writes no audit row when the update changed nothing", async () => {
    roles = [AppRole.ADMIN];
    row = { ...base, SupersededAt: new Date(), SupersededByDocumentId: 9 };
    cleared = [];
    expect((await undoRegisterDocumentReplacement(json({ documentId: 4, revision: 3 }), context)).status).toBe(409);
    expect(sqls().some((s) => s.includes("INSERT dbo.RegisterDocumentAudit"))).toBe(false);
  });

  it("applies the same readable check as the other lifecycle routes: a document on an archived tenancy is not found", async () => {
    roles = [AppRole.DIRECTOR];
    row = { ...base, SupersededAt: new Date(), SupersededByDocumentId: 9, TenantId: 5, TenantArchivedAt: new Date() };
    expect((await undoRegisterDocumentReplacement(json({ documentId: 4, revision: 3 }), context)).status).toBe(404);
    expect(sqls().some((s) => s.includes("SupersededByDocumentId=NULL"))).toBe(false);
  });
});
