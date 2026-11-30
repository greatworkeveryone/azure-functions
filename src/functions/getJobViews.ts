import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { closeConnection, createServiceRequestConnection } from "../db";
import { readViews } from "../jobViews/store";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

// ── GET /api/getJobViews?jobId= ───────────────────────────────────────────────
// Who has opened the job: the latest view per person, newest first,
// { views: [{ userId, name, viewedAt, isYou }] }. Read-only.
// Gate: the jobs read gate (viewJobs).

export async function getJobViews(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, ACTION_ROLES.viewJobs.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const limited = checkRateLimit(`jobViews:oid:${identity.oid}`, { limit: 60, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  const raw = request.query.get("jobId") ?? "";
  if (!/^\d{1,10}$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) {
    return { jsonBody: { error: "jobId must be a positive whole number" }, status: 400 };
  }

  let connection;
  try {
    connection = await createServiceRequestConnection();
    const views = await readViews(connection, identity.oid, Number(raw));
    return { headers: { "Cache-Control": "no-store" }, jsonBody: { views }, status: 200 };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("getJobViews failed:", message);
    return errorResponse("Failed to read the views", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getJobViews", { authLevel: "anonymous", handler: getJobViews, methods: ["GET"] });
