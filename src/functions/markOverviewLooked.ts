import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { AppRole, errorResponse, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { closeConnection, createServiceRequestConnection } from "../db";
import { markLooked } from "../overviewChanges/store";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

// ── POST /api/markOverviewLooked ──────────────────────────────────────────────
// Sets the caller's "last looked at the Overview" time to now and returns it:
// { lookedAt }. No body is read; the person is the verified token's, never a
// userId or email sent by the client. Any signed-in user.

export async function markOverviewLooked(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, Object.values(AppRole));
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const limited = checkRateLimit(`overviewChanges:oid:${identity.oid}`, { limit: 20, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let connection;
  try {
    connection = await createServiceRequestConnection();
    const lookedAt = await markLooked(connection, identity.oid);
    if (lookedAt === null) return { jsonBody: { error: "No active user for this sign-in" }, status: 404 };
    return { jsonBody: { lookedAt }, status: 200 };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("markOverviewLooked failed:", message);
    return errorResponse("Failed to save the visit", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("markOverviewLooked", { authLevel: "anonymous", handler: markOverviewLooked, methods: ["POST"] });
