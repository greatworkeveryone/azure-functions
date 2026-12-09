import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { Connection, TYPES } from "tedious";
import { beginTransaction, closeConnection, commitTransaction, createRequestConnection, executeQuery, rollbackTransaction, SqlParam } from "../db";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { fetchWorkRequests, fetchWorkRequestById, createWorkRequest, bulkStatusUpdate, MyWorkRequest, BulkStatusUpdatePayload2Item, CreateWorkRequestPayload } from "../mybuildings-client";
import { ACTION_ROLES } from "../action-roles";
import { AppRole, extractToken, requireRole, unauthorizedResponse, errorResponse, verifiedIdentityFromRequest } from "../auth";
import { toMyBuildingsDate, TWO_YEARS_MS } from "../mybuildings-dates";
import { parseMoneyField } from "../money";
import { attemptKey, beginAttempt, callerOid, markCreated, markRefused, markUncertain } from "../workRequestCreateAttempts";
import { assertResolvedWithinThreshold, extractCreatedWorkRequestId, resolveAll } from "../sync-helpers";
import {
  MAX_LIST_ROWS,
  paginationSqlSuffix,
  parsePagination,
} from "../pagination";
import {
  buildOverlayUpsertSql,
  pickOverlayFields,
  WR_OVERLAY_JOIN,
  workRequestSelectColumns,
} from "../wr-overlay";

interface UpdateWorkRequestBody {
  WorkRequestID: number;
  LastModifiedDate?: string;
  StatusID?: number;
  WorkNotes?: string;
  TotalCost?: number;
}
interface UpdateWorkRequestLocalBody {
  WorkRequestID: number;
  [key: string]: unknown;
}
interface ResetWorkRequestLocalBody { WorkRequestID: number }

// Tweak this to control how long cached work requests are considered fresh
export const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ── Param helper ──────────────────────────────────────────────────────────────

function wrToParams(wr: MyWorkRequest) {
  return [
    { name: "WorkRequestID", type: TYPES.Int, value: wr.WorkRequestID ?? null },
    { name: "JobCode", type: TYPES.NVarChar, value: wr.JobCode ?? null },
    { name: "BuildingID", type: TYPES.Int, value: wr.BuildingID ?? null },
    { name: "BuildingName", type: TYPES.NVarChar, value: wr.BuildingName ?? null },
    { name: "LevelName", type: TYPES.NVarChar, value: wr.LevelName ?? null },
    { name: "TenantName", type: TYPES.NVarChar, value: wr.TenantName ?? null },
    { name: "Category", type: TYPES.NVarChar, value: wr.Category ?? null },
    { name: "Type", type: TYPES.NVarChar, value: wr.Type ?? null },
    { name: "SubType", type: TYPES.NVarChar, value: wr.SubType ?? null },
    { name: "StatusID", type: TYPES.Int, value: wr.StatusID ?? null },
    { name: "Status", type: TYPES.NVarChar, value: wr.Status ?? null },
    { name: "Priority", type: TYPES.NVarChar, value: wr.Priority ?? null },
    { name: "Details", type: TYPES.NVarChar, value: wr.Details ?? null },
    { name: "ExactLocation", type: TYPES.NVarChar, value: wr.ExactLocation ?? null },
    { name: "ContactName", type: TYPES.NVarChar, value: wr.ContactName ?? null },
    { name: "ContactPhone", type: TYPES.NVarChar, value: wr.ContactPhone ?? null },
    { name: "ContactEmail", type: TYPES.NVarChar, value: wr.ContactEmail ?? null },
    { name: "AssignedTo", type: TYPES.NVarChar, value: wr.AssignedTo ?? null },
    { name: "TotalCost", type: TYPES.Decimal, value: wr.TotalCost ?? null },
    { name: "CostNotToExceed", type: TYPES.Decimal, value: wr.CostNotToExceed ?? null },
    { name: "WorkBeganDate", type: TYPES.NVarChar, value: wr.WorkBeganDate ?? null },
    { name: "ExpectedCompletionDate", type: TYPES.NVarChar, value: wr.ExpectedCompletionDate ?? null },
    { name: "ActualCompletionDate", type: TYPES.NVarChar, value: wr.ActualCompletionDate ?? null },
    { name: "LastModifiedDate", type: TYPES.NVarChar, value: wr.LastModifiedDate ?? null },
    { name: "WorkNotes", type: TYPES.NVarChar, value: wr.WorkNotes ?? null },
    { name: "PersonAffected", type: TYPES.NVarChar, value: wr.PersonAffected ?? null },
  ];
}

