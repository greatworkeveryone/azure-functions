// ─────────────────────────────────────────────────────────────────────────────
// syncAllWorkRequests
// Fetches all WRs modified in the last 2 years from myBuildings (no per-building
// filter) and upserts them into SQL. Stamps WRsLastSyncedAt on every building
// row so the per-building cache in getWorkRequests knows the data is fresh.
//
// Runs:
//   - Daily at 02:00 UTC via timer trigger
//   - On demand via POST /api/syncAllWorkRequests (admin screen / manual trigger)
//     Pass ?force=true to reset to the full 2-year window regardless of last sync.
// ─────────────────────────────────────────────────────────────────────────────

import { app, HttpRequest, HttpResponseInit, InvocationContext, Timer } from "@azure/functions";
import { createRequestConnection, executeQuery, closeConnection } from "../db";
import { fetchWorkRequests } from "../mybuildings-client";
import { AppRole, extractToken, requireRole, unauthorizedResponse, errorResponse } from "../auth";
import { toMyBuildingsDate, TWO_YEARS_MS } from "../mybuildings-dates";
import { upsertWorkRequest } from "./workRequests";
import { assertResolvedWithinThreshold, resolveAll, warnOnUnexpectedChangeVolume } from "../sync-helpers";
import { Sentry } from "../sentry";
import { runTimer } from "../timerRuns";
import { errorMessage } from "../errorMessage";

// ── Core sync logic ───────────────────────────────────────────────────────────

async function runSync(token: string, force: boolean, context: InvocationContext): Promise<{ changed: number; total: number; syncFrom: string }> {
  const connection = await createRequestConnection(token);
  try {
    // Use the oldest WRsLastSyncedAt across all buildings as the incremental
    // from-date so no building is missed. Force resets to the 2-year window.
    let syncFrom: Date;
    if (force) {
      syncFrom = new Date(Date.now() - TWO_YEARS_MS);
    } else {
      const rows = await executeQuery(
        connection,
        "SELECT MIN(WRsLastSyncedAt) AS OldestSync FROM Buildings WHERE WRsLastSyncedAt IS NOT NULL"
      );
      const oldest: Date | null = rows[0]?.OldestSync ?? null;
      syncFrom = oldest ? new Date(oldest) : new Date(Date.now() - TWO_YEARS_MS);
    }

    const dateStr = toMyBuildingsDate(syncFrom);
    context.log(`syncAllWorkRequests: fetching WRs since ${dateStr} (force=${force})`);

    const workRequests = await fetchWorkRequests(`lastmodifieddate=${dateStr}`);
    context.log(`syncAllWorkRequests: fetched ${workRequests.length} work requests`);

    // myBuildings' list endpoint does not include BuildingID on each WR (only
    // BuildingName). Build a name→id lookup so we can backfill it on upsert.
    const buildingRows = await executeQuery(
      connection,
      "SELECT BuildingID, BuildingName FROM Buildings WHERE BuildingName IS NOT NULL"
    );
    const nameToId = new Map<string, number>(
      buildingRows.map((b: any) => [b.BuildingName, b.BuildingID])
    );

    const { resolved, unresolvedCount } = resolveAll(workRequests, { nameToId });
    if (unresolvedCount > 0) {
      context.log(`syncAllWorkRequests: ${unresolvedCount}/${workRequests.length} WRs could not be resolved to a BuildingID`);
    }
    assertResolvedWithinThreshold(unresolvedCount, workRequests.length);

    let inserted = 0;
    let changed = 0;
    for (const wr of resolved) {
      const outcome = await upsertWorkRequest(connection, wr);
      if (outcome === "inserted") inserted++;
      if (outcome !== "unchanged") changed++;
    }
    context.log(`syncAllWorkRequests: ${inserted} inserted, ${changed - inserted} changed, ${workRequests.length - changed} unchanged`);
    warnOnUnexpectedChangeVolume(context, "syncAllWorkRequests", { changed, inserted, total: workRequests.length, updated: changed - inserted });

    // Only stamp buildings that were already stamped. Never-synced buildings
    // (WRsLastSyncedAt IS NULL) must remain NULL so their first per-building
    // visit triggers a full 2-year pull.
    await executeQuery(
      connection,
      "UPDATE Buildings SET WRsLastSyncedAt=GETUTCDATE() WHERE WRsLastSyncedAt IS NOT NULL"
    );

    return { changed, total: workRequests.length, syncFrom: dateStr };
  } finally {
    closeConnection(connection);
  }
}

// ── Timer trigger — daily at 02:00 UTC ───────────────────────────────────────

// Opt-in, like every timer that writes: MYBUILDINGS_SYNC_ENABLED must equal "true" or the nightly mirror
// refresh does nothing (unset, "True", "1" are all off). It rewrites the WorkRequests mirror (Floorplan's own
// edits live in WorkRequestOverrides). The admin POST below is unaffected. On staging, config/stagingGuard.ts
// refuses every non-GET call to myBuildings; this timer only reads from it.
export async function syncAllWorkRequestsTimer(timer: Timer, context: InvocationContext): Promise<void> {
  if (process.env.MYBUILDINGS_SYNC_ENABLED !== "true") {
    context.log('syncAllWorkRequests timer: off (set MYBUILDINGS_SYNC_ENABLED=true to run it)');
    return;
  }
  if (timer.isPastDue) {
    context.warn("syncAllWorkRequests timer is past due — running now");
  }
  try {
    const token = process.env.MYBUILDINGS_BEARER_TOKEN!;
    const { changed, total, syncFrom } = await runSync(token, false, context);
    context.log(`syncAllWorkRequests timer complete: ${total} WRs upserted (${changed} changed) since ${syncFrom}`);
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("syncAllWorkRequests timer failed:", message);
    Sentry.captureException(error, { extra: { context: "syncAllWorkRequestsTimer failed" } });
    throw error;
  } finally {
    await Sentry.flush(2000);
  }
}

// ── HTTP trigger — admin / manual ─────────────────────────────────────────────

async function syncAllWorkRequestsHttp(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const forbidden = await requireRole(request, [AppRole.ADMIN]);
  if (forbidden) return forbidden;

  const force = request.query.get("force") === "true";

  try {
    const { changed, total, syncFrom } = await runSync(token, force, context);
    return {
      status: 200,
      jsonBody: { message: "Sync complete", total, changed, syncFrom, force },
    };
  } catch (error: any) {
    context.error("syncAllWorkRequests failed:", error.message);
    return errorResponse("Sync failed", error.message);
  }
}

app.timer("syncAllWorkRequestsTimer", {
  schedule: "0 0 2 * * *", // daily at 02:00 UTC
  handler: runTimer("syncAllWorkRequestsTimer", syncAllWorkRequestsTimer),
});

app.http("syncAllWorkRequests", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: syncAllWorkRequestsHttp,
});
