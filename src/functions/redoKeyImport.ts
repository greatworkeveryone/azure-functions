import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { callerFromToken } from "../callerFromToken";
import { closeConnection, createRequestConnection } from "../db";
import { errorMessage } from "../errorMessage";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { redoImport } from "../keyImport/store";

// ── POST /api/redoKeyImport ───────────────────────────────────────────────────
// Body { importId }. Puts back exactly the keys undoKeyImport archived, and only those still as the undo
// left them (their Version matches the one undo recorded); anything changed since stays as it is and is
// listed in leftAlone. May be run again after a later undo. Refused (409) unless the import was undone and some
// archived key is still waiting to be put back; a put-back that restores nothing writes nothing. Each one is
// logged below. Same roles as bulkImportKeys.

export async function redoKeyImport(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.bulkCreateKeys.gate);
  if (denied) return denied;

  const caller = callerFromToken(token);
  const limited = checkRateLimit(`keyImportRedo:${caller.id}`, { limit: 10, windowMs: 60_000 });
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
    const result = await redoImport(connection, importId, caller);
    if (!result.ok) return { status: result.status, jsonBody: { error: result.error, code: result.code } };
    context.log(`redoKeyImport: import ${importId} by ${caller.id}: restored ${result.restored}, left alone ${result.leftAlone.length}`);
    return { status: 200, jsonBody: { ok: true, restored: result.restored, leftAlone: result.leftAlone } };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("redoKeyImport failed:", message);
    return errorResponse("Failed to redo the import", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("redoKeyImport", { authLevel: "anonymous", handler: redoKeyImport, methods: ["POST"] });