// ── DB upsert helper ──────────────────────────────────────────────────────────
// Uses MERGE so each WR is one round-trip instead of SELECT + UPDATE/INSERT.

export type UpsertOutcome = "inserted" | "changed" | "unchanged";

// BL-10: a building, tenant or contact name that comes back blank keeps the stored one. The outcome says
// whether the row was new, differed in what myBuildings last modified or its status/building/tenant/contact,
// or only had its sync stamp refreshed, so the sync can report changed-row counts.
export async function upsertWorkRequest(connection: Connection, wr: MyWorkRequest): Promise<UpsertOutcome> {
  const rows = await executeQuery(connection,
    `MERGE INTO WorkRequests WITH (HOLDLOCK) AS target
     USING (SELECT @WorkRequestID AS WorkRequestID) AS source
       ON target.WorkRequestID = source.WorkRequestID
     WHEN MATCHED THEN
       UPDATE SET
         JobCode=@JobCode,
         BuildingID=COALESCE(@BuildingID, target.BuildingID),
         BuildingName=COALESCE(NULLIF(LTRIM(RTRIM(@BuildingName)), ''), target.BuildingName),
         LevelName=@LevelName, TenantName=COALESCE(NULLIF(LTRIM(RTRIM(@TenantName)), ''), target.TenantName), Category=@Category,
         Type=@Type, SubType=@SubType, StatusID=@StatusID, Status=@Status,
         Priority=@Priority, Details=@Details, ExactLocation=@ExactLocation,
         ContactName=COALESCE(NULLIF(LTRIM(RTRIM(@ContactName)), ''), target.ContactName), ContactPhone=@ContactPhone, ContactEmail=@ContactEmail,
         AssignedTo=@AssignedTo, TotalCost=@TotalCost, CostNotToExceed=@CostNotToExceed,
         WorkBeganDate=@WorkBeganDate, ExpectedCompletionDate=@ExpectedCompletionDate,
         ActualCompletionDate=@ActualCompletionDate, LastModifiedDate=@LastModifiedDate,
         WorkNotes=@WorkNotes, PersonAffected=@PersonAffected,
         LastSyncedAt=GETUTCDATE(), UpdatedAt=GETUTCDATE()
     WHEN NOT MATCHED THEN
       INSERT (WorkRequestID, JobCode, BuildingID, BuildingName,
               LevelName, TenantName, Category, Type, SubType, StatusID, Status,
               Priority, Details, ExactLocation, ContactName, ContactPhone, ContactEmail,
               AssignedTo, TotalCost, CostNotToExceed, WorkBeganDate, ExpectedCompletionDate,
               ActualCompletionDate, LastModifiedDate, WorkNotes, PersonAffected,
               LastSyncedAt, CreatedAt, UpdatedAt)
       VALUES (@WorkRequestID, @JobCode, @BuildingID, @BuildingName,
               @LevelName, @TenantName, @Category, @Type, @SubType, @StatusID, @Status,
               @Priority, @Details, @ExactLocation, @ContactName, @ContactPhone, @ContactEmail,
               @AssignedTo, @TotalCost, @CostNotToExceed, @WorkBeganDate, @ExpectedCompletionDate,
               @ActualCompletionDate, @LastModifiedDate, @WorkNotes, @PersonAffected,
               GETUTCDATE(), GETUTCDATE(), GETUTCDATE())
     OUTPUT $action AS MergeAction,
            CASE WHEN $action = 'UPDATE' AND (
              ISNULL(CONVERT(nvarchar(4000), deleted.LastModifiedDate), N'') = ISNULL(CONVERT(nvarchar(4000), inserted.LastModifiedDate), N'')
              AND ISNULL(CONVERT(nvarchar(4000), deleted.StatusID), N'') = ISNULL(CONVERT(nvarchar(4000), inserted.StatusID), N'')
              AND ISNULL(CONVERT(nvarchar(4000), deleted.BuildingName), N'') = ISNULL(CONVERT(nvarchar(4000), inserted.BuildingName), N'')
              AND ISNULL(CONVERT(nvarchar(4000), deleted.TenantName), N'') = ISNULL(CONVERT(nvarchar(4000), inserted.TenantName), N'')
              AND ISNULL(CONVERT(nvarchar(4000), deleted.ContactName), N'') = ISNULL(CONVERT(nvarchar(4000), inserted.ContactName), N'')
            ) THEN 0 ELSE 1 END AS RowChanged;`,
    wrToParams(wr)
  );
  const out = rows[0];
  if (!out) return "unchanged";
  if (out.MergeAction === "INSERT") return "inserted";
  return Number(out.RowChanged) === 1 ? "changed" : "unchanged";
}

