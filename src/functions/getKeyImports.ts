import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { closeConnection, createRequestConnection } from "../db";
import { errorMessage } from "../errorMessage";
import { listKeyImports } from "../keyImport/store";

// ── GET /api/getKeyImports ────────────────────────────────────────────────────
// The key import history, newest first, with counts and undo state. Same roles as bulkImportKeys.

export async function getKeyImports(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.bulkCreateKeys.gate);
  if (denied) return denied;

  let connection;
  try {
    connection = await createRequestConnection(token);
    return { status: 200, jsonBody: { imports: await listKeyImports(connection) } };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("getKeyImports failed:", message);
    return errorResponse("Failed to load the import history", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getKeyImports", { authLevel: "anonymous", handler: getKeyImports, methods: ["GET"] });
