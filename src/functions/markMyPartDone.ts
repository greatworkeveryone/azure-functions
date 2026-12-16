// POST /api/markMyPartDone — the person a job is assigned to tells its owner their part is done.
// Body: { jobId, note? }. Only the assignee (the verified token against Jobs.AssignedToUserID), on an open job:
// 403 for anyone else, 409 once the job is done or archived. Writes one JobEvents row and raises one job.part_done
// notice to the person who raised the job (the escalation engine, so the notifier, the staging egress guard and
// the My work list apply). A second press within ten minutes writes and notifies nothing more. No status, no money.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { raise } from "../escalation/engine";
import "../escalation/adapters";
import { errorMessage } from "../errorMessage";
import { OWNER_PHRASE, PART_DONE_EVENT, PART_DONE_POLICY, PART_DONE_SUBJECT, PART_DONE_WINDOW_MINUTES, cleanPartDoneNote, partDoneEventText, partDoneVerdict } from "../jobPartDone";
import { resolveLedgerActor } from "../ledger/actor";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { Sentry } from "../sentry";

const JOB_SQL = `SELECT j.JobID, j.Status, j.IsArchived, j.AssignedToUserID, j.AssignedTo,
         me.UserID AS CallerUserID, owner.UserID AS OwnerUserID,
         (SELECT TOP (1) e.CreatedAt FROM dbo.JobEvents e WHERE e.JobID = j.JobID AND e.EventType = N'${PART_DONE_EVENT}'
            AND e.CreatedAt > DATEADD(MINUTE, -${PART_DONE_WINDOW_MINUTES}, SYSUTCDATETIME()) ORDER BY e.CreatedAt DESC) AS RecentAt
    FROM dbo.Jobs j
    LEFT JOIN dbo.AppUsers me ON me.EntraOid = @Oid
    LEFT JOIN dbo.AppUsers owner ON owner.EntraOid = j.CreatedById
   WHERE j.JobID = @JobID`;

const sendJson = (status: number, jsonBody: Record<string, unknown>): HttpResponseInit => ({ jsonBody, status });

export async function markMyPartDone(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, ACTION_ROLES.raiseJob.gate);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const limited = checkRateLimit(`markMyPartDone:${identity.oid}`, { limit: 20, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await request.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  const jobId = typeof body?.jobId === "number" && Number.isInteger(body.jobId) && body.jobId > 0 ? body.jobId : null;
  if (jobId === null) return sendJson(400, { error: "jobId (number) is required" });
  const note = cleanPartDoneNote(body?.note);
  if (!note.ok) return sendJson(400, { error: "Keep the note to 500 characters." });

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(connection, JOB_SQL, [
      { name: "JobID", type: TYPES.Int, value: jobId },
      { name: "Oid", type: TYPES.NVarChar, value: identity.oid },
    ]);
    const job = rows[0];
    if (!job) return sendJson(404, { error: "That job isn't in Floorplan." });
    const verdict = partDoneVerdict(
      { assignedToUserId: job.AssignedToUserID == null ? null : Number(job.AssignedToUserID), isArchived: Boolean(job.IsArchived), status: (job.Status as string | null) ?? null },
      job.CallerUserID == null ? null : Number(job.CallerUserID),
    );
    if (!verdict.ok) {
      return sendJson(verdict.status, { code: verdict.code, error: verdict.code === "not_assignee" ? "Only the person this job is assigned to can say their part is done." : "This job is already closed." });
    }
    const ownerUserId = job.OwnerUserID == null ? null : Number(job.OwnerUserID);
    const owner = ownerUserId !== null && ownerUserId !== Number(job.CallerUserID) ? ownerUserId : null;
    if (job.RecentAt) return sendJson(200, { alreadyTold: true, notified: owner !== null, ok: true, toldWho: owner !== null ? OWNER_PHRASE : null });

    await executeQuery(connection, "INSERT INTO dbo.JobEvents (JobID, CreatedBy, [Text], EventType) VALUES (@JobID, @CreatedBy, @Text, @EventType)", [
      { name: "JobID", type: TYPES.Int, value: jobId },
      { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
      { name: "Text", type: TYPES.NVarChar, value: partDoneEventText(note.note) },
      { name: "EventType", type: TYPES.NVarChar, value: PART_DONE_EVENT },
    ]);

    // After the event: a notice that cannot be written never undoes the note, and the person is told so.
    let notified = false;
    if (owner !== null) {
      try {
        const actor = await resolveLedgerActor(request, connection);
        if (actor) {
          await raise(connection, {
            actor,
            headline: `${identity.name} says their part is done`,
            note: note.note,
            policyKey: PART_DONE_POLICY,
            subjectId: String(jobId),
            subjectType: PART_DONE_SUBJECT,
            userTargets: [owner],
          });
          notified = true;
        }
      } catch (error) {
        context.warn(`markMyPartDone: no notice for job ${jobId}: ${errorMessage(error)}`);
        Sentry.captureException(error, { extra: { context: "markMyPartDone: raise", jobId } });
      }
    }
    return sendJson(200, { alreadyTold: false, notified, ok: true, toldWho: notified ? OWNER_PHRASE : null });
  } catch (error) {
    context.error("markMyPartDone failed:", (error as Error).message);
    return sendJson(500, { error: "Couldn't send that. Try again." });
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("markMyPartDone", { authLevel: "anonymous", handler: markMyPartDone, methods: ["POST"] });
