/// <reference types="jest" />
import { HttpRequest, InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), storageQueue: jest.fn(), timer: jest.fn() } };
});
jest.mock("../db", () => ({
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  closeConnection: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  createRequestConnection: jest.fn().mockResolvedValue({}),
  executeQuery: jest.fn(),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ status: 500, jsonBody: { error: "Error" } }),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    oidFromToken: jest.fn().mockReturnValue("caller-oid"),
    requireRole: jest.fn().mockResolvedValue(null),
    rolesForRequest: jest.fn().mockResolvedValue(["facilities"]),
    unauthorizedResponse: jest.fn().mockReturnValue({ status: 401, jsonBody: { error: "Unauthorized" } }),
    verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ email: "f@rp", name: "Fay", oid: "caller-oid" }),
  };
});
jest.mock("../blob-storage", () => ({
  deleteBlob: jest.fn().mockResolvedValue(undefined),
  generateReadSasUrl: jest.fn((name: string) => `https://sas/${name}`),
  uploadBlob: jest.fn(),
}));
jest.mock("../mybuildings-client", () => ({ uploadAttachment: jest.fn() }));
jest.mock("../ledger", () => ({ record: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../ledger/actor", () => ({
  resolveLedgerActor: jest.fn().mockResolvedValue({ kind: "user", name: "Ada Admin", role: "admin", userId: 1 }),
}));
jest.mock("../ledger/moneyDecisions", () => ({ jobScope: jest.fn().mockResolvedValue({ buildingId: 7, jobId: 12 }) }));

type Handler = (req: HttpRequest, ctx: InvocationContext) => Promise<{ status?: number; jsonBody?: any }>;

const db = require("../db") as { executeQuery: jest.Mock; commitTransaction: jest.Mock; rollbackTransaction: jest.Mock };
const auth = require("../auth") as { requireRole: jest.Mock; extractToken: jest.Mock; rolesForRequest: jest.Mock; verifiedIdentityFromRequest: jest.Mock };
const blob = require("../blob-storage") as { deleteBlob: jest.Mock; generateReadSasUrl: jest.Mock };
const { app } = require("@azure/functions") as { app: { http: jest.Mock } };
require("./attachments");

const registered = (name: string): Handler => {
  const hit = app.http.mock.calls.find((c: unknown[]) => c[0] === name);
  if (!hit) throw new Error(`handler ${name} not registered`);
  return (hit[1] as { handler: Handler }).handler;
};
const claimEmailAttachment = registered("claimEmailAttachment");
const deleteAttachment = registered("deleteAttachment");
const getAttachments = registered("getAttachments");
const attachToQuote = registered("attachToQuote");
const LINK_ROUTES = ["attachToPurchaseOrder", "detachFromPurchaseOrder", "attachToQuote", "detachFromQuote", "attachToInvoice", "detachFromInvoice", "claimEmailAttachment"];
const LINK_HANDLERS = new Map(LINK_ROUTES.map((n) => [n, registered(n)] as const));

const UUID = "3f2c9a10-5b7e-4d21-9c8a-0e1f2a3b4c5d";
const EMAIL_BLOB = `email-attachments/AAMkAGI2_T-VSAAA=/${UUID}.pdf`;
const ctx = { error: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as InvocationContext;

function post(body: unknown): HttpRequest {
  return { headers: { get: () => null }, json: jest.fn().mockResolvedValue(body), query: new URLSearchParams() } as unknown as HttpRequest;
}
function get(query: Record<string, string>): HttpRequest {
  return { headers: { get: () => null }, query: new URLSearchParams(query) } as unknown as HttpRequest;
}
const sqlCalls = () => db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1]));

beforeEach(() => {
  jest.clearAllMocks();
  auth.extractToken.mockReturnValue("mock-token");
  auth.rolesForRequest.mockResolvedValue(["facilities"]);
  db.executeQuery.mockReset().mockResolvedValue([]);
});

