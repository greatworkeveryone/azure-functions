// POST /api/redoServiceScheduleImport   Body: { importId }
//
// Puts back exactly the schedules undoServiceScheduleImport archived, and only those still as the undo left them
// (RowVersion matches the one the undo recorded) and with no live schedule of the same details now. Anything else
// stays as it is and is listed in leftAlone. One transaction; each restore is ledgered with before and after and
// the put-back is logged. 409 NOT_UNDONE or ALREADY_RESTORED when there is nothing to put back. Same roles as
// importServiceSchedules. Response: { ok, restored, leftAlone[] }.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { authorizeWrite } from "../assetRegisterSupport";
import { MANAGE_SERVICE_SCHEDULES_ROLES } from "../facilitiesRoles";
import { runImportRollback } from "../serviceScheduleImportRollback";

export async function redoServiceScheduleImport(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, MANAGE_SERVICE_SCHEDULES_ROLES);
  if (!auth.ok) return auth.response;
  return runImportRollback(request, context, "redo", auth);
}

app.http("redoServiceScheduleImport", { authLevel: "anonymous", handler: redoServiceScheduleImport, methods: ["POST"] });
