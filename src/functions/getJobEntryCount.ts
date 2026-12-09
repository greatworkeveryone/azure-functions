import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { closeConnection, createRequestConnection } from "../db";
import { handEnteredJobsLastDay } from "../jobEntryCount";
import { JOB_ENTRY_DAILY_LIMIT, JOB_ENTRY_HEADS_UP_AT } from "../jobEntryLimits";

// ── GET /api/getJobEntryCount ────────────────────────────────────────────────
// The caller's own hand-entered jobs in the last 24 hours, for the Job Board form's heads-up. Same gate
// as creating a job; the person is the verified token, never a query value.

export async function getJobEntryCount(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.editJobs.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  let connection;
  try {
    connection = await createRequestConnection(token);
    const count = await handEnteredJobsLastDay(connection, identity.oid);
    return { status: 200, jsonBody: { count, headsUpAt: JOB_ENTRY_HEADS_UP_AT, limit: JOB_ENTRY_DAILY_LIMIT } };
  } catch (error) {
    context.error("getJobEntryCount failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't count your jobs." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getJobEntryCount", { methods: ["GET"], authLevel: "anonymous", handler: getJobEntryCount });
