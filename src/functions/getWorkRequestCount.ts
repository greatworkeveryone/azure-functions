import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { closeConnection, createRequestConnection, executeQuery, SqlParam } from "../db";
import { errorMessage } from "../errorMessage";
import { parseIntegerParam } from "./workRequests";

// ── GET /api/getWorkRequestCount[?unlinkedOnly=true][&statusId=n][&since=ISO] ────────────────────
// A number for a screen that only needs a number (the Overview's "new requests"), in place of getWorkRequests'
// up-to-5,000 wide rows. Filters mean what they mean there: `unlinkedOnly` excludes any request a job points at,
// `statusId` is the myBuildings status, and `since` keeps requests last changed at or after that instant, where
// "last changed" is the newer of the myBuildings stamp and the local overlay's, as in the list. Same readers as the
// list (the Incoming readers: ACTION_ROLES.viewEmailRouting). Read only; nothing is synced from myBuildings.

export async function getWorkRequestCount(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.viewEmailRouting.gate);
  if (denied) return denied;

  const rawStatus = request.query.get("statusId");
  const statusId = rawStatus ? parseIntegerParam(rawStatus) : null;
  if (rawStatus && statusId === null) return { status: 400, jsonBody: { error: "statusId must be a whole number" } };

  const rawSince = request.query.get("since");
  const since = rawSince === null ? null : new Date(rawSince);
  if (since !== null && (rawSince === "" || Number.isNaN(since.getTime()))) {
    return { status: 400, jsonBody: { error: "since must be an ISO date and time" } };
  }

  const where: string[] = ["1=1"];
  const params: SqlParam[] = [];
  if (request.query.get("unlinkedOnly") === "true") where.push("NOT EXISTS (SELECT 1 FROM Jobs j WHERE j.WorkRequestID = wr.WorkRequestID)");
  if (statusId !== null) {
    where.push("wr.StatusID = @StatusID");
    params.push({ name: "StatusID", type: TYPES.Int, value: statusId });
  }
  if (since !== null) {
    where.push("(CASE WHEN o.UpdatedAt IS NULL OR wr.LastModifiedDate > o.UpdatedAt THEN wr.LastModifiedDate ELSE o.UpdatedAt END) >= @Since");
    params.push({ name: "Since", type: TYPES.DateTime2, value: since });
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(
      connection,
      `SELECT COUNT(*) AS Total FROM WorkRequests wr LEFT JOIN WorkRequestOverrides o ON o.WorkRequestID = wr.WorkRequestID WHERE ${where.join(" AND ")}`,
      params,
    );
    return { status: 200, jsonBody: { count: Number(rows[0]?.Total ?? 0) } };
  } catch (error) {
    context.error("getWorkRequestCount failed:", errorMessage(error));
    return errorResponse("Failed to count work requests", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getWorkRequestCount", { methods: ["GET"], authLevel: "anonymous", handler: getWorkRequestCount });
