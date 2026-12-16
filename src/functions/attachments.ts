// ─────────────────────────────────────────────────────────────────────────────
// Attachment handlers: upload + list.
//
// Upload flow: client → Azure Function (multipart) → blob storage → generate
// SAS URL → POST to myBuildings uploadAttachment → record row in SQL.
//
// List flow: returns rows from SQL with a freshly-minted read SAS URL so the
// frontend can display/preview without us exposing blobs publicly.
// ─────────────────────────────────────────────────────────────────────────────

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { beginTransaction, closeConnection, commitTransaction, createRequestConnection, executeQuery, rollbackTransaction } from "../db";
import { AppRole, extractToken, oidFromToken, requireRole, rolesForRequest, verifiedIdentityFromRequest, errorResponse, unauthorizedResponse, forbiddenResponse } from "../auth";
import { generateReadSasUrl, uploadBlob } from "../blob-storage";
import { ATTACHMENT_SHAPE, EMAIL_ATTACHMENT_SHAPE, isBlobName, WR_ATTACHMENTS_SHAPES } from "../blob-names";
import { uploadAttachment } from "../mybuildings-client";
import { bytesMatchMediaType, isAllowedContentType, MAX_SIZE_BYTES, normaliseMediaType } from "../upload-constants";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { jobScope } from "../ledger/moneyDecisions";
import { leaseDocumentRefusal, tenancyOfDocument } from "../tenancy-records";
import { emailScreeningRefusalForBlob } from "../emailScreening/gate";
import { DECISION_FILE_REFUSAL, requestsAboutAttachment } from "../jobDecisions/store";
import {
  detachRefusal,
  isMoneyLinkTable,
  linkedFileRefusal,
  moneyLinksOf,
  moneyLinksOfJob,
  readDetachTarget,
} from "../money-record-files";
import { assertMayLeave, NOT_A_RECORD, readIsTest, TestDataEgressError, type EgressSubject } from "../test-data";

// A stored name that is not a minted wr-attachments name (a legacy row, or
// one claimed before SEC-01 was fixed) gets no link rather than failing the list.
function readSasOrNull(blobName: unknown): string | null {
  return isBlobName(blobName, WR_ATTACHMENTS_SHAPES) ? generateReadSasUrl(blobName) : null;
}

// Explicit column list — mirrors JOB_COLUMNS pattern in jobs.ts.
// BlobName is included because callers use it to mint a read SAS URL
// (see `generateReadSasUrl(r.BlobName)` in the response mapping).
// MyBuildingsConfirmedAt is included for the same SAS-vs-archived
// decision in the response mapping (legacy — see the note on getAttachments).
const ATTACHMENT_COLUMNS = `
  Id, WorkRequestID, JobID, JobCode,
  BlobName, OriginalName, Extension, ContentType, SizeBytes,
  UploadedBy, UploadedAt,
  MyBuildingsConfirmedAt,
  Comment
`;

// ── POST /api/uploadAttachment (multipart/form-data) ─────────────────────────
// Accepts either `jobId` (preferred — new attachments belong to a Job) or
// `workRequestId` (legacy intake path: the WR has not been promoted to a
// Job yet, so we land with JobID NULL and let upsertJob claim the row when
// the Job is created). At least one is required.

