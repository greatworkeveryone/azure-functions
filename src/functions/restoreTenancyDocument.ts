import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { AppRole, errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { beginTransaction, closeConnection, commitTransaction, createRequestConnection, executeQuery, rollbackTransaction } from "../db";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { errorMessage } from "../errorMessage";

// ── POST /api/restoreTenancyDocument ─────────────────────────────────────────
// Body: { TenantId, AttachmentID }.
// Brings an archived lease document back (DL-11): clears Attachments.ArchivedAt/By
// and ledgers tenancy.document_restore. Same roles as archiveTenancyDocument.
// Idempotent: a document that is not archived answers 200 { restored: false }.

export async function restoreTenancyDocument(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, [AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL, AppRole.ADMIN, AppRole.DIRECTOR]);
  if (denied) return denied;

  const body = (await request.json().catch(() => null)) as { AttachmentID?: unknown; TenantId?: unknown } | null;
  const tenantId = body?.TenantId;
  const attachmentId = body?.AttachmentID;
  if (typeof tenantId !== "number" || typeof attachmentId !== "number") {
    return { status: 400, jsonBody: { error: "TenantId (number) and AttachmentID (number) required" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      const [doc] = await executeQuery(
        connection,
        `SELECT a.OriginalName, a.ArchivedAt, a.ArchivedBy, t.BuildingId
           FROM dbo.TenancyAttachments ta WITH (UPDLOCK, HOLDLOCK)
           JOIN dbo.Attachments a WITH (UPDLOCK, HOLDLOCK) ON a.Id = ta.AttachmentID
           JOIN dbo.Tenants t ON t.TenantId = ta.TenantId
          WHERE ta.TenantId = @TenantId AND ta.AttachmentID = @AttachmentID`,
        [
          { name: "TenantId", type: TYPES.Int, value: tenantId },
          { name: "AttachmentID", type: TYPES.Int, value: attachmentId },
        ],
      );
      if (!doc) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "That document isn't on this tenancy" } };
      }
      if (doc.ArchivedAt == null) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 200, jsonBody: { restored: false, attachmentId } };
      }
      await executeQuery(
        connection,
        `UPDATE dbo.Attachments SET ArchivedAt = NULL, ArchivedBy = NULL
          WHERE Id = @AttachmentID AND ArchivedAt IS NOT NULL`,
        [{ name: "AttachmentID", type: TYPES.Int, value: attachmentId }],
      );
      await record(connection, {
        action: "tenancy.document_restore",
        actor,
        before: { archivedBy: (doc.ArchivedBy as string | null) ?? null, attachmentId, fileName: (doc.OriginalName as string | null) ?? null },
        buildingId: (doc.BuildingId as number | null) ?? null,
        subject: { id: tenantId, type: "tenancy" },
        tenantId,
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
    return { status: 200, jsonBody: { restored: true, attachmentId } };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("restoreTenancyDocument failed:", message);
    return errorResponse("Restore document failed", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("restoreTenancyDocument", { authLevel: "anonymous", handler: restoreTenancyDocument, methods: ["POST"] });
