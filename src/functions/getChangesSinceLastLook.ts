import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { AppRole, errorResponse, requireRole, rolesForRequest, rolesPassGate, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { ACTION_ROLES } from "../action-roles";
import { closeConnection, createServiceRequestConnection } from "../db";
import { readChanges } from "../overviewChanges/store";
import { showTestData } from "../test-data";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

// ── GET /api/getChangesSinceLastLook ──────────────────────────────────────────
// What other people did on the caller's own jobs since they last opened the
// Overview: { since, changes }. Any signed-in user; the answer is about the caller
// only, found by their verified token. A person who may not read jobs hears only that a job they raised was acknowledged or finished.
// Job visibility is getJobs' rule: the viewJobs role gate and test records only
// when an admin has Show test data on. No amounts leave here (see store.scrubText).

export async function getChangesSinceLastLook(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, Object.values(AppRole));
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const limited = checkRateLimit(`overviewChanges:oid:${identity.oid}`, { limit: 20, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let connection;
  try {
    const mayReadJobs = rolesPassGate(await rolesForRequest(request), ACTION_ROLES.viewJobs.gate);
    const showTest = await showTestData(request);
    connection = await createServiceRequestConnection();
    const result = await readChanges(connection, identity.oid, { mayReadJobs, raiserOnly: true, showTest, callerName: identity.name });
    if (result === null) return { jsonBody: { error: "No active user for this sign-in" }, status: 404 };
    return { jsonBody: result, status: 200 };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("getChangesSinceLastLook failed:", message);
    return errorResponse("Failed to read the changes", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getChangesSinceLastLook", { authLevel: "anonymous", handler: getChangesSinceLastLook, methods: ["GET"] });
