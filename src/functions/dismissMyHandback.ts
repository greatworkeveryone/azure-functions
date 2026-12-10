// POST /api/dismissMyHandback
//
// "Got it" on the day-one "While you were away" panel: the panel stops showing what is on it now, for this person
// only. Anything that moves to a cover or changes after this shows again. Nothing is deleted and nobody else's view
// changes; it writes one timestamp on the caller's own row (dbo.CoverHandbackViews.DismissedAt, migration 219).
//
// 200 { dismissedAt }
//
// Gate: OWN_COVER_ROLES (the viewLeave capability): any signed-in staff member, acting only on their own row.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { extractToken, requireRole, unauthorizedResponse } from "../auth";
import { coverErrorResponse, requireCoverCaller } from "../absenceCover/access";
import { dismissHandback } from "../absenceCover/handback";
import { OWN_COVER_ROLES } from "../absenceCover/roles";
import { closeConnection, createRequestConnection } from "../db";

export async function dismissMyHandback(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, OWN_COVER_ROLES);
  if (denied) return denied;

  let connection;
  try {
    connection = await createRequestConnection(token);
    const caller = await requireCoverCaller(request, connection);
    return { jsonBody: await dismissHandback(connection, caller), status: 200 };
  } catch (error: unknown) {
    return coverErrorResponse(error, context, "dismissMyHandback");
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("dismissMyHandback", { methods: ["POST"], authLevel: "anonymous", handler: dismissMyHandback });
