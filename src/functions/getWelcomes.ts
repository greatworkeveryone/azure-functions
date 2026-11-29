import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { errorResponse, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { AppRole } from "../auth";
import { closeConnection, createServiceRequestConnection } from "../db";
import { readWelcomes } from "../welcomes/store";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

// ── GET /api/getWelcomes ──────────────────────────────────────────────────────
// Which form factors (desktop, phone, tablet) the signed-in person has already
// been shown the Getting started welcome on. Any signed-in user; the answer is
// about the caller only, found by their verified token. { welcomed: [] } for
// someone never welcomed.

export async function getWelcomes(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  // Any signed-in staff member may read or record their own welcomes;
  // the role gate exists so the route guard (and check-routes) can see it.
  const denied = await requireRole(request, Object.values(AppRole));
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const limited = checkRateLimit(`welcomes:oid:${identity.oid}`, { limit: 20, windowMs: 60_000 });
  if (!limited.allowed) {
    return tooManyRequests(limited.retryAfterMs);
  }

  let connection;
  try {
    connection = await createServiceRequestConnection();
    const welcomed = await readWelcomes(connection, identity.oid);
    if (welcomed === null) return { jsonBody: { error: "No active user for this sign-in" }, status: 404 };
    return { jsonBody: { welcomed }, status: 200 };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("getWelcomes failed:", message);
    return errorResponse("Failed to read the welcomes", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getWelcomes", { authLevel: "anonymous", handler: getWelcomes, methods: ["GET"] });
