// Replace a register document with a newer copy, withdraw one, bring a withdrawn one back (library redesign LB5).
//
// Nothing here deletes: a replaced document keeps its row and its file and points at its successor
// (SupersededByDocumentId); a withdrawn one keeps both and records who, when and why (ArchivedAt/By/Reason).
// Every write carries the document's Revision as its version (409 when stale) and writes an audit row.
// A replaced or withdrawn document can never be the target of a replace. The old file is never touched:
// if the replacement fails after the new file was stored, the stored copy is left as an orphan (harmless).

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { badRequest, conflict, inTransaction, notFound, readJsonBody, txFail, txOk } from "../assetRegisterSupport";
import { forbiddenResponse } from "../auth";
import { executeQuery } from "../db";
import { parseDocumentInput, type RegisteredDocumentInput } from "../documentRegister";
import { documentBytesMatchType, documentFileName, documentFileRefusal } from "../documentFile";
import { uploadBlob } from "../blob-storage";
import {
  audit,
  canEdit,
  idOf,
  int,
  isCurrent,
  iso,
  params,
  readable,
  rowFor,
  str,
  validateScope,
  withDocumentRegister,
} from "./document-register";

export const REASON_MIN = 10;
export const REASON_MAX = 500;
const CARRIED = ["title", "issuedOn", "expiresOn", "reviewDue", "notes", "ownerName"] as const;

/** The reason for a withdrawal: 10 to 500 characters once trimmed. */
export function parseReason(value: unknown): string | null {
  const reason = typeof value === "string" ? value.trim() : "";
  return reason.length >= REASON_MIN && reason.length <= REASON_MAX ? reason : null;
}

const notCurrent = (row: { SupersededAt?: unknown }) =>
  conflict(
    row.SupersededAt
      ? "This document has already been replaced by a newer copy. Replace the newer copy instead."
      : "This document was withdrawn, so it cannot be replaced. An admin can bring it back first.",
  );

