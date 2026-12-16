import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { generateReadSasUrl } from "../blob-storage";
import { ATTACHMENT_SHAPE, isBlobName } from "../blob-names";
import { todayInDarwin } from "../darwinDate";
import { beginTransaction, closeConnection, commitTransaction, createRequestConnection, executeQuery, rollbackTransaction } from "../db";
import { moneyLinksOfJob } from "../money-record-files";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { JOB_ENTRY_LIMIT_CODE, RAISE_DAILY_CAP, RAISE_LIMIT_MESSAGE } from "../jobEntryLimits";
import { recordNoDefaultAssignee, resolveDefaultAssigneeCovered } from "../jobDefaultAssignee";
import { insertRaisedEvent, NEEDS_INFO_SQL, RAISER_STAGE_LABEL, raiserNotes, raiserStage, raiserTimeline } from "../raisedJobs";
import { showTestParam } from "../test-data";

const RAISE_RATE_LIMIT = { limit: 20, windowMs: 60 * 60_000 };
/** The durable cap (STAGING-NOTES U3 follow-up): jobs one person raised with the short form in the last 24 hours. */
export { RAISE_DAILY_CAP };
const RAISED_LAST_DAY_SQL = `SELECT COUNT(*) AS Raised FROM dbo.Jobs c
 WHERE c.CreatedById = @Oid AND c.CreatedAt >= DATEADD(HOUR, -24, SYSUTCDATETIME())
   AND EXISTS (SELECT 1 FROM dbo.JobEvents rs WHERE rs.JobID = c.JobID AND rs.EventType = N'raised_by_staff')`;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 4000;

// ── POST /api/raiseJob ───────────────────────────────────────────────────────
// Body: { buildingId, title, description? }. The short form for anyone signed in. The job is New and
// facilities-side, goes to the facilities person for the building, and waits for them to acknowledge
// it. Everything else (status, kind, flags, assignee, who raised it) is the server's, never the body's.