async function handleUploadAttachment(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.USER, AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  // UploadedBy is an audit column — derive from the verified token, never the body.
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`uploadAttachment:${callerOid}`, { limit: 30, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const form = await request.formData();
    const file = form.get("file") as unknown as File | null;
    const jobIdRaw = form.get("jobId");
    const workRequestIdRaw = form.get("workRequestId");
    const jobCode = form.get("jobCode")?.toString() ?? null;

    if (!file || typeof (file as any).arrayBuffer !== "function") {
      return { status: 400, jsonBody: { error: "Missing 'file' field in multipart body" } };
    }
    if (!jobIdRaw && !workRequestIdRaw) {
      return { status: 400, jsonBody: { error: "Missing 'jobId' or 'workRequestId' field" } };
    }

    const jobId = jobIdRaw ? parseInt(jobIdRaw.toString(), 10) : null;
    let workRequestId = workRequestIdRaw ? parseInt(workRequestIdRaw.toString(), 10) : null;
    if (jobId !== null && !Number.isFinite(jobId)) {
      return { status: 400, jsonBody: { error: "'jobId' must be a number" } };
    }
    if (workRequestId !== null && !Number.isFinite(workRequestId)) {
      return { status: 400, jsonBody: { error: "'workRequestId' must be a number" } };
    }

    const contentType = normaliseMediaType((file as any).type || "") || "application/octet-stream"; // stored form, never the raw header
    if (!isAllowedContentType(contentType)) {
      return { status: 415, jsonBody: { error: `File type '${contentType}' is not allowed` } };
    }

    const size = (file as any).size as number;
    if (size > MAX_SIZE_BYTES) {
      return { status: 413, jsonBody: { error: `File exceeds ${MAX_SIZE_BYTES / 1024 / 1024} MB limit` } };
    }

    const originalName = (file as any).name as string;
    const buffer = Buffer.from(await (file as any).arrayBuffer());
    if (!bytesMatchMediaType(contentType, buffer)) {
      return { status: 415, jsonBody: { error: "File contents do not match its declared type" } };
    }

    // D9: what the file is about, read before anything is stored or sent. A
    // test job's file stays in Floorplan; a work request with no job yet is not
    // a flagged record.
    connection = await createRequestConnection(token);
    // A baseline-role member of staff (anyone can raise a job: U3) adds files only to a job they raised.
    // Every other role keeps the reach it had.
    if ((await rolesForRequest(request)).every((role) => role === AppRole.USER)) {
      // A work request is not theirs to add to: a job they raised is the only target.
      if (jobId === null) return forbiddenResponse("You can add files only to jobs you raised.");
      workRequestId = null; // and never linked to, or pushed to myBuildings for, a work request
      const own = await executeQuery(connection, "SELECT 1 AS Hit FROM dbo.Jobs WHERE JobID = @JobID AND CreatedById = @Oid", [
        { name: "JobID", type: TYPES.Int, value: jobId },
        { name: "Oid", type: TYPES.NVarChar, value: callerOid },
      ]);
      if (own.length === 0) return forbiddenResponse("You can add files only to jobs you raised.");
    }
    const egress: EgressSubject = jobId !== null ? { isTest: await readIsTest(connection, "job", jobId) } : NOT_A_RECORD;

    // Blob path uses the strongest scope we have: prefer job-scoped, fall back
    // to wr-scoped for legacy intake. Path is purely organisational — the row
    // is what actually anchors the file to a Job/WR. Prefix shape is
    // `attachments/{parentType}/{parentId}/...` so downstream code can reject
    // attempts to reference blobs outside the expected parent scope.
    const keyPrefix = jobId !== null
      ? `attachments/jobs/${jobId}`
      : `attachments/workRequests/${workRequestId}`;
    const scopeLabel =
      jobId !== null ? `Job ${jobId}` : `WR ${workRequestId}`;
    context.log(`Uploading ${originalName} (${contentType}, ${size} bytes) for ${scopeLabel}`);
    const { blobName } = await uploadBlob(buffer, originalName, contentType, keyPrefix);
    const sasUrl = generateReadSasUrl(blobName);

    // Push to myBuildings only when there's a WR to push it to. Job-scoped
    // uploads with no WR stay local.
    const extension = originalName.includes(".") ? originalName.split(".").pop() ?? "" : "";
    let myBuildings: string | null = null;
    if (workRequestId !== null) {
      try {
        assertMayLeave("mybuildings", egress);
        await uploadAttachment(egress, {
          Attachment_Extension: extension,
          Attachment_Name: originalName,
          Attachment_URL: sasUrl,
          JobCode: jobCode ?? undefined,
          WorkRequestID: workRequestId,
        });
      } catch (err) {
        if (!(err instanceof TestDataEgressError)) throw err;
        myBuildings = err.message;
        context.log(`uploadAttachment: ${err.message} — ${originalName} kept in Floorplan only`);
      }
    }

    // Record locally
    const inserted = await executeQuery(
      connection,
      `INSERT INTO Attachments (JobID, WorkRequestID, JobCode, BlobName, OriginalName, Extension, ContentType, SizeBytes, UploadedBy)
       OUTPUT INSERTED.*
       VALUES (@JobID, @WorkRequestID, @JobCode, @BlobName, @OriginalName, @Extension, @ContentType, @SizeBytes, @UploadedBy)`,
      [
        { name: "JobID", type: TYPES.Int, value: jobId },
        { name: "WorkRequestID", type: TYPES.Int, value: workRequestId },
        { name: "JobCode", type: TYPES.NVarChar, value: jobCode },
        { name: "BlobName", type: TYPES.NVarChar, value: blobName },
        { name: "OriginalName", type: TYPES.NVarChar, value: originalName },
        { name: "Extension", type: TYPES.NVarChar, value: extension },
        { name: "ContentType", type: TYPES.NVarChar, value: contentType },
        { name: "SizeBytes", type: TYPES.BigInt, value: size },
        { name: "UploadedBy", type: TYPES.NVarChar, value: callerOid },
      ],
    );

    const row = inserted[0];
    return {
      status: 200,
      jsonBody: {
        attachment: { ...row, sasUrl },
        ...(myBuildings ? { myBuildings } : {}),
      },
    };
  } catch (error: any) {
    context.error("uploadAttachment failed:", error.message);
    return errorResponse("Upload failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getAttachments?jobId=X | ?workRequestId=X ───────────────────────
// Pass `jobId` (preferred) for the job-scoped list, or `workRequestId` for
// the legacy WR-scoped view (used by the WR detail surfaces during cutover).
// `includeArchived=true` adds `archived`: the files removed from that job or request (ArchivedAt / ArchivedBy),
// newest removal first, each marked `Archived: true`, with no read link. The same role check applies, and
// without the flag the answer is exactly as before.

async function handleGetAttachments(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  const callerOid = oidFromToken(token) ?? "unknown";
  const rl = checkRateLimit(`getAttachments:${callerOid}`, { limit: 30, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  const jobIdRaw = request.query.get("jobId");
  const workRequestIdRaw = request.query.get("workRequestId");
  if (!jobIdRaw && !workRequestIdRaw) {
    return { status: 400, jsonBody: { error: "jobId or workRequestId is required" } };
  }
  const jobId = jobIdRaw ? parseInt(jobIdRaw, 10) : null;
  const workRequestId = workRequestIdRaw ? parseInt(workRequestIdRaw, 10) : null;
  if (jobId !== null && !Number.isFinite(jobId)) {
    return { status: 400, jsonBody: { error: "jobId must be a number" } };
  }
  if (workRequestId !== null && !Number.isFinite(workRequestId)) {
    return { status: 400, jsonBody: { error: "workRequestId must be a number" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = jobId !== null
      ? await executeQuery(
          connection,
          `SELECT ${ATTACHMENT_COLUMNS} FROM Attachments WHERE JobID=@JobID AND ArchivedAt IS NULL ORDER BY UploadedAt DESC`,
          [{ name: "JobID", type: TYPES.Int, value: jobId }],
        )
      : await executeQuery(
          connection,
          `SELECT ${ATTACHMENT_COLUMNS} FROM Attachments WHERE WorkRequestID=@WorkRequestID AND ArchivedAt IS NULL ORDER BY UploadedAt DESC`,
          [{ name: "WorkRequestID", type: TYPES.Int, value: workRequestId }],
        );

    // Mint a fresh read SAS for rows whose blob still exists. Rows stamped with
    // MyBuildingsConfirmedAt had their blob deleted by the old cleanupAttachments
    // timer (removed Oct 2026 — it reaped files that never went to myBuildings).
    // Nothing sets the column any more; the null-SAS guard stays so those legacy
    // rows show as archived instead of handing out a 404 link.
    // LinkedTo: the quotes, POs and invoices a file backs (D5), so the screen
    // can say why its delete is refused before anyone clicks.
    const linkedTo = jobId !== null ? await moneyLinksOfJob(connection, jobId) : new Map<number, string[]>();
    const attachments = rows.map((r: any) => ({
      ...r,
      LinkedTo: linkedTo.get(r.Id) ?? [],
      sasUrl: r.MyBuildingsConfirmedAt ? null : readSasOrNull(r.BlobName),
    }));

    if (request.query.get("includeArchived") === "true") {
      const removed = jobId !== null
        ? await executeQuery(
            connection,
            `SELECT ${ATTACHMENT_COLUMNS}, ArchivedAt, ArchivedBy FROM Attachments WHERE JobID=@JobID AND ArchivedAt IS NOT NULL ORDER BY ArchivedAt DESC`,
            [{ name: "JobID", type: TYPES.Int, value: jobId }],
          )
        : await executeQuery(
            connection,
            `SELECT ${ATTACHMENT_COLUMNS}, ArchivedAt, ArchivedBy FROM Attachments WHERE WorkRequestID=@WorkRequestID AND ArchivedAt IS NOT NULL ORDER BY ArchivedAt DESC`,
            [{ name: "WorkRequestID", type: TYPES.Int, value: workRequestId }],
          );
      const archived = removed.map((r: any) => ({ ...r, Archived: true, BlobName: undefined, sasUrl: null }));
      return { status: 200, jsonBody: { archived, attachments, count: attachments.length } };
    }

    return { status: 200, jsonBody: { attachments, count: attachments.length } };
  } catch (error: any) {
    context.error("getAttachments failed:", error.message);
    return errorResponse("Fetch failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── Join-table helpers (PurchaseOrderAttachments / QuoteAttachments / JobInvoiceAttachments)
// One pair of endpoints per parent. Idempotent attach (NOT EXISTS guard) so
// the FE can call without first checking; detach refuses a record that has
// been approved, paid, sent or marked in MYOB, and is ledgered (D5).
//
// A file links to a parent only when it is on the parent's job
// (Attachments.JobID = parent.JobID; a NULL JobID matches nothing), and the
// list applies the same rule. Files with no job, such as tenancy leases and
// key signatures, have their own narrower read routes; without this, linking
// one to any PO, quote or invoice exposed its read link to every role that can
// list that parent's files (J9 review).

interface JoinSpec {
  table: string;
  /** The parent's own table; its key column is `parentColumn` and it has a JobID. */
  parentTable: string;
  parentColumn: string;
  parentParam: string;
}

const PO_JOIN: JoinSpec = {
  parentColumn: "PurchaseOrderID",
  parentParam: "PurchaseOrderID",
  parentTable: "PurchaseOrders",
  table: "PurchaseOrderAttachments",
};
const QUOTE_JOIN: JoinSpec = {
  parentColumn: "QuoteID",
  parentParam: "QuoteID",
  parentTable: "Quotes",
  table: "QuoteAttachments",
};
// Migration 134 (J9). The frontend sends InvoiceID in the body and invoiceId
// as the list query param (src/lib/attachments.ts).
const INVOICE_JOIN: JoinSpec = {
  parentColumn: "JobInvoiceID",
  parentParam: "InvoiceID",
  parentTable: "JobInvoices",
  table: "JobInvoiceAttachments",
};

const NOT_ON_THIS_JOB = "That file isn't on this job.";

async function attachToParent(
  request: HttpRequest,
  context: InvocationContext,
  spec: JoinSpec,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  // AttachedBy is an audit column stamped from the verified token (SEC-23, J9);
  // a body AttachedBy is ignored.
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as any;
    const parentId = body?.[spec.parentParam];
    const attachmentId = body?.AttachmentID;
    if (typeof parentId !== "number" || typeof attachmentId !== "number") {
      return {
        status: 400,
        jsonBody: { error: `${spec.parentParam} (number) and AttachmentID (number) required` },
      };
    }

    connection = await createRequestConnection(token);
    // The link is written by one statement whose own WHERE carries the job
    // match and the not-yet-linked check, so it is atomic: a file that isn't
    // on the parent's job (or has no job) writes nothing. The SELECT after it
    // answers whether the file is on the job, which is also true when the
    // link already existed (attach is idempotent).
    /* eslint-disable local/no-sql-interpolation -- spec is always PO_JOIN, QUOTE_JOIN or INVOICE_JOIN (compile-time JoinSpec consts bound at app.http registration), not user input. */
    const result = await executeQuery(
      connection,
      `INSERT INTO ${spec.table} (${spec.parentColumn}, AttachmentID, AttachedBy)
       SELECT @ParentID, @AttachmentID, @AttachedBy
        WHERE EXISTS (
                SELECT 1
                  FROM Attachments a
                  JOIN ${spec.parentTable} p ON p.${spec.parentColumn} = @ParentID
                 WHERE a.Id = @AttachmentID AND a.JobID = p.JobID
              )
          AND NOT EXISTS (
                SELECT 1 FROM ${spec.table}
                 WHERE ${spec.parentColumn} = @ParentID AND AttachmentID = @AttachmentID
              );
       SELECT CAST(CASE WHEN EXISTS (
                SELECT 1
                  FROM Attachments a
                  JOIN ${spec.parentTable} p ON p.${spec.parentColumn} = @ParentID
                 WHERE a.Id = @AttachmentID AND a.JobID = p.JobID
              ) THEN 1 ELSE 0 END AS BIT) AS Linked;`,
      [
        { name: "ParentID", type: TYPES.Int, value: parentId },
        { name: "AttachmentID", type: TYPES.Int, value: attachmentId },
        { name: "AttachedBy", type: TYPES.NVarChar, value: identity.name },
      ],
    );
    /* eslint-enable local/no-sql-interpolation */
    const linked = result[0]?.Linked;
    if (!(linked === true || linked === 1)) {
      return { status: 422, jsonBody: { error: NOT_ON_THIS_JOB } };
    }
    return { status: 200, jsonBody: { ok: true } };
  } catch (error: any) {
    context.error(`attach (${spec.table}) failed:`, error.message);
    return errorResponse("Attach failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

async function detachFromParent(
  request: HttpRequest,
  context: InvocationContext,
  spec: JoinSpec,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  let connection;
  try {
    const body = (await request.json()) as any;
    const parentId = body?.[spec.parentParam];
    const attachmentId = body?.AttachmentID;
    if (typeof parentId !== "number" || typeof attachmentId !== "number") {
      return {
        status: 400,
        jsonBody: { error: `${spec.parentParam} (number) and AttachmentID (number) required` },
      };
    }
    // Every join table backs a money record and must declare when its files
    // are fixed (src/money-record-files.ts).
    if (!isMoneyLinkTable(spec.table)) throw new Error(`detach: no money-record rule for ${spec.table}`);

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    // D5: read the record's state and lock the link in one statement, refuse
    // a record someone has relied on, and ledger every detach that goes ahead,
    // all in one transaction.
    await beginTransaction(connection);
    try {
      const target = await readDetachTarget(connection, spec.table, parentId, attachmentId);
      if (!target || !target.linked) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "That file isn't attached there" } };
      }
      if (target.lockedBecause) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 422, jsonBody: { error: detachRefusal(target, parentId) } };
      }

      /* eslint-disable local/no-sql-interpolation -- spec is always PO_JOIN, QUOTE_JOIN or INVOICE_JOIN (compile-time JoinSpec consts bound at app.http registration), not user input. */
      await executeQuery(
        connection,
        `DELETE FROM ${spec.table}
          WHERE ${spec.parentColumn} = @ParentID AND AttachmentID = @AttachmentID`,
        [
          { name: "ParentID", type: TYPES.Int, value: parentId },
          { name: "AttachmentID", type: TYPES.Int, value: attachmentId },
        ],
      );
      /* eslint-enable local/no-sql-interpolation */

      const scope = await jobScope(connection, target.jobId);
      await record(connection, {
        action: "attachment.detach",
        actor,
        before: { attachmentId, fileName: target.fileName },
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id: parentId, type: target.subject },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
    return { status: 200, jsonBody: { ok: true } };
  } catch (error: any) {
    context.error(`detach (${spec.table}) failed:`, error.message);
    return errorResponse("Detach failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

async function listParentAttachments(
  request: HttpRequest,
  context: InvocationContext,
  spec: JoinSpec,
  queryParam: string,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  const callerOid = oidFromToken(token) ?? "unknown";
  const rl = checkRateLimit(`listParentAttachments:${callerOid}`, { limit: 30, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  const raw = request.query.get(queryParam);
  if (!raw) {
    return { status: 400, jsonBody: { error: `${queryParam} is required` } };
  }
  const parentId = parseInt(raw, 10);
  if (!Number.isFinite(parentId)) {
    return { status: 400, jsonBody: { error: `${queryParam} must be a number` } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    /* eslint-disable local/no-sql-interpolation -- spec is always PO_JOIN, QUOTE_JOIN or INVOICE_JOIN (compile-time JoinSpec consts bound at app.http registration), not user input. */
    const rows = await executeQuery(
      connection,
      `SELECT a.*
         FROM ${spec.table} j
         JOIN Attachments a ON a.Id = j.AttachmentID
         JOIN ${spec.parentTable} p ON p.${spec.parentColumn} = j.${spec.parentColumn}
        WHERE j.${spec.parentColumn} = @ParentID
          AND a.JobID = p.JobID
        ORDER BY j.AttachedAt DESC`,
      [{ name: "ParentID", type: TYPES.Int, value: parentId }],
    );
    /* eslint-enable local/no-sql-interpolation */
    const attachments = rows.map((r: any) => ({
      ...r,
      sasUrl: r.MyBuildingsConfirmedAt ? null : readSasOrNull(r.BlobName),
    }));
    return { status: 200, jsonBody: { attachments, count: attachments.length } };
  } catch (error: any) {
    context.error(`list (${spec.table}) failed:`, error.message);
    return errorResponse("Fetch failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/deleteAttachment ──────────────────────────────────────────────
// Body: { AttachmentID, restore? }. Removes a file from its job or work request, for its
// uploader or an admin, and only while no quote, PO or invoice links it (D5): a linked file
// answers 422 naming the records. Nothing is destroyed (database-safety rule 1): the row is
// archived (ArchivedAt / ArchivedBy, migration 135), the blob stays in storage, and the
// removal is ledgered as attachment.archive on the job, or on the work request when the
// file has no job. Lists, packets and counts leave archived rows out. `restore: true`
// puts it back (same gate; ledgered as attachment.restore). A file on neither a job nor a work request is
// ledgered against the attachment itself. The route keeps its old name
// so the roles that may call it do not change.

async function handleDeleteAttachment(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.USER, AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`deleteAttachment:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const attachmentId = body?.AttachmentID;
    if (typeof attachmentId !== "number") {
      return { status: 400, jsonBody: { error: "AttachmentID (number) required" } };
    }

    connection = await createRequestConnection(token);
    // Pull UploadedBy alongside the blob name + parent IDs so we can enforce
    // per-row ownership (IDOR). The JOIN against parent tables is informational —
    // the comparison rule is admin OR UploadedBy === callerOid. The parent owner
    // OID is not currently a reliable column on every parent table (display name
    // strings dominate), so we don't gate on it.
    const rows = await executeQuery(
      connection,
      `SELECT a.BlobName, a.UploadedBy, a.OriginalName, a.ArchivedAt,
              a.JobID, a.WorkRequestID,
              j.CreatedBy AS JobCreatedBy
         FROM Attachments a
         LEFT JOIN Jobs j ON j.JobID = a.JobID
        WHERE a.Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: attachmentId }],
    );
    if (rows.length === 0) {
      return { status: 404, jsonBody: { error: "Attachment not found" } };
    }
    const blobName = rows[0].BlobName as string;
    const wasArchived = rows[0].ArchivedAt != null;
    const restore = body?.restore === true;
    const uploadedBy = rows[0].UploadedBy as string | null;
    const jobId = typeof rows[0].JobID === "number" ? (rows[0].JobID as number) : null;
    const workRequestId = typeof rows[0].WorkRequestID === "number" ? (rows[0].WorkRequestID as number) : null;
    const fileName = typeof rows[0].OriginalName === "string" ? (rows[0].OriginalName as string) : null;

    const callerRoles = await rolesForRequest(request);
    const isAdmin = callerRoles.includes(AppRole.ADMIN);
    const isOwner = uploadedBy != null && uploadedBy === callerOid;
    if (!isAdmin && !isOwner) {
      return forbiddenResponse("Only the uploader or an admin can remove this attachment.");
    }

    // A file that backs a quote, PO or invoice is relied on (D5): it stays with them.
    const links = await moneyLinksOf(connection, attachmentId);
    if (links.length > 0) {
      return { status: 422, jsonBody: { error: linkedFileRefusal(links) } };
    }
    // A lease document has its own archive and ledger code (D4, DL-19).
    const tenancy = await tenancyOfDocument(connection, attachmentId);
    if (tenancy) {
      return { status: 422, jsonBody: { error: leaseDocumentRefusal(tenancy) } };
    }
    // The file a decision request is about stays with it (jobs plan A1).
    if ((await requestsAboutAttachment(connection, attachmentId)).length > 0) {
      return { status: 422, jsonBody: { error: DECISION_FILE_REFUSAL } };
    }

    // Already in the state asked for: nothing to write, nothing to ledger.
    if (wasArchived !== restore) {
      return { status: 200, jsonBody: restore ? { restored: attachmentId } : { archived: attachmentId } };
    }

    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    // One transaction: a file linked to an asset is refused (the link would point at a hidden file),
    // the range lock stops a link landing mid-archive, and the ledger row commits with the change.
    await beginTransaction(connection);
    try {
      const assetLinks = await executeQuery(
        connection,
        "SELECT TOP 1 AssetId FROM dbo.AssetAttachments WITH (UPDLOCK, HOLDLOCK) WHERE AttachmentID = @Id",
        [{ name: "Id", type: TYPES.Int, value: attachmentId }],
      );
      if (assetLinks.length > 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 409, jsonBody: { error: "This file is attached to an asset. Detach it from the asset before removing it." } };
      }
      await executeQuery(
        connection,
        restore
          ? "UPDATE Attachments SET ArchivedAt = NULL, ArchivedBy = NULL WHERE Id = @Id AND ArchivedAt IS NOT NULL"
          : "UPDATE Attachments SET ArchivedAt = SYSUTCDATETIME(), ArchivedBy = @By WHERE Id = @Id AND ArchivedAt IS NULL",
        [
          { name: "Id", type: TYPES.Int, value: attachmentId },
          ...(restore ? [] : [{ name: "By", type: TYPES.NVarChar, value: identity.name }]),
        ],
      );
      const snapshot = { attachmentId, blobName, fileName: fileName ?? null };
      const entry = { action: restore ? "attachment.restore" : "attachment.archive", actor } as const;
      if (jobId !== null) {
        const scope = await jobScope(connection, jobId);
        await record(connection, { ...entry, [restore ? "after" : "before"]: snapshot, buildingId: scope.buildingId, jobId: scope.jobId, subject: { id: jobId, type: "job" } });
      } else if (workRequestId !== null) {
        await record(connection, { ...entry, [restore ? "after" : "before"]: snapshot, subject: { id: workRequestId, type: "work_request" } });
      } else {
        // A file on neither a job nor a work request: the file itself is the subject, so the removal is still recorded.
        await record(connection, { ...entry, [restore ? "after" : "before"]: snapshot, subject: { id: attachmentId, type: "attachment" } });
      }
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    return { status: 200, jsonBody: restore ? { restored: attachmentId } : { archived: attachmentId } };
  } catch (error: any) {
    context.error("deleteAttachment failed:", error.message);
    return errorResponse("Remove failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/claimEmailAttachment ───────────────────────────────────────────
// Body: { BlobName, FileName, JobID, ClaimedBy? }
// The blob is already in Azure Storage (it arrived with the email). This
// endpoint simply registers it in the Attachments table so it appears in the
// job's attachment list without uploading anything.

async function handleClaimEmailAttachment(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`claimEmailAttachment:${callerOid}`, { limit: 30, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { BlobName, FileName, JobID } = body ?? {};
    if (!BlobName || typeof BlobName !== "string") {
      return { status: 400, jsonBody: { error: "BlobName (string) required" } };
    }
    // Only a blob the mail sync minted (email-attachments/<messageId>/<uuid>[.ext],
    // anchored at both ends) can be claimed — never an arbitrary or traversal path.
    if (!isBlobName(BlobName, EMAIL_ATTACHMENT_SHAPE)) {
      return { status: 400, jsonBody: { error: "Invalid attachment reference" } };
    }
    if (!JobID || typeof JobID !== "number") {
      return { status: 400, jsonBody: { error: "JobID (number) required" } };
    }

    // TODO: cross-check the email referenced by the blob path belongs to a job
    // the caller can write to (per-job ownership). For now the role gate above
    // plus the server-generated blob-prefix check are the enforced controls.

    const extension = typeof FileName === "string" && FileName.includes(".")
      ? FileName.split(".").pop() ?? null
      : null;
    const sasUrl = generateReadSasUrl(BlobName);

    connection = await createRequestConnection(token);
    // A dangerous email's files are not copied onto a job unless a manager has overridden it (same gate as the promote routes).
    const screened = await emailScreeningRefusalForBlob(connection, BlobName, (message) => context.error(message));
    if (screened) return { status: screened.status, jsonBody: screened.body };
    const inserted = await executeQuery(
      connection,
      `INSERT INTO Attachments (JobID, BlobName, OriginalName, Extension, UploadedBy)
       OUTPUT INSERTED.*
       VALUES (@JobID, @BlobName, @OriginalName, @Extension, @UploadedBy)`,
      [
        { name: "JobID", type: TYPES.Int, value: JobID },
        { name: "BlobName", type: TYPES.NVarChar, value: BlobName },
        { name: "OriginalName", type: TYPES.NVarChar, value: FileName ?? BlobName },
        { name: "Extension", type: TYPES.NVarChar, value: extension },
        { name: "UploadedBy", type: TYPES.NVarChar, value: callerOid },
      ],
    );

    return { status: 200, jsonBody: { attachment: { ...inserted[0], sasUrl } } };
  } catch (error: any) {
    context.error("claimEmailAttachment failed:", error.message);
    return errorResponse("Claim failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/updateAttachmentComment ────────────────────────────────────────
// Body: { AttachmentID, Comment }. Saves (or clears) the free-text comment on
// an attachment row. Returns the updated attachment with a fresh SAS URL.

async function handleUpdateAttachmentComment(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.USER, AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.DIRECTOR]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`updateAttachmentComment:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { AttachmentID, Comment } = body ?? {};
    if (typeof AttachmentID !== "number") {
      return { status: 400, jsonBody: { error: "AttachmentID (number) required" } };
    }

    connection = await createRequestConnection(token);
    // Per-row ownership: only the uploader or an admin can edit the comment.
    // Parent-table JOIN is informational; gating uses UploadedBy.
    const ownership = await executeQuery(
      connection,
      `SELECT a.UploadedBy, a.JobID, j.CreatedBy AS JobCreatedBy
         FROM Attachments a
         LEFT JOIN Jobs j ON j.JobID = a.JobID
        WHERE a.Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: AttachmentID }],
    );
    if (ownership.length === 0) {
      return { status: 404, jsonBody: { error: "Attachment not found" } };
    }
    const uploadedBy = ownership[0].UploadedBy as string | null;
    const callerRoles = await rolesForRequest(request);
    const isAdmin = callerRoles.includes(AppRole.ADMIN);
    const isOwner = uploadedBy != null && uploadedBy === callerOid;
    if (!isAdmin && !isOwner) {
      return forbiddenResponse("Only the uploader or an admin can edit this attachment's comment.");
    }

    await executeQuery(
      connection,
      "UPDATE Attachments SET Comment = @Comment WHERE Id = @Id",
      [
        { name: "Id", type: TYPES.Int, value: AttachmentID },
        { name: "Comment", type: TYPES.NVarChar, value: typeof Comment === "string" ? Comment : null },
      ],
    );

    const rows = await executeQuery(
      connection,
      `SELECT ${ATTACHMENT_COLUMNS} FROM Attachments WHERE Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: AttachmentID }],
    );
    if (rows.length === 0) {
      return { status: 404, jsonBody: { error: "Attachment not found" } };
    }
    const r = rows[0] as any;
    return {
      status: 200,
      jsonBody: {
        attachment: {
          ...r,
          sasUrl: r.MyBuildingsConfirmedAt ? null : readSasOrNull(r.BlobName),
        },
      },
    };
  } catch (error: any) {
    context.error("updateAttachmentComment failed:", error.message);
    return errorResponse("Failed to update comment", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("claimEmailAttachment", { methods: ["POST"], authLevel: "anonymous", handler: handleClaimEmailAttachment });
app.http("uploadAttachment", { methods: ["POST"], authLevel: "anonymous", handler: handleUploadAttachment });
app.http("getAttachments", { methods: ["GET"], authLevel: "anonymous", handler: handleGetAttachments });
app.http("deleteAttachment", { methods: ["POST"], authLevel: "anonymous", handler: handleDeleteAttachment });
app.http("updateAttachmentComment", { methods: ["POST"], authLevel: "anonymous", handler: handleUpdateAttachmentComment });

app.http("attachToPurchaseOrder", {
  authLevel: "anonymous",
  handler: (req, ctx) => attachToParent(req, ctx, PO_JOIN),
  methods: ["POST"],
});
app.http("detachFromPurchaseOrder", {
  authLevel: "anonymous",
  handler: (req, ctx) => detachFromParent(req, ctx, PO_JOIN),
  methods: ["POST"],
});
app.http("getPurchaseOrderAttachments", {
  authLevel: "anonymous",
  handler: (req, ctx) => listParentAttachments(req, ctx, PO_JOIN, "purchaseOrderId"),
  methods: ["GET"],
});

app.http("attachToQuote", {
  authLevel: "anonymous",
  handler: (req, ctx) => attachToParent(req, ctx, QUOTE_JOIN),
  methods: ["POST"],
});
app.http("detachFromQuote", {
  authLevel: "anonymous",
  handler: (req, ctx) => detachFromParent(req, ctx, QUOTE_JOIN),
  methods: ["POST"],
});
app.http("getQuoteAttachments", {
  authLevel: "anonymous",
  handler: (req, ctx) => listParentAttachments(req, ctx, QUOTE_JOIN, "quoteId"),
  methods: ["GET"],
});

app.http("attachToInvoice", {
  authLevel: "anonymous",
  handler: (req, ctx) => attachToParent(req, ctx, INVOICE_JOIN),
  methods: ["POST"],
});
app.http("detachFromInvoice", {
  authLevel: "anonymous",
  handler: (req, ctx) => detachFromParent(req, ctx, INVOICE_JOIN),
  methods: ["POST"],
});
app.http("getInvoiceAttachments", {
  authLevel: "anonymous",
  handler: (req, ctx) => listParentAttachments(req, ctx, INVOICE_JOIN, "invoiceId"),
  methods: ["GET"],
});
