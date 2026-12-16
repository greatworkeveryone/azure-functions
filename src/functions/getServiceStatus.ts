// GET /api/getServiceStatus
//
// What is switched on, for any signed-in user, so a screen can say "not switched on yet" instead of offering
// something that will not work. Booleans, one timestamp and the AI purpose keys: no setting names, hosts, ids or
// secrets (serviceStatus.ts). Read only; each value comes from the source the enforcing code reads.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { AppRole, errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { closeConnection, createServiceRequestConnection } from "../db";
import { errorMessage } from "../errorMessage";
import { readServiceStatus } from "../serviceStatus";

export async function getServiceStatus(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, [AppRole.USER]);
  if (denied) return denied;

  let connection;
  try {
    connection = await createServiceRequestConnection();
    return { headers: { "Cache-Control": "no-store" }, jsonBody: await readServiceStatus(connection), status: 200 };
  } catch (error) {
    context.error("getServiceStatus failed:", errorMessage(error));
    return errorResponse("Could not read the service status", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getServiceStatus", { authLevel: "anonymous", handler: getServiceStatus, methods: ["GET"] });
