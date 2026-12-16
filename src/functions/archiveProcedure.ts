// POST /api/archiveProcedure   { slug }
// POST /api/restoreProcedure   { slug }
//
// A procedure created by mistake leaves the library without being deleted (DE-4). Archiving stamps ArchivedAt and
// ArchivedBy on dbo.Procedures (migration 227) and touches nothing else: every version stays, and restoring clears the
// pair and brings it back as it was. getProcedures leaves archived procedures out of lists and search.
//
// Who: the people who can publish a procedure (approveProcedures), and for the procedure's own team or executive
// authority, exactly as publishing decides it (canEndorseProcedure). Admin alone is refused, as for publishing.
// Both are idempotent (a second archive or restore answers 200 and writes nothing) and each change writes a ledger row.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { errorResponse, extractToken, unauthorizedResponse, userInfoFromToken } from "../auth";
import { beginTransaction, closeConnection, commitTransaction, createRequestConnection, executeQuery, rollbackTransaction } from "../db";
import { errorMessage } from "../errorMessage";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { readCallerRoles, requireProcedureApprover } from "../procedureAccess";
import { canEndorseProcedure } from "../procedureEndorsement";
import { splitAudience } from "../procedureLibrary";

const MISSING_COLUMN = /Invalid column name 'Archived(At|By)'/i;

const NOT_YET: HttpResponseInit = {
  jsonBody: { error: "Archiving procedures isn't switched on yet: the database change for it (migration 227) hasn't been applied." },
  status: 503,
};

async function setArchived(request: HttpRequest, context: InvocationContext, archive: boolean): Promise<HttpResponseInit> {
  const name = archive ? "archiveProcedure" : "restoreProcedure";
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  let connection;
  let open = false;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const slug = String(body?.slug ?? "").trim();
    if (!slug) return { jsonBody: { error: "slug is required" }, status: 400 };
    const by = (userInfoFromToken(token)?.name ?? userInfoFromToken(token)?.email ?? "").slice(0, 256);
    if (!by) return { jsonBody: { error: "Could not identify who is doing this" }, status: 403 };

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    await beginTransaction(connection);
    open = true;

    const rows = await executeQuery(
      connection,
      "SELECT Audience, EndorsementAuthority, ArchivedAt FROM dbo.Procedures WITH (UPDLOCK, HOLDLOCK) WHERE Slug = @Slug",
      [{ name: "Slug", type: TYPES.NVarChar, value: slug }],
    );
    const roles = await readCallerRoles(request);
    if (!rows[0]) {
      await rollbackTransaction(connection);
      open = false;
      return { jsonBody: { error: "No such procedure." }, status: 404 };
    }
    if (roles === null || !canEndorseProcedure(roles, splitAudience(rows[0].Audience), String(rows[0].EndorsementAuthority ?? "team"))) {
      await rollbackTransaction(connection);
      open = false;
      return { jsonBody: { error: "This procedure is managed by its team manager or the CFO/director, according to its authority setting." }, status: roles === null ? 503 : 403 };
    }
    const archivedAt = rows[0].ArchivedAt ? new Date(rows[0].ArchivedAt as string | Date).toISOString() : null;
    if ((archivedAt !== null) === archive) {
      await rollbackTransaction(connection);
      open = false;
      return { jsonBody: { ok: true, unchanged: true }, status: 200 };
    }

    await executeQuery(
      connection,
      archive
        ? "UPDATE dbo.Procedures SET ArchivedAt = SYSUTCDATETIME(), ArchivedBy = @By WHERE Slug = @Slug AND ArchivedAt IS NULL"
        : "UPDATE dbo.Procedures SET ArchivedAt = NULL, ArchivedBy = NULL WHERE Slug = @Slug AND ArchivedAt IS NOT NULL",
      [
        { name: "Slug", type: TYPES.NVarChar, value: slug },
        ...(archive ? [{ name: "By", type: TYPES.NVarChar, value: by }] : []),
      ],
    );
    await record(connection, {
      action: archive ? "procedure.archive" : "procedure.restore",
      actor,
      after: { archived: archive },
      before: { archived: !archive, archivedAt },
      subject: { id: slug, type: "procedure" },
    });
    await commitTransaction(connection);
    open = false;
    return { jsonBody: { ok: true }, status: 200 };
  } catch (error) {
    if (connection && open) await rollbackTransaction(connection).catch(() => undefined);
    if (MISSING_COLUMN.test(errorMessage(error))) return NOT_YET;
    context.error(`${name} failed:`, errorMessage(error));
    return errorResponse(`${name} failed`, errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function archiveProcedure(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireProcedureApprover(request);
  if (denied) return denied;
  return setArchived(request, context, true);
}

export async function restoreProcedure(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireProcedureApprover(request);
  if (denied) return denied;
  return setArchived(request, context, false);
}

app.http("archiveProcedure", { authLevel: "anonymous", handler: archiveProcedure, methods: ["POST"] });
app.http("restoreProcedure", { authLevel: "anonymous", handler: restoreProcedure, methods: ["POST"] });
