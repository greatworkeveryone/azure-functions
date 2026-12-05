import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { callerFromToken } from "../callerFromToken";
import { closeConnection, createRequestConnection } from "../db";
import { errorMessage } from "../errorMessage";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { undoImport } from "../keyImport/store";

// ── POST /api/undoKeyImport ───────────────────────────────────────────────────
// Body { importId }. Archives (never deletes), through the columns deleteKey uses, every key the import
// created that is exactly as the import left it: never checked out, not reported lost, not archived, and
// its row Version (migration 139) unchanged since the import committed, which any edit changes. Keys that
// fail that test stay exactly as they are and come back in leftAlone with the reason. May be run again:
// keys left alone, or put back by redoKeyImport, are judged afresh. An undo that archives nothing writes
// nothing (archived: 0 plus leftAlone); 409 only when every key was already archived by an earlier undo.
// Each undo is logged below with who, how many, and how many were left alone. Same roles as bulkImportKeys.

export async function undoKeyImport(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.bulkCreateKeys.gate);
  if (denied) return denied;

  const caller = callerFromToken(token);
  const limited = checkRateLimit(`keyImportUndo:${caller.id}`, { limit: 10, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let body: { importId?: unknown } | null = null;
  try {
    body = (await request.json()) as { importId?: unknown } | null;
  } catch {
    body = null;
  }
  const importId = body?.importId;
  if (typeof importId !== "number" || !Number.isInteger(importId) || importId < 1 || importId > 2147483647) {
    return { status: 400, jsonBody: { error: "importId must be a positive whole number" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const result = await undoImport(connection, importId, caller);
    if (!result.ok) return { status: result.status, jsonBody: { error: result.error, code: result.code } };
    context.log(`undoKeyImport: import ${importId} by ${caller.id}: archived ${result.archived}, left alone ${result.leftAlone.length}`);
    return { status: 200, jsonBody: { ok: true, archived: result.archived, leftAlone: result.leftAlone } };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("undoKeyImport failed:", message);
    return errorResponse("Failed to undo the import", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("undoKeyImport", { authLevel: "anonymous", handler: undoKeyImport, methods: ["POST"] });
