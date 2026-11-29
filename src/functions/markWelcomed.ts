import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { errorResponse, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { AppRole } from "../auth";
import { closeConnection, createServiceRequestConnection } from "../db";
import { isFormFactor, markWelcomed as storeMarkWelcomed } from "../welcomes/store";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

// ── POST /api/markWelcomed ────────────────────────────────────────────────────
// Body: { formFactor: "desktop" | "phone" | "tablet" }. Records that the caller
// has been shown the Getting started welcome on that kind of device and returns
// their full list. Idempotent: marking twice keeps the first timestamp. Any
// signed-in user. The person is the verified token's, never a userId or email in
// the body.

export async function markWelcomed(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = undefined;
  }
  const formFactor = (body as { formFactor?: unknown } | null | undefined)?.formFactor;
  if (!isFormFactor(formFactor)) {
    return { jsonBody: { error: "formFactor must be desktop, phone or tablet" }, status: 400 };
  }

  let connection;
  try {
    connection = await createServiceRequestConnection();
    const welcomed = await storeMarkWelcomed(connection, identity.oid, formFactor);
    if (welcomed === null) return { jsonBody: { error: "No active user for this sign-in" }, status: 404 };
    return { jsonBody: { welcomed }, status: 200 };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("markWelcomed failed:", message);
    return errorResponse("Failed to save the welcome", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("markWelcomed", { authLevel: "anonymous", handler: markWelcomed, methods: ["POST"] });
