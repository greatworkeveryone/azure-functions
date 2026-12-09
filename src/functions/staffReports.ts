import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { authorizeWrite } from "../assetRegisterSupport";
import { ACTION_ROLES } from "../action-roles";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { reportStage } from "../staffReports";

// "Report a problem" is retired (STAGING-NOTES U3): anyone raises a job instead (raiseJob.ts). Reports
// already made stay readable here, and the open ones stay in Job intake for facilities to turn into jobs.
// Nothing is deleted.

// ── GET /api/getMyStaffReports ───────────────────────────────────────────────
// The caller's own reports, newest first, each with where it has got to. Filtered by the
// verified oid; there is no way to ask for someone else's.

export async function getMyStaffReports(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, ACTION_ROLES.raiseJob.gate);
  if (!auth.ok) return auth.response;
  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    const rows = await executeQuery(
      connection,
      `SELECT TOP 100 wr.WorkRequestID, wr.BuildingName, wr.Details, wr.CreatedAt,
              j.JobID, j.Status AS JobStatus, j.IsArchived, j.CompletionDate
         FROM dbo.WorkRequests wr
         OUTER APPLY (SELECT TOP 1 JobID, Status, IsArchived, CompletionDate FROM dbo.Jobs
                       WHERE WorkRequestID = wr.WorkRequestID ORDER BY JobID DESC) j
        WHERE wr.ReportedByOid = @Oid
        ORDER BY wr.WorkRequestID DESC`,
      [{ name: "Oid", type: TYPES.NVarChar, value: auth.caller.oid }],
    );
    const reports = rows.map((row) => ({
      buildingName: row.BuildingName ?? null,
      closedAt: reportStage(row) === "closed" ? (row.CompletionDate ?? null) : null,
      details: row.Details ?? "",
      id: row.WorkRequestID,
      reportedAt: row.CreatedAt,
      stage: reportStage(row),
    }));
    return { status: 200, jsonBody: { reports } };
  } catch (error) {
    context.error("getMyStaffReports failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't load your reports." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getMyStaffReports", { methods: ["GET"], authLevel: "anonymous", handler: getMyStaffReports });
