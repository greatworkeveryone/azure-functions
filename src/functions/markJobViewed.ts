import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { closeConnection, createServiceRequestConnection } from "../db";
import { markViewed } from "../jobViews/store";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

// ── POST /api/markJobViewed ───────────────────────────────────────────────────
// Body { jobId }. Records that the signed-in person opened the job, unless they already
// have a view of it in the last 30 minutes: { recorded }. The person is the verified
// token's. Writes only dbo.JobViews: never the job, its events, its acknowledgement
// fields or anything reminders or escalations read. Gate: the jobs read gate (viewJobs).

export async function markJobViewed(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, ACTION_ROLES.viewJobs.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const limited = checkRateLimit(`jobViews:oid:${identity.oid}`, { limit: 60, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let body: { jobId?: unknown } | null = null;
  try {
    body = (await request.json()) as { jobId?: unknown } | null;
  } catch {
    body = null;
  }
  const jobId = body?.jobId;
  if (typeof jobId !== "number" || !Number.isInteger(jobId) || jobId < 1 || jobId > 2147483647) {
    return { jsonBody: { error: "jobId must be a positive whole number" }, status: 400 };
  }

  let connection;
  try {
    connection = await createServiceRequestConnection();
    const result = await markViewed(connection, identity.oid, jobId);
    if (result.status === "no_user") return { jsonBody: { error: "No active user for this sign-in" }, status: 404 };
    if (result.status === "job_not_found") return { jsonBody: { error: "Job not found" }, status: 404 };
    return { jsonBody: { recorded: result.status === "recorded" }, status: 200 };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("markJobViewed failed:", message);
    return errorResponse("Failed to record the view", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("markJobViewed", { authLevel: "anonymous", handler: markJobViewed, methods: ["POST"] });