// ── GET /api/getWorkRequests?buildingId=xxx[&statusId=x][&category=x][&force=true][&unlinkedOnly=true] ──
// `unlinkedOnly=true` excludes any WR that already has a Job pointing at it —
// used by the Incoming screen so triaged WRs disappear from the inbox once
// they've been promoted. The filter is a NOT EXISTS against Jobs.WorkRequestID
// so the result stays correct the instant a Job is created.

/** A whole number from a query string ("12", "-3"); null for anything else ("1&x=2", "12abc", "1.5"). */
export function parseIntegerParam(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || !/^-?\d{1,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

async function getWorkRequests(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [
    AppRole.FACILITIES,
    AppRole.FACILITIES_APPROVAL,
    AppRole.ACCOUNTS,
    AppRole.ACCOUNTS_APPROVAL,
  ]);
  if (denied) return denied;

  const buildingId = request.query.get("buildingId");
  const statusId = request.query.get("statusId");
  const category = request.query.get("category");
  const force = request.query.get("force") === "true";
  const unlinkedOnly = request.query.get("unlinkedOnly") === "true";

  // Validated before it is bound to SQL or sent upstream to myBuildings.
  const buildingNumber = buildingId ? parseIntegerParam(buildingId) : null;
  if (buildingId && buildingNumber === null) return { status: 400, jsonBody: { error: "buildingId must be a whole number" } };
  const statusNumber = statusId ? parseIntegerParam(statusId) : null;
  if (statusId && statusNumber === null) return { status: 400, jsonBody: { error: "statusId must be a whole number" } };

  const unlinkedClause = unlinkedOnly
    ? " AND NOT EXISTS (SELECT 1 FROM Jobs j WHERE j.WorkRequestID = wr.WorkRequestID)"
    : "";

  const pagination = parsePagination(request.query);
  const topClause = pagination.active ? "" : `TOP ${MAX_LIST_ROWS} `;
  const paginationSuffix = paginationSqlSuffix(pagination);

  let connection;
  try {
    connection = await createRequestConnection(token);

    // No buildingId — return all WRs from DB. On force=true also sync all
    // buildings using lastmodifieddate so the dashboard data stays current.
    if (!buildingId) {
      if (force) {
        // Use the oldest WRsLastSyncedAt across all buildings as the sync-from
        // date, so any building that has fallen behind gets caught up.
        const globalSyncRows = await executeQuery(
          connection,
          "SELECT MIN(WRsLastSyncedAt) AS OldestSync FROM Buildings WHERE WRsLastSyncedAt IS NOT NULL"
        );
        const oldest: Date | null = globalSyncRows[0]?.OldestSync ?? null;
        const syncFrom = oldest ? new Date(oldest) : new Date(Date.now() - TWO_YEARS_MS);
        const dateStr = toMyBuildingsDate(syncFrom);
        context.log(`Force-syncing all WRs from myBuildings since ${dateStr}`);
        const workRequests = await fetchWorkRequests(new URLSearchParams({ lastmodifieddate: dateStr }).toString());
        context.log(`Fetched ${workRequests.length} work requests from myBuildings`);

        // myBuildings' list endpoint does not include BuildingID on each WR
        // (only BuildingName). Build a name→id lookup so we can backfill it.
        const buildingRows = await executeQuery(
          connection,
          "SELECT BuildingID, BuildingName FROM Buildings WHERE BuildingName IS NOT NULL"
        );
        const nameToId = new Map<string, number>(
          buildingRows.map((b) => [b.BuildingName as string, b.BuildingID as number])
        );

        const { resolved, unresolvedCount } = resolveAll(workRequests, { nameToId });
        if (unresolvedCount > 0) {
          context.log(`Warning: ${unresolvedCount}/${workRequests.length} WRs could not be resolved to a BuildingID by name`);
        }
        assertResolvedWithinThreshold(unresolvedCount, workRequests.length);

        for (const wr of resolved) {
          await upsertWorkRequest(connection, wr);
        }
        // Only stamp buildings that were already stamped. Never-synced buildings
        // (WRsLastSyncedAt IS NULL) must remain NULL so their first per-building
        // visit triggers a full 2-year pull — the bulk sync uses an incremental
        // lastmodifieddate window that would miss their older WRs.
        await executeQuery(
          connection,
          "UPDATE Buildings SET WRsLastSyncedAt=GETUTCDATE() WHERE WRsLastSyncedAt IS NOT NULL"
        );
      }

      let whereSqlA = `1=1${unlinkedClause}`;
      const params: SqlParam[] = [];
      if (statusId) {
        whereSqlA += " AND StatusID = @StatusID";
        params.push({ name: "StatusID", type: TYPES.Int, value: (statusNumber as number) });
      }
      if (category) {
        whereSqlA += " AND Category = @Category";
        params.push({ name: "Category", type: TYPES.NVarChar, value: category });
      }
      const sqlA = `SELECT ${topClause}${workRequestSelectColumns()}
        FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE ${whereSqlA}
        ORDER BY WorkRequestID DESC${paginationSuffix}`;
      const rows = await executeQuery(connection, sqlA, params);

      let totalA = rows.length;
      if (pagination.active) {
        const totalRows = await executeQuery(
          connection,
          `SELECT COUNT(*) AS Total FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE ${whereSqlA}`,
          params,
        );
        totalA = (totalRows[0]?.Total as number) ?? rows.length;
      }

      const truncatedA = !pagination.active && rows.length >= MAX_LIST_ROWS;
      if (truncatedA) {
        context.warn(`getWorkRequests (all-buildings): hit MAX_LIST_ROWS ceiling (${MAX_LIST_ROWS})`);
      }

      return {
        status: 200,
        jsonBody: {
          workRequests: rows,
          count: rows.length,
          fromCache: !force,
          total: totalA,
          truncated: truncatedA,
          ...(pagination.active ? { page: pagination.page, pageSize: pagination.pageSize } : {}),
        },
      };
    }

    // Per-building sync — check staleness
    const buildingRows = await executeQuery(
      connection,
      "SELECT WRsLastSyncedAt FROM Buildings WHERE BuildingID = @BuildingID",
      [{ name: "BuildingID", type: TYPES.Int, value: (buildingNumber as number) }]
    );

    const lastSynced: Date | null = buildingRows[0]?.WRsLastSyncedAt ?? null;
    const isStale = !lastSynced || (Date.now() - new Date(lastSynced).getTime() > CACHE_TTL_MS);

    // Manual buildings (negative IDs, migration 093) don't exist in myBuildings.
    const isManualBuilding = (buildingNumber as number) <= 0;

    if (!isManualBuilding && (force || isStale)) {
      // Both force and incremental syncs use lastmodifieddate to avoid pulling
      // the entire WR history. Force sync resets to the 2-year default window;
      // incremental sync uses the last-synced timestamp for minimal fetching.
      const syncFrom = (force || !lastSynced)
        ? new Date(Date.now() - TWO_YEARS_MS)
        : new Date(lastSynced);
      const syncParams = new URLSearchParams({
        buildingID: String(buildingNumber),
        lastmodifieddate: toMyBuildingsDate(syncFrom),
      }).toString();
      context.log(`Syncing WRs from myBuildings: building=${buildingId}, params=${syncParams}`);
      const workRequests = await fetchWorkRequests(syncParams);
      context.log(`Fetched ${workRequests.length} work requests from myBuildings`);

      // myBuildings' list endpoint omits BuildingID on WR records. Since we
      // know the building for this sync, backfill it so the DB row is queryable.
      const { resolved } = resolveAll(workRequests, { fallbackId: (buildingNumber as number) });
      for (const wr of resolved) {
        await upsertWorkRequest(connection, wr);
      }

      // Stamp the sync time on the building row
      await executeQuery(
        connection,
        "UPDATE Buildings SET WRsLastSyncedAt=GETUTCDATE() WHERE BuildingID=@BuildingID",
        [{ name: "BuildingID", type: TYPES.Int, value: (buildingNumber as number) }]
      );
    } else {
      context.log(`Returning cached WRs for building ${buildingId} (last synced: ${lastSynced})`);
    }

    // Return from DB with optional filters
    let whereSqlB = `wr.BuildingID = @BuildingID${unlinkedClause}`;
    const params: SqlParam[] = [{ name: "BuildingID", type: TYPES.Int, value: (buildingNumber as number) }];

    if (statusId) {
      whereSqlB += " AND StatusID = @StatusID";
      params.push({ name: "StatusID", type: TYPES.Int, value: (statusNumber as number) });
    }
    if (category) {
      whereSqlB += " AND Category = @Category";
      params.push({ name: "Category", type: TYPES.NVarChar, value: category });
    }

    const sqlB = `SELECT ${topClause}${workRequestSelectColumns()}
      FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE ${whereSqlB}
      ORDER BY WorkRequestID DESC${paginationSuffix}`;
    const rows = await executeQuery(connection, sqlB, params);

    let totalB = rows.length;
    if (pagination.active) {
      const totalRows = await executeQuery(
        connection,
        `SELECT COUNT(*) AS Total FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE ${whereSqlB}`,
        params,
      );
      totalB = (totalRows[0]?.Total as number) ?? rows.length;
    }

    const truncatedB = !pagination.active && rows.length >= MAX_LIST_ROWS;
    if (truncatedB) {
      context.warn(`getWorkRequests (per-building): hit MAX_LIST_ROWS ceiling (${MAX_LIST_ROWS})`);
    }

    return {
      status: 200,
      jsonBody: {
        workRequests: rows,
        count: rows.length,
        fromCache: !force && !isStale,
        total: totalB,
        truncated: truncatedB,
        ...(pagination.active ? { page: pagination.page, pageSize: pagination.pageSize } : {}),
      },
    };
  } catch (error: any) {
    context.error("getWorkRequests failed:", error.message);
    return errorResponse("Query failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getWorkRequest?workRequestId=xxx ─────────────────────────────────
// Live-checks a single WR from myBuildings and upserts if changed.
// Returns { workRequest, changed } so the client knows whether to show an alert.

async function getWorkRequest(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [
    AppRole.FACILITIES,
    AppRole.FACILITIES_APPROVAL,
    AppRole.ACCOUNTS,
    AppRole.ACCOUNTS_APPROVAL,
  ]);
  if (denied) return denied;

  const workRequestId = request.query.get("workRequestId");
  if (!workRequestId) {
    return { status: 400, jsonBody: { error: "workRequestId is required" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);

    // Get the DB snapshot for comparison
    const existing = await executeQuery(
      connection,
      `SELECT ${workRequestSelectColumns()} FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE wr.WorkRequestID = @WorkRequestID`,
      [{ name: "WorkRequestID", type: TYPES.Int, value: parseInt(workRequestId) }]
    );

    const dbLastModified = existing[0]?.LastModifiedDate ?? null;

    // Live fetch from myBuildings
    const liveWr = await fetchWorkRequestById(parseInt(workRequestId));
    if (!liveWr) {
      return { status: 404, jsonBody: { error: "Work request not found in myBuildings" } };
    }

    const changed = liveWr.LastModifiedDate !== dbLastModified;

    if (changed) {
      context.log(`WR ${workRequestId} changed (db: ${dbLastModified}, live: ${liveWr.LastModifiedDate}), upserting`);
      await upsertWorkRequest(connection, liveWr);
    }

    return {
      status: 200,
      jsonBody: {
        workRequest: changed ? liveWr : (existing[0] ?? liveWr),
        changed,
      },
    };
  } catch (error: any) {
    context.error("getWorkRequest failed:", error.message);
    return errorResponse("Fetch failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/updateWorkRequest ───────────────────────────────────────────────
// Writes via myBuildings bulkStatusUpdate. Checks LastModifiedDate first —
// returns 409 with currentState if another user has saved since the client loaded.

async function updateWorkRequest(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  let connection;
  try {
    const body = await request.json() as UpdateWorkRequestBody;
    const { WorkRequestID, LastModifiedDate: clientLastModified } = body;

    if (!WorkRequestID) {
      return { status: 400, jsonBody: { error: "WorkRequestID is required" } };
    }

    connection = await createRequestConnection(token);

    // Read current DB state for conflict check
    const existing = await executeQuery(
      connection,
      `SELECT ${workRequestSelectColumns()} FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE wr.WorkRequestID = @WorkRequestID`,
      [{ name: "WorkRequestID", type: TYPES.Int, value: WorkRequestID }]
    );

    if (existing.length === 0) {
      return { status: 404, jsonBody: { error: "Work request not found" } };
    }

    const dbLastModified = existing[0].LastModifiedDate;

    // 409 Conflict — another user has saved since this client loaded.
    // Normalise both sides to ISO strings before comparing: tedious returns
    // DATETIME2 as a JS Date, but the client sends the same value back as the
    // string it received from a previous response (JSON.stringify serialises
    // Date → ISO string). Without this coercion every first call would 409
    // because Date !== string.
    const dbIso =
      dbLastModified instanceof Date
        ? dbLastModified.toISOString()
        : dbLastModified ?? null;
    if (dbIso && clientLastModified && dbIso !== clientLastModified) {
      context.log(`WR ${WorkRequestID} conflict: client=${clientLastModified}, db=${dbIso}`);
      return {
        status: 409,
        jsonBody: {
          error: "This work request was modified by another user since you opened it.",
          currentState: existing[0],
        },
      };
    }

    // Write to myBuildings via bulkStatusUpdate (the only supported write endpoint).
    // Only include fields that are actually being changed. myBuildings rejects
    // the payload with "unable to deserialise" if we send TotalCost: null for a
    // WR that has no cost set, so omit it entirely when absent.
    const bulkItem: BulkStatusUpdatePayload2Item = {
      WorkRequestID,
      NewStatusID: body.StatusID ?? existing[0].StatusID,
      Comment: body.WorkNotes ?? "",
    };
    const resolvedCost = body.TotalCost ?? existing[0].TotalCost;
    if (resolvedCost !== null && resolvedCost !== undefined) {
      bulkItem.TotalCost = Number(resolvedCost);
    }

    context.log(`Updating WR ${WorkRequestID} via myBuildings bulkStatusUpdate`);
    const answer = await bulkStatusUpdate([bulkItem]);
    if (answer?.outcome === "failed") throw new Error("myBuildings refused the update");

    // Re-fetch from myBuildings so our DB and response have the new LastModifiedDate
    const updated = await fetchWorkRequestById(WorkRequestID);
    if (updated) {
      await upsertWorkRequest(connection, updated);
    }

    return {
      status: 200,
      jsonBody: { message: "Work request updated", workRequest: updated ?? existing[0] },
    };
  } catch (error: any) {
    context.error("updateWorkRequest failed:", error.message);
    return errorResponse("Update failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/createWorkRequest ───────────────────────────────────────────────
// Creates the WR in myBuildings, fetches the fresh record back (so we have
// the authoritative WorkRequestID and LastModifiedDate), upserts it into SQL,
// and returns the AzureSqlWorkRequest row the frontend expects. Facilities
// managers, admin and directors (ACTION_ROLES.createWorkRequest): Job Intake
// offers New request to exactly those roles.

async function handleCreateWorkRequest(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.createWorkRequest.gate);
  if (denied) return denied;

  let connection;
  try {
    const body = await request.json() as CreateWorkRequestPayload;
    const key = attemptKey(callerOid(token), body);
    const check = beginAttempt(key);
    if (check.kind === "wait") {
      return {
        status: 409,
        jsonBody: {
          error: check.reason === "inflight"
            ? "This request is already being sent to myBuildings. Wait a moment before trying again."
            : "The last attempt to send this request got no answer, so it may already exist in myBuildings. Check there before sending it again.",
        },
      };
    }

    let newId: number | null | undefined;
    if (check.kind === "reuse") {
      context.log(`createWorkRequest: retry of an earlier attempt, reusing WR ${check.id}`);
      newId = check.id;
    } else {
      context.log("Creating work request via myBuildings API...");
      let result: unknown;
      try {
        result = await createWorkRequest(body);
      } catch (err) {
        // An HTTP answer means myBuildings refused it; no answer means it may have been made.
        if (err instanceof Error && err.message.startsWith("myBuildings API error")) markRefused(key);
        else markUncertain(key);
        throw err;
      }
      newId = extractCreatedWorkRequestId(result);
      if (!newId) {
        markUncertain(key);
        context.error("createWorkRequest: no WorkRequestID in response", JSON.stringify(result));
        return errorResponse("Create failed", "myBuildings did not return a WorkRequestID");
      }
      markCreated(key, newId);
    }

    // Fetch the authoritative record back. The request already exists, so a failure here is a retry
    // that reuses this id, never a second create.
    const fresh = await fetchWorkRequestById(newId);
    if (!fresh) {
      return errorResponse("Create failed", `myBuildings returned id ${newId} but fetchById yielded nothing`);
    }

    // Resolve BuildingID (myBuildings list omits it; payload may have it)
    connection = await createRequestConnection(token);
    let buildingId: number | undefined = fresh.BuildingID ?? (typeof body.BuildingID === "number" ? body.BuildingID : undefined);
    if (!buildingId && fresh.BuildingName) {
      const rows = await executeQuery(
        connection,
        "SELECT BuildingID FROM Buildings WHERE BuildingName = @BuildingName",
        [{ name: "BuildingName", type: TYPES.NVarChar, value: fresh.BuildingName }]
      );
      if (rows[0]) buildingId = rows[0].BuildingID;
    }

    const toUpsert = { ...fresh, BuildingID: buildingId ?? fresh.BuildingID };
    await upsertWorkRequest(connection, toUpsert);

    // Read back the full SQL row so the frontend gets CreatedAt/LastSyncedAt
    const stored = await executeQuery(
      connection,
      `SELECT ${workRequestSelectColumns()} FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE wr.WorkRequestID = @WorkRequestID`,
      [{ name: "WorkRequestID", type: TYPES.Int, value: newId }]
    );

    return {
      status: 200,
      jsonBody: { message: "Work request created", workRequest: stored[0] ?? toUpsert },
    };
  } catch (error: any) {
    context.error("Create failed:", error.message);
    return errorResponse("Create failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/updateWorkRequestLocal ──────────────────────────────────────────
// Writes to WorkRequestOverrides only. Never calls myBuildings. Any subset of
// overlay columns can be sent; nulls explicitly clear an override; absent keys
// keep whatever the existing override had.

async function updateWorkRequestLocal(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  // UpdatedBy is an audit column — stamped from the verified token (SEC-23).
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as UpdateWorkRequestLocalBody;
    const { WorkRequestID, ...fields } = body ?? {};
    if (!WorkRequestID || typeof WorkRequestID !== "number") {
      return { status: 400, jsonBody: { error: "WorkRequestID (number) is required" } };
    }

    // Only accept known overlay columns; ignore anything else the client sent.
    const accepted = pickOverlayFields(fields);

    // Money columns go through the shared parser: tedious would bind "1,500" as 1 and "12abc" as 12.
    for (const column of ["TotalCost", "CostNotToExceed"] as const) {
      if (!(column in accepted)) continue;
      const parsed = parseMoneyField(accepted[column], column);
      if (!parsed.ok) return { status: 400, jsonBody: { error: parsed.error } };
      accepted[column] = parsed.value ?? null;
    }

    // Guard: refuse empty-body calls. Otherwise an empty MERGE would still
    // insert a ghost override row and bump LastModifiedDate without any real
    // change — breaks stalled-detection in weird ways.
    if (Object.keys(accepted).length === 0) {
      return {
        status: 400,
        jsonBody: { error: "No overlay columns provided — nothing to update" },
      };
    }

    connection = await createRequestConnection(token);

    const presentColumns = Object.keys(accepted);
    const sql = buildOverlayUpsertSql(presentColumns);

    const params: SqlParam[] = [
      { name: "WorkRequestID", type: TYPES.Int, value: WorkRequestID },
      { name: "UpdatedBy", type: TYPES.NVarChar, value: identity.name },
    ];
    for (const [k, v] of Object.entries(accepted)) {
      const isNumeric = k === "TotalCost" || k === "CostNotToExceed";
      params.push({
        name: k,
        type: isNumeric ? TYPES.Decimal : TYPES.NVarChar,
        value: v ?? null,
      });
    }

    await executeQuery(connection, sql, params);

    // Read back the merged WR so the frontend can update its cache in place
    const stored = await executeQuery(
      connection,
      `SELECT ${workRequestSelectColumns()} FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE wr.WorkRequestID = @WorkRequestID`,
      [{ name: "WorkRequestID", type: TYPES.Int, value: WorkRequestID }],
    );

    if (stored.length === 0) {
      return { status: 404, jsonBody: { error: "Work request not found" } };
    }
    return { status: 200, jsonBody: { workRequest: stored[0] } };
  } catch (error: any) {
    context.error("updateWorkRequestLocal failed:", error.message);
    return errorResponse("Update failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/resetWorkRequestLocal ───────────────────────────────────────────
// Deletes the overlay row so the WR reverts to pure myBuildings values. The row is
// ledgered first (before values), in the same transaction.

async function resetWorkRequestLocal(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  let connection;
  try {
    const body = (await request.json()) as ResetWorkRequestLocalBody;
    const { WorkRequestID } = body ?? {};
    if (!WorkRequestID || typeof WorkRequestID !== "number") {
      return { status: 400, jsonBody: { error: "WorkRequestID (number) is required" } };
    }
    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    // The overrides hold values typed in Floorplan (costs, notes) that exist nowhere else, so what is
    // removed is read under lock and ledgered in the same transaction as the delete (BL-9).
    await beginTransaction(connection);
    try {
      const removed = await executeQuery(
        connection,
        "SELECT * FROM WorkRequestOverrides WITH (UPDLOCK, HOLDLOCK) WHERE WorkRequestID = @WorkRequestID",
        [{ name: "WorkRequestID", type: TYPES.Int, value: WorkRequestID }],
      );
      if (removed.length > 0) {
        await record(connection, {
          action: "work_request.reset_local",
          actor,
          before: removed[0],
          subject: { id: WorkRequestID, type: "work_request" },
        });
      }
      await executeQuery(
        connection,
        "DELETE FROM WorkRequestOverrides WHERE WorkRequestID = @WorkRequestID",
        [{ name: "WorkRequestID", type: TYPES.Int, value: WorkRequestID }],
      );
      await commitTransaction(connection);
    } catch (error) {
      await rollbackTransaction(connection).catch(() => {});
      throw error;
    }
    const stored = await executeQuery(
      connection,
      `SELECT ${workRequestSelectColumns()} FROM WorkRequests wr ${WR_OVERLAY_JOIN} WHERE wr.WorkRequestID = @WorkRequestID`,
      [{ name: "WorkRequestID", type: TYPES.Int, value: WorkRequestID }],
    );
    if (stored.length === 0) {
      return { status: 404, jsonBody: { error: "Work request not found" } };
    }
    return { status: 200, jsonBody: { workRequest: stored[0] } };
  } catch (error: any) {
    context.error("resetWorkRequestLocal failed:", error.message);
    return errorResponse("Reset failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getWorkRequests", { methods: ["GET"], authLevel: "anonymous", handler: getWorkRequests });
app.http("getWorkRequest", { methods: ["GET"], authLevel: "anonymous", handler: getWorkRequest });
app.http("updateWorkRequest", { methods: ["POST"], authLevel: "anonymous", handler: updateWorkRequest });
app.http("createWorkRequest", { methods: ["POST"], authLevel: "anonymous", handler: handleCreateWorkRequest });
app.http("updateWorkRequestLocal", { methods: ["POST"], authLevel: "anonymous", handler: updateWorkRequestLocal });
app.http("resetWorkRequestLocal", { methods: ["POST"], authLevel: "anonymous", handler: resetWorkRequestLocal });
