// GET /api/getServiceScheduleImports
//
// The service schedule import history, newest first: file, who and when, counts, the undo and put-back log, and
// what an undo would do right now (wouldArchive, and wouldLeave with a reason each). Same roles as
// importServiceSchedules. Response: { imports }.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { errorResponse } from "../auth";
import { authorize, errorMessage } from "../assetRegisterSupport";
import { closeConnection, createRequestConnection } from "../db";
import { MANAGE_SERVICE_SCHEDULES_ROLES } from "../facilitiesRoles";
import { importHistoryUnavailable, isMissingImportHistory, listScheduleImports } from "../serviceScheduleImportStore";

export async function getServiceScheduleImports(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorize(request, MANAGE_SERVICE_SCHEDULES_ROLES);
  if (!auth.ok) return auth.response;
  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    return { jsonBody: { imports: await listScheduleImports(connection) }, status: 200 };
  } catch (error) {
    if (isMissingImportHistory(error)) {
      context.warn("getServiceScheduleImports: the import history tables (migration 210) are missing");
      return importHistoryUnavailable();
    }
    context.error("getServiceScheduleImports failed:", errorMessage(error));
    return errorResponse("Failed to load the import history", error);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getServiceScheduleImports", { authLevel: "anonymous", handler: getServiceScheduleImports, methods: ["GET"] });