describe("claimEmailAttachment", () => {
  it("returns 401 without a token", async () => {
    auth.extractToken.mockReturnValueOnce(null);
    const res = await claimEmailAttachment(post({ BlobName: EMAIL_BLOB, JobID: 12 }), ctx);
    expect(res.status).toBe(401);
  });

  it.each([
    "emails/x/../../../key-photos/keys/a.jpg",
    "emails/x/../../attachments/jobs/12/a.pdf",
    `email-attachments/x/../../attachments/jobs/12/${UUID}.pdf`,
    `email-attachments/x/${UUID}.pdf/../../../key-photos/keys/a.jpg`,
    `attachments/jobs/12/${UUID}.pdf`,
  ])("refuses %s with 400 and touches nothing", async (name) => {
    const res = await claimEmailAttachment(post({ BlobName: name, FileName: "a.pdf", JobID: 12 }), ctx);
    expect(res.status).toBe(400);
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(blob.generateReadSasUrl).not.toHaveBeenCalled();
  });

  it("claims a genuine mail-sync attachment", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/INSERT INTO Attachments/.test(sql) ? [{ Id: 5, BlobName: EMAIL_BLOB }] : []));
    const res = await claimEmailAttachment(post({ BlobName: EMAIL_BLOB, FileName: "quote.pdf", JobID: 12 }), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.attachment.sasUrl).toBe(`https://sas/${EMAIL_BLOB}`);
    const call = db.executeQuery.mock.calls.find((c: unknown[]) => /INSERT INTO Attachments/.test(String(c[1])));
    expect(call?.[2]).toEqual(expect.arrayContaining([{ name: "BlobName", type: expect.anything(), value: EMAIL_BLOB }]));
  });

  describe("email screening gate (SEC-2)", () => {
    const stored = { CreatedAt: new Date(), EmailId: 5, Findings: "[]", Level: "danger", ScreeningId: 9, ToneLabels: null, ToneRefusal: null, ToneStatus: "ok" };
    function world(o: { flag?: boolean; carriers?: unknown[]; overrides?: unknown[]; fail?: RegExp }) {
      db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
        if (o.fail?.test(sql)) throw new Error("db down");
        if (/FROM dbo\.FeatureFlags/.test(sql)) return o.flag === false ? [] : [{ FeatureKey: "emailScreening", RoleName: "director", Visibility: "enabled" }];
        if (/CHARINDEX\(@BlobName/.test(sql)) return o.carriers ?? [{ EmailID: 5 }];
        if (/FROM dbo\.EmailScreenings s/.test(sql)) return [stored];
        if (/FROM dbo\.EmailScreeningOverrides/.test(sql)) return o.overrides ?? [];
        if (/INSERT INTO Attachments/.test(sql)) return [{ Id: 5 }];
        return [];
      });
    }
    const inserted = () => sqlCalls().some((q) => /INSERT INTO Attachments/.test(q));
    const claim = () => claimEmailAttachment(post({ BlobName: EMAIL_BLOB, FileName: "inv.pdf", JobID: 12 }), ctx);
    beforeEach(() => require("../features/flags").resetFeatureFlagCache());

    it("refuses a danger email's file with 422 and copies nothing", async () => {
      world({});
      const res = await claim();
      expect(res.status).toBe(422);
      expect(res.jsonBody.code).toBe("email_screening_danger");
      expect(inserted()).toBe(false);
    });
    it("allows it once a manager has overridden that screening", async () => {
      world({ overrides: [{ OverrideId: 1, ScreeningId: 9, UserId: 3, Reason: "known supplier", CreatedAt: new Date() }] });
      expect((await claim()).status).toBe(200);
      expect(inserted()).toBe(true);
    });
    it("fails closed when the screening cannot be read, or no email carries the file", async () => {
      world({ fail: /FROM dbo\.EmailScreenings s/ });
      expect((await claim()).status).toBe(503);
      world({ carriers: [] });
      expect((await claim()).status).toBe(503);
      world({ fail: /CHARINDEX/ });
      expect((await claim()).status).toBe(503);
      expect(inserted()).toBe(false);
    });
    it("changes nothing while the emailScreening flag is off", async () => {
      world({ flag: false });
      expect((await claim()).status).toBe(200);
      expect(sqlCalls().some((q) => /CHARINDEX/.test(q))).toBe(false);
    });
  });
});