export async function replaceRegisterDocument(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withDocumentRegister(req, ctx, true, async (request, s) => {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return badRequest("Upload a file and the document to replace");
    }
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(String(form.get("metadata") ?? "{}"));
    } catch {
      return badRequest("Upload a file and the document to replace");
    }
    const oldId = idOf(String(meta.documentId ?? ""));
    if (!oldId || !Number.isInteger(meta.revision)) return badRequest("Document ID and revision required");
    const file = form.get("file") as File | null;
    if (!file || typeof file.arrayBuffer !== "function") return badRequest("File required");
    const refusal = documentFileRefusal(file);
    if (refusal) return refusal;
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!documentBytesMatchType(bytes, file.type)) return badRequest("File contents do not match the selected type");

    // The old row first, so a stale or ineligible target is refused before a file is stored.
    const before = await rowFor(s, oldId);
    if (!before || !readable(s, before, true)) return notFound("Document not found");
    if (!canEdit(s, before)) return forbiddenResponse("Only the uploader or a manager may replace a document");
    if (!isCurrent(before)) return notCurrent(before);
    if (before.Revision !== meta.revision) return conflict("Document changed; refresh before replacing it");

    const fileName = documentFileName(file.name);
    const uploaded = await uploadBlob(bytes, fileName, file.type, "documentation");
    const result = await inTransaction(s.connection, async () => {
      const row = await rowFor(s, oldId, true);
      if (!row || !readable(s, row, true)) return txFail(notFound("Document not found"));
      if (!isCurrent(row)) return txFail(notCurrent(row));
      if (row.Revision !== meta.revision) return txFail(conflict("Document changed; refresh before replacing it"));
      // The new copy carries the old one's details; what the person gave overrides them.
      const merged: Record<string, unknown> = {
        contractorId: row.ContractorId ?? null,
        insuranceType: row.InsuranceType ?? null,
        title: row.Title,
        kind: row.Kind,
        category: row.ServiceCategory,
        buildingId: row.BuildingId ?? null,
        tenantId: row.TenantId ?? null,
        issuedOn: iso(row.IssuedOn),
        expiresOn: iso(row.ExpiresOn),
        reviewDue: iso(row.ReviewDue),
        ownerName: row.OwnerName,
        notes: row.Notes,
      };
      for (const key of CARRIED) if (key in meta) merged[key] = meta[key];
      let input: RegisteredDocumentInput;
      try {
        input = parseDocumentInput(merged);
      } catch (e) {
        return txFail(badRequest((e as Error).message));
      }
      const invalid = await validateScope(s, input);
      if (invalid) return txFail(badRequest(invalid));
      const created = await executeQuery(
        s.connection,
        `INSERT dbo.RegisterDocuments (ContractorId,InsuranceType,Title,Kind,ServiceCategory,BuildingId,TenantId,IssuedOn,ExpiresOn,ReviewDue,OwnerName,Notes,FileName,BlobName,ContentType,SizeBytes,CreatedBy,CreatedByOid) OUTPUT INSERTED.DocumentId VALUES (@Contractor,@Insurance,@Title,@Kind,@Category,@Building,@Tenant,@Issue,@Expiry,@Review,@Owner,@Notes,@File,@Blob,@Type,@Size,@Name,@Oid)`,
        [
          ...params(input),
          str("File", fileName),
          str("Blob", uploaded.blobName),
          str("Type", file.type),
          int("Size", bytes.length),
          str("Name", s.caller.name),
          str("Oid", s.caller.oid),
        ],
      );
      const newId = Number(created[0].DocumentId);
      const marked = await executeQuery(
        s.connection,
        "UPDATE dbo.RegisterDocuments SET SupersededByDocumentId=@New,SupersededAt=SYSUTCDATETIME(),Revision=Revision+1,UpdatedAt=SYSUTCDATETIME() OUTPUT INSERTED.DocumentId WHERE DocumentId=@Old AND Revision=@Revision AND SupersededAt IS NULL AND ArchivedAt IS NULL",
        [int("New", newId), int("Old", oldId), int("Revision", row.Revision as number)],
      );
      if (marked.length !== 1) return txFail(conflict("Document changed; refresh before replacing it"));
      await audit(s, newId, "created_as_replacement", { input, replaces: oldId });
      await audit(s, oldId, "superseded", { replacedBy: newId });
      return txOk({ documentId: newId, replacedDocumentId: oldId });
    });
    if (!result.ok) ctx.warn(`replaceRegisterDocument left ${uploaded.blobName} stored but unreferenced`);
    return result.ok ? { status: 201, jsonBody: result.value } : result.response;
  });
}