export async function raiseJob(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.raiseJob.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const limited = checkRateLimit(`raiseJob:${identity.oid}`, RAISE_RATE_LIMIT);
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs, "That is a lot of jobs. Try again shortly.");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return { status: 400, jsonBody: { error: "JSON object required" } };
  }
  const buildingId = body?.buildingId;
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const description = typeof body?.description === "string" ? body.description.trim() : "";
  if (typeof buildingId !== "number" || !Number.isInteger(buildingId)) return { status: 400, jsonBody: { error: "Choose the building the job is in." } };
  if (!title) return { status: 400, jsonBody: { error: "Give the job a title." } };
  if (title.length > TITLE_MAX) return { status: 400, jsonBody: { error: `Keep the title to ${TITLE_MAX} characters.` } };
  if (description.length > DESCRIPTION_MAX) return { status: 400, jsonBody: { error: `Keep the description to ${DESCRIPTION_MAX} characters.` } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    // Only the short form is capped; facilities and admin creating jobs on the Job Board never come through here.
    const recent = await executeQuery(connection, RAISED_LAST_DAY_SQL, [{ name: "Oid", type: TYPES.NVarChar, value: identity.oid }]);
    if (Number(recent[0]?.Raised ?? 0) >= RAISE_DAILY_CAP) return { headers: { "Retry-After": String(60 * 60) }, jsonBody: { code: JOB_ENTRY_LIMIT_CODE, error: RAISE_LIMIT_MESSAGE }, status: 429 };
    const building = await executeQuery(connection, "SELECT BuildingID FROM dbo.Buildings WHERE BuildingID = @Id", [{ name: "Id", type: TYPES.Int, value: buildingId }]);
    if (building.length === 0) return { status: 404, jsonBody: { error: "That building is not in Floorplan." } };

    const owner = await resolveDefaultAssigneeCovered(connection, { buildingId, kind: "facilities", today: todayInDarwin() });
    await beginTransaction(connection);
    let jobId: number;
    try {
      const inserted = await executeQuery(
        connection,
        `INSERT INTO dbo.Jobs (BuildingID, Title, Description, Status, AwaitingRole, Kind, CreationMethod, AssignedTo, AssignedToUserID, CreatedBy, CreatedById, StatusSince, IsTest)
         OUTPUT INSERTED.JobID
         VALUES (@BuildingID, @Title, @Description, N'New', N'facilities', N'facilities', N'manual', @AssignedTo, @AssignedToUserID, @CreatedBy, @CreatedById, SYSUTCDATETIME(), 0)`,
        [
          { name: "BuildingID", type: TYPES.Int, value: buildingId },
          { name: "Title", type: TYPES.NVarChar, value: title },
          { name: "Description", type: TYPES.NVarChar, value: description || null },
          { name: "AssignedTo", type: TYPES.NVarChar, value: owner?.name ?? null },
          { name: "AssignedToUserID", type: TYPES.Int, value: owner?.userId ?? null },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          { name: "CreatedById", type: TYPES.NVarChar, value: identity.oid },
        ],
      );
      jobId = inserted[0].JobID as number;
      if (!owner) await recordNoDefaultAssignee(connection, jobId, "facilities", identity.name);
      await insertRaisedEvent(connection, { assigneeName: owner?.name ?? null, jobId, raisedBy: identity.name });
      await commitTransaction(connection);
    } catch (error) {
      await rollbackTransaction(connection).catch(() => {});
      throw error;
    }
    return { status: 200, jsonBody: { job: { id: jobId, title } } };
  } catch (error) {
    context.error("raiseJob failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't raise the job. Your words are still on the form. Try again." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getMyJobs and GET /api/getMyJob?jobId=x ─────────────────────────
// The jobs the caller raised, as the raiser may see them: what it is, where it is, how far it has got,
// who has it. No quotes, purchase orders, invoices, amounts, contractors or facilities' notes: the
// columns are named here, the timeline is built from fixed sentences, and the photos exclude any file
// that backs a money record. The caller is the verified token; there is no way to ask for someone else's.

const LIST_SQL = `SELECT TOP 200 j.JobID, j.Title, j.Description, j.BuildingID, b.BuildingName, j.Status, j.Priority, j.AssignedTo,
       j.AcknowledgedAt, j.CompletionDate, j.CreatedAt, j.CreatedBy, j.StatusSince, ${NEEDS_INFO_SQL} AS NeedsInfo
  FROM dbo.Jobs j LEFT JOIN dbo.Buildings b ON b.BuildingID = j.BuildingID
 WHERE j.CreatedById = @Oid AND j.IsArchived = 0 AND (j.IsTest = 0 OR @ShowTest = 1)`;

/** Only files uploaded to this very job: a blob name minted for another record's file never gets a link here. */
const isOwnJobBlob = (name: unknown, jobId: number): boolean =>
  isBlobName(name, ATTACHMENT_SHAPE) && (name.startsWith(`attachments/jobs/${jobId}/`) || name.startsWith(`job-${jobId}/`));

const iso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : null);

function present(row: Record<string, unknown>) {
  const stage = raiserStage({ acknowledgedAt: row.AcknowledgedAt, needsInfo: row.NeedsInfo === 1 || row.NeedsInfo === true, status: row.Status });
  return {
    acknowledgedAt: iso(row.AcknowledgedAt),
    assignedTo: (row.AssignedTo as string | null) ?? null,
    buildingId: row.BuildingID as number,
    buildingName: (row.BuildingName as string | null) ?? null,
    completedAt: stage === "done" ? iso(row.CompletionDate) ?? iso(row.StatusSince) : null,
    createdAt: iso(row.CreatedAt),
    description: (row.Description as string | null) ?? "",
    id: row.JobID as number,
    priority: (row.Priority as string | null) ?? null,
    stage,
    stageLabel: RAISER_STAGE_LABEL[stage],
    title: (row.Title as string | null) ?? "",
  };
}

export async function getMyJobs(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.raiseJob.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(connection, `${LIST_SQL} ORDER BY j.JobID DESC`, [
      { name: "Oid", type: TYPES.NVarChar, value: identity.oid },
      await showTestParam(request),
    ]);
    return { status: 200, jsonBody: { jobs: rows.map(present) } };
  } catch (error) {
    context.error("getMyJobs failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't load your jobs." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function getMyJob(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.raiseJob.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const jobId = Number(request.query.get("jobId"));
  if (!Number.isInteger(jobId) || jobId <= 0) return { status: 400, jsonBody: { error: "jobId (number) is required" } };
  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(connection, `${LIST_SQL} AND j.JobID = @JobID`, [
      { name: "Oid", type: TYPES.NVarChar, value: identity.oid },
      await showTestParam(request),
      { name: "JobID", type: TYPES.Int, value: jobId },
    ]);
    if (rows.length === 0) return { status: 404, jsonBody: { error: "That job wasn't found, or isn't one you raised." } };
    const events = await executeQuery(
      connection,
      `SELECT EventType, NewStatus, CreatedAt, CreatedBy FROM dbo.JobEvents WHERE JobID = @JobID AND (EventType = N'acknowledged' OR NewStatus IS NOT NULL) ORDER BY CreatedAt ASC, JobEventID ASC`,
      [{ name: "JobID", type: TYPES.Int, value: jobId }],
    );
    // Only the two note types addressed across the counter, by name: facilities' other notes are never read here.
    const notes = await executeQuery(
      connection,
      `SELECT JobEventID, EventType, [Text], CreatedAt, CreatedBy FROM dbo.JobEvents WHERE JobID = @JobID AND EventType IN (N'info_requested', N'raiser_reply') ORDER BY CreatedAt ASC, JobEventID ASC`,
      [{ name: "JobID", type: TYPES.Int, value: jobId }],
    );
    const files = await executeQuery(
      connection,
      `SELECT Id, BlobName, OriginalName FROM dbo.Attachments WHERE JobID = @JobID AND ArchivedAt IS NULL AND ContentType LIKE N'image/%' ORDER BY UploadedAt ASC`,
      [{ name: "JobID", type: TYPES.Int, value: jobId }],
    );
    const money = await moneyLinksOfJob(connection, jobId);
    const photos = files
      .filter((file) => !money.has(file.Id as number) && isOwnJobBlob(file.BlobName, jobId))
      .map((file) => ({ id: file.Id as number, name: (file.OriginalName as string | null) ?? "Photo", url: generateReadSasUrl(file.BlobName as string) }));
    return { status: 200, jsonBody: { job: { ...present(rows[0]), notes: raiserNotes(notes), photos, timeline: raiserTimeline({ at: rows[0].CreatedAt, by: rows[0].CreatedBy }, events) } } };
  } catch (error) {
    context.error("getMyJob failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't load that job." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("raiseJob", { methods: ["POST"], authLevel: "anonymous", handler: raiseJob });
app.http("getMyJobs", { methods: ["GET"], authLevel: "anonymous", handler: getMyJobs });
app.http("getMyJob", { methods: ["GET"], authLevel: "anonymous", handler: getMyJob });
