// GET /api/getJobDefaults and POST /api/setJobDefault: who a new job goes to when nobody is named, one setting per
// job kind (Admin > Job defaults). Gated by manageJobDefaults (action-roles). A change is ledgered with who and when,
// and carries the revision the screen showed: a stale save is a 409, never a silent overwrite. Nothing here moves an
// existing job. The reader is resolveDefaultAssignee (src/jobDefaultAssignee.ts).

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { assigneeRefusal } from "../assigneeCheck";
import { authorizeWrite, badRequest, conflict, inTransaction, readJsonBody, txFail, txOk } from "../assetRegisterSupport";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { errorMessage } from "../errorMessage";
import { ADMIN_KIND, JOB_KINDS, type JobKind } from "../jobKinds";
import { todayInDarwin } from "../darwinDate";
import { loadJobDefaults, resolveDefaultAssignee, type JobDefaultSetting } from "../jobDefaultAssignee";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";

export interface JobDefaultDto extends JobDefaultSetting {
  assigneeName: string | null;
}

async function withNames(connection: Parameters<typeof loadJobDefaults>[0], settings: JobDefaultSetting[]): Promise<JobDefaultDto[]> {
  const ids = [...new Set(settings.flatMap((s) => (s.assigneeUserId === null ? [] : [s.assigneeUserId])))];
  const names = new Map<number, string>();
  for (const id of ids) {
    const rows = await executeQuery(connection, "SELECT DisplayName FROM dbo.AppUsers WHERE UserID = @UserID", [{ name: "UserID", type: TYPES.Int, value: id }]);
    if (rows[0]) names.set(id, String(rows[0].DisplayName));
  }
  return settings.map((s) => ({ ...s, assigneeName: s.assigneeUserId === null ? null : (names.get(s.assigneeUserId) ?? null) }));
}

export async function getJobDefaults(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, ACTION_ROLES.manageJobDefaults.gate);
  if (!auth.ok) return auth.response;
  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    return { jsonBody: { defaults: await withNames(connection, await loadJobDefaults(connection)) }, status: 200 };
  } catch (error) {
    context.error("getJobDefaults failed:", errorMessage(error));
    return { jsonBody: { error: "The job defaults couldn't be loaded. Try again." }, status: 500 };
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function setJobDefault(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, ACTION_ROLES.manageJobDefaults.gate);
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(request);
  if (!body) return badRequest("JSON object required");
  const { assigneeUserId, kind, revision, useBuildingAllocation } = body;
  if (typeof kind !== "string" || !JOB_KINDS.includes(kind as JobKind)) return badRequest("kind must be facilities, maintenance or admin");
  if (assigneeUserId !== null && !(typeof assigneeUserId === "number" && Number.isInteger(assigneeUserId) && assigneeUserId > 0)) return badRequest("assigneeUserId must be a person or null");
  if (typeof useBuildingAllocation !== "boolean") return badRequest("useBuildingAllocation must be true or false");
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) return badRequest("revision must be the one the screen showed");
  // Facilities jobs always try the building's person first; Admin / Accounts jobs have no building allocation.
  const allocation = kind === "facilities" ? true : kind === ADMIN_KIND ? false : useBuildingAllocation;

  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    const conn = connection;
    const actor = await resolveLedgerActor(request, conn);
    if (!actor) return { jsonBody: { error: "Unauthorised" }, status: 401 };
    if (assigneeUserId !== null) {
      const refusal = await assigneeRefusal(conn, assigneeUserId);
      if (refusal) return { jsonBody: refusal, status: 422 };
    }
    const result = await inTransaction(conn, async () => {
      const rows = await executeQuery(conn, "SELECT AssigneeUserId, UseBuildingAllocation, Revision FROM dbo.JobDefaultAssignees WITH (UPDLOCK, HOLDLOCK) WHERE Kind = @Kind", [
        { name: "Kind", type: TYPES.NVarChar, value: kind },
      ]);
      const row = rows[0];
      if (Number(row?.Revision ?? 0) !== revision) return txFail(conflict("Someone else changed this default. Reload to see it."));
      const params = [
        { name: "Kind", type: TYPES.NVarChar, value: kind },
        { name: "Assignee", type: TYPES.Int, value: assigneeUserId },
        { name: "Alloc", type: TYPES.Bit, value: allocation },
        { name: "By", type: TYPES.NVarChar, value: auth.caller.name },
      ];
      if (row) {
        await executeQuery(conn, "UPDATE dbo.JobDefaultAssignees SET AssigneeUserId = @Assignee, UseBuildingAllocation = @Alloc, Revision = Revision + 1, UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @By WHERE Kind = @Kind", params);
      } else {
        await executeQuery(conn, "INSERT INTO dbo.JobDefaultAssignees (Kind, AssigneeUserId, UseBuildingAllocation, Revision, UpdatedBy) VALUES (@Kind, @Assignee, @Alloc, 1, @By)", params);
      }
      await record(conn, {
        action: "job_defaults.set",
        actor,
        after: { assigneeUserId, useBuildingAllocation: allocation },
        before: row ? { assigneeUserId: row.AssigneeUserId ?? null, useBuildingAllocation: Boolean(row.UseBuildingAllocation) } : { assigneeUserId: null, useBuildingAllocation: null },
        subject: { id: kind, type: "job_defaults" },
      });
      return txOk(true);
    });
    if (!result.ok) return result.response;
    return { jsonBody: { defaults: await withNames(conn, await loadJobDefaults(conn)) }, status: 200 };
  } catch (error) {
    context.error("setJobDefault failed:", errorMessage(error));
    return { jsonBody: { error: "The default couldn't be saved. Try again." }, status: 500 };
  } finally {
    if (connection) closeConnection(connection);
  }
}

/** GET /api/getDefaultJobAssignee?kind=&buildingId=: who the server would give a new job of this kind at this building to
 *  (the New job form shows it and says why). Read-only; the save still resolves it again, so a stale answer harms nothing. */
export async function getDefaultJobAssignee(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, ACTION_ROLES.editJobs.gate);
  if (!auth.ok) return auth.response;
  const kind = request.query.get("kind") ?? "facilities";
  if (!JOB_KINDS.includes(kind as JobKind)) return badRequest("kind must be facilities, maintenance or admin");
  const rawBuilding = request.query.get("buildingId");
  const buildingId = rawBuilding === null || rawBuilding === "" ? null : Number(rawBuilding);
  if (buildingId !== null && !Number.isInteger(buildingId)) return badRequest("buildingId must be a building");
  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    const owner = await resolveDefaultAssignee(connection, { buildingId, kind, today: todayInDarwin() });
    return { jsonBody: { assignee: owner }, status: 200 };
  } catch (error) {
    context.error("getDefaultJobAssignee failed:", errorMessage(error));
    return { jsonBody: { error: "The default couldn't be looked up. Try again." }, status: 500 };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getDefaultJobAssignee", { authLevel: "anonymous", handler: getDefaultJobAssignee, methods: ["GET"] });
app.http("getJobDefaults", { authLevel: "anonymous", handler: getJobDefaults, methods: ["GET"] });
app.http("setJobDefault", { authLevel: "anonymous", handler: setJobDefault, methods: ["POST"] });
