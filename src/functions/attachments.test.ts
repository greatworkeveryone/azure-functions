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

describe("deleteAttachment only deletes blobs the row owns", () => {
  const row = (BlobName: string, UploadedBy = "caller-oid") => [{ BlobName, MyBuildingsConfirmedAt: null, UploadedBy, JobID: 12 }];

  it("deletes the blob of a file uploaded to the job", async () => {
    db.executeQuery.mockResolvedValueOnce(row(`attachments/jobs/12/${UUID}.pdf`));
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(200);
    expect(blob.deleteBlob).toHaveBeenCalledWith(`attachments/jobs/12/${UUID}.pdf`);
  });

  it.each([
    ["a claimed email attachment (the email owns it)", EMAIL_BLOB],
    ["an inspection photo copied to a raised job", `inspections/${UUID}.jpg`],
    ["a legacy traversal name", "emails/x/../../../key-photos/keys/a.jpg"],
  ])("keeps the blob for %s and removes only the row", async (_label, name) => {
    auth.rolesForRequest.mockResolvedValue(["admin"]);
    db.executeQuery.mockResolvedValueOnce(row(name, "someone-else"));
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(200);
    expect(blob.deleteBlob).not.toHaveBeenCalled();
    expect(sqlCalls().some((s: string) => /DELETE FROM Attachments/.test(s))).toBe(true);
  });
});

describe("deleteAttachment ordering and asset links", () => {
  const rowFor = [{ BlobName: `attachments/jobs/12/${UUID}.pdf`, MyBuildingsConfirmedAt: null, UploadedBy: "caller-oid", JobID: 12 }];

  it("409s and keeps the row and blob when the file is attached to an asset", async () => {
    auth.rolesForRequest.mockResolvedValue(["admin"]);
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return rowFor;
      if (sql.includes("dbo.AssetAttachments")) return [{ AssetId: 3 }];
      return [];
    });
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(409);
    expect(sqlCalls().some((s: string) => /DELETE FROM Attachments/.test(s))).toBe(false);
    expect(blob.deleteBlob).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalled();
  });

  it("deletes the row and commits before touching the blob", async () => {
    const order: string[] = [];
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return rowFor;
      if (sql.startsWith("DELETE FROM Attachments")) order.push("row");
      return [];
    });
    db.commitTransaction.mockImplementationOnce(async () => { order.push("commit"); });
    blob.deleteBlob.mockImplementationOnce(async () => { order.push("blob"); });
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(200);
    expect(order).toEqual(["row", "commit", "blob"]);
  });

  it("ledgers the delete against the job before the commit", async () => {
    const ledger = require("../ledger") as { record: jest.Mock };
    ledger.record.mockClear();
    const order: string[] = [];
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return [{ ...rowFor[0], OriginalName: "quote.pdf" }];
      return [];
    });
    ledger.record.mockImplementationOnce(async () => { order.push("ledger"); });
    db.commitTransaction.mockImplementationOnce(async () => { order.push("commit"); });
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(200);
    expect(order).toEqual(["ledger", "commit"]);
    expect(ledger.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "attachment.delete",
      before: expect.objectContaining({ attachmentId: 5, fileName: "quote.pdf" }),
      subject: { id: 12, type: "job" },
    }));
  });

  it("rolls back and keeps the blob when the row delete fails", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => {
      if (sql.includes("FROM Attachments a")) return rowFor;
      if (sql.startsWith("DELETE FROM Attachments")) throw new Error("fk");
      return [];
    });
    const res = await deleteAttachment(post({ AttachmentID: 5 }), ctx);
    expect(res.status).toBe(500);
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(blob.deleteBlob).not.toHaveBeenCalled();
  });

  it("still succeeds when the blob delete fails after the commit", async () => {
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (sql.includes("FROM Attachments a") ? rowFor : []));
    blob.deleteBlob.mockRejectedValueOnce(new Error("gone"));
    expect((await deleteAttachment(post({ AttachmentID: 5 }), ctx)).status).toBe(200);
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