describe("deleteAttachment archives the row and keeps the file (DL-6)", () => {
  const row = (BlobName: string, extra: Record<string, unknown> = {}) => [{ ArchivedAt: null, BlobName, JobID: 12, UploadedBy: "caller-oid", ...extra }];
  const ARCHIVE = /UPDATE Attachments SET ArchivedAt = SYSUTCDATETIME\(\), ArchivedBy = @By WHERE Id = @Id AND ArchivedAt IS NULL/;
  const ledger = () => require("../ledger") as { record: jest.Mock };

  it.each([
    ["a file uploaded to the job", `attachments/jobs/12/${UUID}.pdf`, "caller-oid"],
    ["a claimed email attachment", EMAIL_BLOB, "someone-else"],
    ["an inspection photo copied to a raised job", `inspections/${UUID}.jpg`, "someone-else"],
    ["a legacy traversal name", "emails/x/../../../key-photos/keys/a.jpg", "someone-else"],
  ])("marks %s archived and never touches the blob or the row", async (_label, name, uploader) => {
    auth.rolesForRequest.mockResolvedValue(["admin"]);
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(name, { UploadedBy: uploader }) : []));
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody).toEqual({ archived: 5 });
    expect(blob.deleteBlob).not.toHaveBeenCalled();
    expect(sqlCalls().some((s: string) => /DELETE\s+FROM\s+Attachments/i.test(s))).toBe(false);
    expect(sqlCalls().some((s: string) => ARCHIVE.test(s))).toBe(true);
  });

  it("stamps who removed it", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/jobs/12/${UUID}.pdf`) : []));
    await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    const call = db.executeQuery.mock.calls.find((c: unknown[]) => ARCHIVE.test(String(c[1])))!;
    expect((call[2] as { name: string; value: unknown }[]).find((p) => p.name === "By")?.value).toBe("Fay");
  });

  it("409s and changes nothing when the file is attached to an asset", async () => {
    auth.rolesForRequest.mockResolvedValue(["admin"]);
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return row(`attachments/jobs/12/${UUID}.pdf`);
      if (sql.includes("dbo.AssetAttachments")) return [{ AssetId: 3 }];
      return [];
    });
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(409);
    expect(sqlCalls().some((s: string) => ARCHIVE.test(s))).toBe(false);
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("ledgers attachment.archive against the job in the same transaction, before the commit", async () => {
    ledger().record.mockClear();
    const order: string[] = [];
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return row(`attachments/jobs/12/${UUID}.pdf`, { OriginalName: "quote.pdf" });
      if (ARCHIVE.test(sql)) order.push("row");
      return [];
    });
    ledger().record.mockImplementationOnce(async () => { order.push("ledger"); });
    db.commitTransaction.mockImplementationOnce(async () => { order.push("commit"); });
    expect((await deleteAttachment(post({ AttachmentID: 5 }), ctx)).status).toBe(200);
    expect(order).toEqual(["row", "ledger", "commit"]);
    expect(ledger().record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "attachment.archive",
      before: expect.objectContaining({ attachmentId: 5, fileName: "quote.pdf" }),
      subject: { id: 12, type: "job" },
    }));
  });

  it("writes the same record for a work-request file with no job", async () => {
    ledger().record.mockClear();
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/wr/99/${UUID}.pdf`, { JobID: null, WorkRequestID: 99 }) : []));
    expect((await deleteAttachment(post({ AttachmentID: 5 }), ctx)).status).toBe(200);
    expect(ledger().record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "attachment.archive",
      subject: { id: 99, type: "work_request" },
    }));
  });

  it("records a file on neither a job nor a work request against the attachment itself", async () => {
    ledger().record.mockClear();
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/x/${UUID}.pdf`, { JobID: null, WorkRequestID: null }) : []));
    expect((await deleteAttachment(post({ AttachmentID: 5 }), ctx)).status).toBe(200);
    expect(ledger().record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "attachment.archive", subject: { id: 5, type: "attachment" } }));
  });

  it("rolls back when the ledger row cannot be written, so nothing is archived unrecorded", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/jobs/12/${UUID}.pdf`) : []));
    ledger().record.mockRejectedValueOnce(new Error("ledger down"));
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(500);
    expect(db.commitTransaction).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("rolls back when the archive write fails", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return row(`attachments/jobs/12/${UUID}.pdf`);
      if (ARCHIVE.test(sql)) throw new Error("fk");
      return [];
    });
    expect((await deleteAttachment(post({ AttachmentID: 5 }), ctx)).status).toBe(500);
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("answers an already archived file without writing or ledgering again", async () => {
    ledger().record.mockClear();
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/jobs/12/${UUID}.pdf`, { ArchivedAt: new Date() }) : []));
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(200);
    expect(sqlCalls().some((s: string) => ARCHIVE.test(s))).toBe(false);
    expect(ledger().record).not.toHaveBeenCalled();
  });

  it("restores an archived file for its uploader, ledgered as attachment.restore", async () => {
    ledger().record.mockClear();
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/jobs/12/${UUID}.pdf`, { ArchivedAt: new Date() }) : []));
    const res = await deleteAttachment(post({ AttachmentID: 5, restore: true }), ctx);
    expect(res.jsonBody).toEqual({ restored: 5 });
    expect(sqlCalls().some((s: string) => /UPDATE Attachments SET ArchivedAt = NULL, ArchivedBy = NULL WHERE Id = @Id AND ArchivedAt IS NOT NULL/.test(s))).toBe(true);
    expect(ledger().record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "attachment.restore", subject: { id: 12, type: "job" } }));
  });

  it("still refuses someone who is neither the uploader nor an admin", async () => {
    auth.rolesForRequest.mockResolvedValue(["facilities"]);
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/jobs/12/${UUID}.pdf`, { UploadedBy: "other" }) : []));
    expect((await deleteAttachment(post({ AttachmentID: 5 }), ctx)).status).toBe(403);
    expect(sqlCalls().some((s: string) => ARCHIVE.test(s))).toBe(false);
  });

  it("refuses a restore from someone who is neither the uploader nor an admin, and writes nothing", async () => {
    ledger().record.mockClear();
    auth.rolesForRequest.mockResolvedValue(["facilities"]);
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? row(`attachments/jobs/12/${UUID}.pdf`, { ArchivedAt: new Date(), UploadedBy: "other" }) : []));
    expect((await deleteAttachment(post({ AttachmentID: 5, restore: true }), ctx)).status).toBe(403);
    expect(sqlCalls().some((s: string) => /ArchivedAt = NULL/.test(s))).toBe(false);
    expect(ledger().record).not.toHaveBeenCalled();
  });

  it("leaves archived files out of the job and work-request lists", async () => {
    db.executeQuery.mockResolvedValue([]);
    await getAttachments(get({ jobId: "12" }), ctx);
    await getAttachments(get({ workRequestId: "99" }), ctx);
    const reads = sqlCalls().filter((s: string) => /FROM Attachments WHERE/.test(s));
    expect(reads).toHaveLength(2);
    for (const sql of reads) expect(sql).toContain("ArchivedAt IS NULL");
  });
});

describe("archived files stay out of the other reads (DL-6)", () => {
  it("leaves them out of the work-request attachment count, the director packet and the raise-a-job photo list", () => {
    const { WR_OVERLAY_JOIN } = require("../wr-overlay") as { WR_OVERLAY_JOIN: string };
    expect(WR_OVERLAY_JOIN).toContain("FROM Attachments WHERE ArchivedAt IS NULL GROUP BY");
    const fs = require("fs") as typeof import("fs");
    expect(fs.readFileSync(require("path").join(__dirname, "../pdf/job-packet-loader.ts"), "utf8")).toMatch(/a\.JobID = @JobID\s+AND a\.ArchivedAt IS NULL/);
    expect(fs.readFileSync(require("path").join(__dirname, "raiseJob.ts"), "utf8")).toContain("WHERE JobID = @JobID AND ArchivedAt IS NULL AND ContentType");
  });
});

describe("getAttachments", () => {
  it("signs genuine names and leaves a malformed legacy name unsigned instead of failing the list", async () => {
    db.executeQuery.mockResolvedValueOnce([
      { Id: 1, BlobName: `attachments/jobs/12/${UUID}.pdf`, MyBuildingsConfirmedAt: null },
      { Id: 2, BlobName: "emails/x/../../../key-photos/keys/a.jpg", MyBuildingsConfirmedAt: null },
    ]);
    const res = await getAttachments(get({ jobId: "12" }), ctx);
    expect(res.status).toBe(200);
    expect(res.jsonBody.attachments.map((a: { sasUrl: string | null }) => a.sasUrl)).toEqual([
      `https://sas/attachments/jobs/12/${UUID}.pdf`,
      null,
    ]);
    expect(blob.generateReadSasUrl).toHaveBeenCalledTimes(1);
  });
});