export async function withdrawRegisterDocument(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withDocumentRegister(req, ctx, true, async (request, s) => {
    const body = await readJsonBody(request);
    const id = idOf(String(body?.documentId ?? ""));
    if (!id || !Number.isInteger(body?.revision)) return badRequest("Document ID and revision required");
    const reason = parseReason(body?.reason);
    if (!reason) return badRequest(`Say why, in ${REASON_MIN} to ${REASON_MAX} characters`);
    const result = await inTransaction(s.connection, async () => {
      const row = await rowFor(s, id, true);
      if (!row || !readable(s, row, true)) return txFail(notFound("Document not found"));
      if (!canEdit(s, row)) return txFail(forbiddenResponse("Only the uploader or a manager may withdraw a document"));
      if (row.Revision !== body!.revision) return txFail(conflict("Document changed; refresh before withdrawing it"));
      if (row.SupersededAt)
        return txFail(conflict("This document was replaced by a newer copy. Withdraw the newer copy instead."));
      if (row.ArchivedAt) return txFail(conflict("This document is already withdrawn"));
      await executeQuery(
        s.connection,
        "UPDATE dbo.RegisterDocuments SET ArchivedAt=SYSUTCDATETIME(),ArchivedBy=@By,ArchiveReason=@Reason,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME() WHERE DocumentId=@Id AND Revision=@Revision AND ArchivedAt IS NULL AND SupersededAt IS NULL",
        [int("Id", id), str("By", s.caller.name), str("Reason", reason), int("Revision", row.Revision as number)],
      );
      await audit(s, id, "withdrawn", { reason });
      return txOk({ withdrawn: true });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

export async function restoreRegisterDocument(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withDocumentRegister(
    req,
    ctx,
    true,
    async (request, s) => {
      const body = await readJsonBody(request);
      const id = idOf(String(body?.documentId ?? ""));
      if (!id || !Number.isInteger(body?.revision)) return badRequest("Document ID and revision required");
      const result = await inTransaction(s.connection, async () => {
        const row = await rowFor(s, id, true);
        if (!row) return txFail(notFound("Document not found"));
        if (row.Revision !== body!.revision) return txFail(conflict("Document changed; refresh before restoring it"));
        if (!row.ArchivedAt || row.SupersededAt) return txFail(conflict("Only a withdrawn document can be brought back"));
        await executeQuery(
          s.connection,
          "UPDATE dbo.RegisterDocuments SET ArchivedAt=NULL,ArchivedBy=NULL,ArchiveReason=NULL,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME() WHERE DocumentId=@Id AND Revision=@Revision AND ArchivedAt IS NOT NULL",
          [int("Id", id), int("Revision", row.Revision as number)],
        );
        await audit(s, id, "restored", { previousReason: row.ArchiveReason ?? null, previousBy: row.ArchivedBy ?? null });
        return txOk({ restored: true });
      });
      return result.ok ? { status: 200, jsonBody: result.value } : result.response;
    },
    ACTION_ROLES.restoreRegisterDocuments.gate,
  );
}

// Undo a replacement (DL-10): the old copy's superseded marker is cleared so both copies are current.
// The newer copy is left alone; the person can withdraw it. Same roles as restoreRegisterDocument.
export async function undoRegisterDocumentReplacement(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withDocumentRegister(
    req,
    ctx,
    true,
    async (request, s) => {
      const body = await readJsonBody(request);
      const id = idOf(String(body?.documentId ?? ""));
      if (!id || !Number.isInteger(body?.revision)) return badRequest("Document ID and revision required");
      const result = await inTransaction(s.connection, async () => {
        const row = await rowFor(s, id, true);
        if (!row || !readable(s, row, true)) return txFail(notFound("Document not found"));
        if (row.Revision !== body!.revision) return txFail(conflict("Document changed; refresh before undoing the replacement"));
        if (!row.SupersededAt) return txFail(conflict("This document has not been replaced"));
        const cleared = await executeQuery(
          s.connection,
          "UPDATE dbo.RegisterDocuments SET SupersededByDocumentId=NULL,SupersededAt=NULL,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME() OUTPUT INSERTED.DocumentId WHERE DocumentId=@Id AND Revision=@Revision AND SupersededAt IS NOT NULL",
          [int("Id", id), int("Revision", row.Revision as number)],
        );
        if (cleared.length !== 1) return txFail(conflict("Document changed; refresh before undoing the replacement"));
        await audit(s, id, "replacement_undone", { previousReplacedBy: row.SupersededByDocumentId ?? null });
        return txOk({ undone: true });
      });
      return result.ok ? { status: 200, jsonBody: result.value } : result.response;
    },
    ACTION_ROLES.restoreRegisterDocuments.gate,
  );
}

app.http("replaceRegisterDocument", { authLevel: "anonymous", handler: replaceRegisterDocument, methods: ["POST"] });
app.http("withdrawRegisterDocument", { authLevel: "anonymous", handler: withdrawRegisterDocument, methods: ["POST"] });
app.http("restoreRegisterDocument", { authLevel: "anonymous", handler: restoreRegisterDocument, methods: ["POST"] });
app.http("undoRegisterDocumentReplacement", { authLevel: "anonymous", handler: undoRegisterDocumentReplacement, methods: ["POST"] });
