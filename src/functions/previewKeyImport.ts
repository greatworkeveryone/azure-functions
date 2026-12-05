import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { callerFromToken } from "../callerFromToken";
import { closeConnection, createRequestConnection } from "../db";
import { errorMessage } from "../errorMessage";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { countKeyRows } from "../keyImport/analyse";
import { readKeyImportFile } from "../keyImport/file";
import { analyseFile, findPriorImport } from "../keyImport/store";

// ── POST /api/previewKeyImport ────────────────────────────────────────────────
// Same multipart 'file' field and same roles as bulkImportKeys (ACTION_ROLES.bulkCreateKeys). Reads the
// spreadsheet and says, for every row, what bulkImportKeys would do with it: new, exists (the exact number
// in that building, archived keys included), similar (equal once spaces, hyphens, dots and case are
// ignored), repeated (inside the file) or invalid with the reason. Also whether a file with the same
// SHA-256 was imported before. It runs only SELECTs: it writes nothing.

export async function previewKeyImport(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.bulkCreateKeys.gate);
  if (denied) return denied;

  const caller = callerFromToken(token);
  const limited = checkRateLimit(`keyImportPreview:${caller.id}`, { limit: 20, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let connection;
  try {
    const read = await readKeyImportFile(request);
    if (!read.ok) return read.response;
    const { file } = read;

    connection = await createRequestConnection(token);
    const rows = await analyseFile(connection, file.rows);
    const previousImport = await findPriorImport(connection, file.sha256);

    return {
      status: 200,
      jsonBody: {
        fileName: file.fileName,
        fileSha256: file.sha256,
        blankRows: file.blankSkipped,
        counts: countKeyRows(rows),
        previousImport,
        rows: rows.map(({ create: _create, ...row }) => row),
      },
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("previewKeyImport failed:", message);
    return errorResponse("Failed to read the file", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("previewKeyImport", { authLevel: "anonymous", handler: previewKeyImport, methods: ["POST"] });
