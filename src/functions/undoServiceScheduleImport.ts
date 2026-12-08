// POST /api/undoServiceScheduleImport   Body: { importId }
//
// Archives (never deletes) the schedules a service schedule import created that are exactly as the import left
// them: not archived, not edited (RowVersion unchanged), no job raised and nothing recorded or skipped on them.
// Every other schedule stays as it is and comes back in leftAlone with the reason. One transaction; each archive
// is ledgered with before and after, and the undo is logged with who, how many and how many were left alone.
// May be run again. An undo that archives nothing writes nothing. Same roles as importServiceSchedules.
// Response: { ok, archived, leftAlone[] }. 409 ALREADY_UNDONE when nothing of the import is left to undo.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { authorizeWrite } from "../assetRegisterSupport";
import { MANAGE_SERVICE_SCHEDULES_ROLES } from "../facilitiesRoles";
import { runImportRollback } from "../serviceScheduleImportRollback";

export async function undoServiceScheduleImport(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, MANAGE_SERVICE_SCHEDULES_ROLES);
  if (!auth.ok) return auth.response;
  return runImportRollback(request, context, "undo", auth);
}

app.http("undoServiceScheduleImport", { authLevel: "anonymous", handler: undoServiceScheduleImport, methods: ["POST"] });
