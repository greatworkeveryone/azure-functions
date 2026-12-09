import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { INFO_REQUESTED_EVENT, QUESTION_MAX, RAISED_BY_STAFF_EVENT, RAISER_REPLY_EVENT, REPLY_MAX } from "../raisedJobs";

// Facilities ask the person who raised a job for more information; that person answers. Both are
// ordinary JobEvents rows (no new table), so facilities see them in the job's history and the
// assignee in "since you last looked" like any other change. The raiser reads only these two kinds
// of note (getMyJob), never facilities' other notes.

const REPLIES_PER_JOB = 20;

const INSERT_NOTE = "INSERT INTO dbo.JobEvents (JobID, CreatedBy, [Text], EventType) VALUES (@JobID, @CreatedBy, @Text, @EventType)";

const jobIdOf = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);

async function readBody(request: HttpRequest): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── POST /api/requestJobInfo ─────────────────────────────────────────────────
// Body: { jobId, question }. Job Board roles only (editJobs). The job must be one raised by staff and
// still open. The author is the verified token.

export async function requestJobInfo(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.editJobs.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const limited = checkRateLimit(`requestJobInfo:${identity.oid}`, { limit: 30, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  const body = await readBody(request);
  const jobId = jobIdOf(body?.jobId);
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (jobId === null) return { status: 400, jsonBody: { error: "jobId (number) is required" } };
  if (!question) return { status: 400, jsonBody: { error: "Write the question for the person who raised the job." } };
  if (question.length > QUESTION_MAX) return { status: 400, jsonBody: { error: `Keep the question to ${QUESTION_MAX} characters.` } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    const job = await executeQuery(
      connection,
      `SELECT j.JobID FROM dbo.Jobs j WHERE j.JobID = @JobID AND j.IsArchived = 0 AND j.Status <> N'Done'
         AND EXISTS (SELECT 1 FROM dbo.JobEvents rs WHERE rs.JobID = j.JobID AND rs.EventType = N'${RAISED_BY_STAFF_EVENT}')`,
      [{ name: "JobID", type: TYPES.Int, value: jobId }],
    );
    if (job.length === 0) return { status: 404, jsonBody: { error: "That job isn't open, or wasn't raised by a member of staff." } };
    await executeQuery(connection, INSERT_NOTE, [
      { name: "EventType", type: TYPES.NVarChar, value: INFO_REQUESTED_EVENT },
      { name: "JobID", type: TYPES.Int, value: jobId },
      { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
      { name: "Text", type: TYPES.NVarChar, value: question },
    ]);
    return { status: 200, jsonBody: { ok: true } };
  } catch (error) {
    context.error("requestJobInfo failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't send the question. Try again." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/replyToJobQuestion ─────────────────────────────────────────────
// Body: { jobId, text }. The caller must have raised the job (CreatedById = the verified oid) and the job
// must be live and not done. Facilities need not have asked anything: the raiser may add a note to their
// own job at any time while it is open. Written as the caller; never a body name.

export async function replyToJobQuestion(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.raiseJob.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const limited = checkRateLimit(`replyToJobQuestion:${identity.oid}`, { limit: 10, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs, "That is a lot of replies. Try again shortly.");

  const body = await readBody(request);
  const jobId = jobIdOf(body?.jobId);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (jobId === null) return { status: 400, jsonBody: { error: "jobId (number) is required" } };
  if (!text) return { status: 400, jsonBody: { error: "Write your reply first." } };
  if (text.length > REPLY_MAX) return { status: 400, jsonBody: { error: `Keep your reply to ${REPLY_MAX} characters.` } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    const job = await executeQuery(
      connection,
      `SELECT j.JobID,
              j.Status,
              (SELECT COUNT(*) FROM dbo.JobEvents r WHERE r.JobID = j.JobID AND r.EventType = N'${RAISER_REPLY_EVENT}') AS Replies
         FROM dbo.Jobs j WHERE j.JobID = @JobID AND j.CreatedById = @Oid AND j.IsArchived = 0`,
      [
        { name: "JobID", type: TYPES.Int, value: jobId },
        { name: "Oid", type: TYPES.NVarChar, value: identity.oid },
      ],
    );
    if (job.length === 0) return { status: 404, jsonBody: { error: "That job wasn't found, or isn't one you raised." } };
    if (job[0].Status === "Done") return { status: 409, jsonBody: { error: "This job is done, so it can't take more notes. Raise a new job if something is still wrong." } };
    if (Number(job[0].Replies) >= REPLIES_PER_JOB) return { status: 429, jsonBody: { error: "That's a lot of replies on one job. Call facilities." } };
    await executeQuery(connection, INSERT_NOTE, [
      { name: "EventType", type: TYPES.NVarChar, value: RAISER_REPLY_EVENT },
      { name: "JobID", type: TYPES.Int, value: jobId },
      { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
      { name: "Text", type: TYPES.NVarChar, value: text },
    ]);
    return { status: 200, jsonBody: { ok: true } };
  } catch (error) {
    context.error("replyToJobQuestion failed:", (error as Error).message);
    return { status: 500, jsonBody: { error: "Couldn't send your reply. Your words are still here. Try again." } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("requestJobInfo", { methods: ["POST"], authLevel: "anonymous", handler: requestJobInfo });
app.http("replyToJobQuestion", { methods: ["POST"], authLevel: "anonymous", handler: replyToJobQuestion });