describe("getAttachments: includeArchived", () => {
  const live = { Id: 1, BlobName: `attachments/jobs/12/${UUID}.pdf`, MyBuildingsConfirmedAt: null };
  const gone = { Id: 2, BlobName: `attachments/jobs/12/${UUID}.png`, OriginalName: "plan.png", ArchivedAt: new Date("2026-12-10T01:00:00Z"), ArchivedBy: "Fay" };

  it("without the flag asks for no archived rows and answers as before", async () => {
    db.executeQuery.mockResolvedValueOnce([live]).mockResolvedValue([]);
    const res = await getAttachments(get({ jobId: "12" }), ctx);
    expect(res.jsonBody.archived).toBeUndefined();
    expect(sqlCalls().some((q) => q.includes("ArchivedAt IS NOT NULL"))).toBe(false);
    expect(Object.keys(res.jsonBody).sort()).toEqual(["attachments", "count"]);
  });

  it("with the flag adds the removed files, marked, with when and by whom, and no link", async () => {
    db.executeQuery.mockResolvedValueOnce([live]).mockResolvedValueOnce([]).mockResolvedValueOnce([gone]);
    const res = await getAttachments(get({ jobId: "12", includeArchived: "true" }), ctx);
    expect(res.jsonBody.attachments).toHaveLength(1);
    expect(res.jsonBody.archived).toEqual([expect.objectContaining({ Id: 2, Archived: true, ArchivedBy: "Fay", ArchivedAt: gone.ArchivedAt, sasUrl: null })]);
    expect(res.jsonBody.archived[0].BlobName).toBeUndefined();
  });

  it("serves a work request the same way", async () => {
    db.executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([gone]);
    const res = await getAttachments(get({ workRequestId: "9", includeArchived: "true" }), ctx);
    expect(res.jsonBody.archived).toHaveLength(1);
    expect(sqlCalls()[1]).toContain("WorkRequestID=@WorkRequestID AND ArchivedAt IS NOT NULL");
  });

  it("keeps the list's role check: a refused caller gets nothing and nothing is read", async () => {
    auth.requireRole.mockResolvedValueOnce({ status: 403, jsonBody: { error: "Forbidden" } });
    const res = await getAttachments(get({ jobId: "12", includeArchived: "true" }), ctx);
    expect(res.status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("attachToQuote (SEC-23)", () => {
  it("stamps AttachedBy from the verified token and ignores the body", async () => {
    db.executeQuery.mockResolvedValueOnce([{ Linked: 1 }]); // the file is on the quote's job (J9)
    const res = await attachToQuote(post({ QuoteID: 7, AttachmentID: 5, AttachedBy: "Mallory" }), ctx);
    expect(res.status).toBe(200);
    const params = db.executeQuery.mock.calls[0][2] as { name: string; value: unknown }[];
    expect(params.find((p) => p.name === "AttachedBy")?.value).toBe("Fay");
  });

  it("returns 401 when the token cannot be verified", async () => {
    auth.verifiedIdentityFromRequest.mockResolvedValueOnce(null);
    const res = await attachToQuote(post({ QuoteID: 7, AttachmentID: 5 }), ctx);
    expect(res.status).toBe(401);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("uploadAttachment by someone with only the baseline role (U3)", () => {
  const uploadAttachment = registered("uploadAttachment");
  const upload = (jobId: string, workRequestId?: string): HttpRequest => {
    const form = new FormData();
    form.set("file", new File([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])], "lobby.jpg", { type: "image/jpeg" }));
    form.set("jobId", jobId);
    if (workRequestId) form.set("workRequestId", workRequestId);
    return { headers: { get: () => null }, formData: async () => form, query: new URLSearchParams() } as unknown as HttpRequest;
  };

  it("is refused for a job someone else raised, and stores nothing", async () => {
    auth.rolesForRequest.mockResolvedValue(["user"]);
    auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "u@rp", name: "Una", oid: "oid-una" });
    db.executeQuery.mockResolvedValue([]);
    const res = await uploadAttachment(upload("12"), ctx);
    expect(res.status).toBe(403);
    expect(sqlCalls().some((sql) => /INSERT INTO Attachments/.test(sql))).toBe(false);
    expect(sqlCalls()[0]).toMatch(/CreatedById = @Oid/);
  });

  it("is refused for a work request, whatever its owner, and stores nothing", async () => {
    auth.rolesForRequest.mockResolvedValue(["user"]);
    auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "u@rp", name: "Una", oid: "oid-una" });
    const form = new FormData();
    form.set("file", new File([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])], "lobby.jpg", { type: "image/jpeg" }));
    form.set("workRequestId", "99");
    const res = await uploadAttachment({ headers: { get: () => null }, formData: async () => form, query: new URLSearchParams() } as unknown as HttpRequest, ctx);
    expect(res.status).toBe(403);
    expect(sqlCalls().some((sql) => /INSERT INTO Attachments/.test(sql))).toBe(false);
  });

  it("drops a work request id sent beside a job the baseline user raised, so nothing is pushed to myBuildings", async () => {
    auth.rolesForRequest.mockResolvedValue(["user"]);
    auth.verifiedIdentityFromRequest.mockResolvedValue({ email: "u@rp", name: "Una", oid: "oid-una" });
    (jest.requireMock("../blob-storage") as { uploadBlob: jest.Mock }).uploadBlob.mockResolvedValue({ blobName: "attachments/jobs/12/x.jpg" });
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/CreatedById = @Oid/.test(sql) ? [{ Hit: 1 }] : [{ Id: 1 }]));
    await uploadAttachment(upload("12", "99"), ctx);
    const insert = db.executeQuery.mock.calls.find((c: unknown[]) => /INSERT INTO Attachments/.test(String(c[1])));
    expect(insert).toBeDefined();
    expect((insert![2] as { name: string; value: unknown }[]).find((p) => p.name === "WorkRequestID")?.value).toBeNull();
  });

  it("does not look at ownership for facilities", async () => {
    auth.rolesForRequest.mockResolvedValue(["facilities"]);
    await uploadAttachment(upload("12"), ctx);
    expect(sqlCalls().some((sql) => /CreatedById = @Oid/.test(sql))).toBe(false);
  });
});

describe("money-record file links are closed to the baseline role", () => {
  const { rolesPassGate, forbiddenResponse } = jest.requireActual("../auth") as typeof import("../auth");
  const names = LINK_ROUTES;
  afterEach(() => auth.requireRole.mockResolvedValue(null));

  it.each(names)("%s: the baseline user gets 403 and nothing is read or written", async (name) => {
    auth.requireRole.mockImplementation(async (_r: unknown, allowed: string[]) => (rolesPassGate(["user"], allowed as never) ? null : forbiddenResponse("no")));
    const res = await LINK_HANDLERS.get(name)!(post({ QuoteID: 7, POID: 7, InvoiceID: 7, AttachmentID: 5, BlobName: EMAIL_BLOB, JobID: 12 }), ctx);
    expect(res.status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it.each(names)("%s: facilities still passes the gate", async (name) => {
    auth.requireRole.mockImplementation(async (_r: unknown, allowed: string[]) => (rolesPassGate(["facilities"], allowed as never) ? null : forbiddenResponse("no")));
    const res = await LINK_HANDLERS.get(name)!(post({}), ctx);
    expect(res.status).not.toBe(403);
  });
});
