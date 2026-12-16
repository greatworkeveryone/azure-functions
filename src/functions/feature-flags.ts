// src/functions/feature-flags.ts
//
// Staged-rollout gates: which modules each role can see, edited from the
// Admin → Features console in the frontend. Rows only ever NARROW what the
// capability map already permits — the frontend fails open to its code
// defaults when this endpoint is unreachable, so flags are a rollout tool,
// not a security boundary. Enforcement stays on each endpoint's role gate.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { authorizeWrite, badRequest, inTransaction, readJsonBody, txOk } from "../assetRegisterSupport";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { errorMessage } from "../errorMessage";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import {
  AppRole,
  errorResponse,
  extractToken,
  requireRole,
  unauthorizedResponse,
  userInfoFromToken,
} from "../auth";

const VISIBILITIES = ["enabled", "preview", "hidden"] as const;

// Mirror of AppRole values + FeatureKey in command-centre src/constants —
// an allowlist rather than free text, because a typo'd row gates nothing
// while quietly reading as "configured".
const ROLE_NAMES: readonly string[] = Object.values(AppRole);
const FEATURE_KEYS = [
  "absenceCover", "activity", "aiAssist", "aiDocumentExtraction", "assets", "comms", "complianceReport",
  "contractorSuggestions", "decisionJobs", "directorsDesk", "documentation", "emailBroadcast", "emailScreening", "emailSending", "escalations",
  "finance", "flaggedIncoming", "guidedHelp", "inboundTriage", "incoming", "inspectionCapture", "inspectionJobSuggestions", "inspections", "jobs", "keys",
  "leaseEvents", "libraryAsk", "maintenance", "maintenanceSpendReport", "majorEvents", "offlineInspections", "payroll", "procedures",
  "quotes", "recurringFaults", "rentReviews", "teamsAlerts", "tenancySchedule",
  "tenancyScheduleReport", "tenancyVacancies", "timesheets", "usageAnalytics",
] as const;

// The mapped flag list is the same for everyone who passes the role check, so one copy is held in this Function
// instance for 30 seconds (EFF-3). Another instance may serve a copy up to 30 s old: flags are a rollout tool, not a
// boundary (see the header). Only flags are cached here, never roles, approval limits or anything that gates money
// or access. An edit clears this instance's copy at once.
const FLAGS_TTL_MS = 30_000;
let flagsCache: { expiresAt: number; flags: unknown[] } | null = null;

/** Drops this instance's cached flags; an edit calls it, and tests do. */
export function clearFeatureFlagCache(): void {
  flagsCache = null;
}

export async function getFeatureFlags(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  // Authorisation, not just token presence. Before handlers stopped connecting
  // as the caller, Azure SQL validated this token for us; now nothing else does.
  const denied = await requireRole(request, [AppRole.USER]);
  if (denied) return denied;

  if (flagsCache && Date.now() < flagsCache.expiresAt) return { status: 200, jsonBody: { featureFlags: flagsCache.flags } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(
      connection,
      `SELECT FeatureKey, RoleName, Visibility, UpdatedAt, UpdatedBy FROM dbo.FeatureFlags`,
    );

    const featureFlags = rows
      // A row with an unrecognised visibility would resolve to "hidden" on the
      // client and silently remove a module from everyone holding that role —
      // drop it so a bad hand-edit degrades to the code default instead.
      .filter((row) => VISIBILITIES.includes(String(row.Visibility) as never))
      .map((row) => ({
        featureKey: String(row.FeatureKey),
        roleName: String(row.RoleName).trim().toLowerCase(),
        updatedAt: row.UpdatedAt ? new Date(row.UpdatedAt as Date).toISOString() : undefined,
        updatedBy: row.UpdatedBy ?? undefined,
        visibility: String(row.Visibility),
      }));

    flagsCache = { expiresAt: Date.now() + FLAGS_TTL_MS, flags: featureFlags };
    return { status: 200, jsonBody: { featureFlags } };
  } catch (error: any) {
    context.error("getFeatureFlags failed:", error.message);
    return errorResponse("Get feature flags failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function upsertFeatureFlag(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  // Admin only (2 Nov 2026): directors view the matrix but do not change it.
  const denied = await requireRole(request, ACTION_ROLES.manageFeatureFlags.gate);
  if (denied) return denied;

  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const featureKey = String(body?.featureKey ?? "");
    const roleName = String(body?.roleName ?? "").trim().toLowerCase();
    const visibility = String(body?.visibility ?? "");

    if (!FEATURE_KEYS.includes(featureKey as never)) {
      return { status: 400, jsonBody: { error: `Unknown featureKey: ${featureKey}` } };
    }
    if (!ROLE_NAMES.includes(roleName)) {
      return { status: 400, jsonBody: { error: `Unknown roleName: ${roleName}` } };
    }
    if (!VISIBILITIES.includes(visibility as never)) {
      return { status: 400, jsonBody: { error: `Unknown visibility: ${visibility}` } };
    }

    const editor = userInfoFromToken(token);

    connection = await createRequestConnection(token);
    await executeQuery(
      connection,
      `MERGE dbo.FeatureFlags AS target
       USING (SELECT @FeatureKey AS FeatureKey, @RoleName AS RoleName) AS src
         ON target.FeatureKey = src.FeatureKey AND target.RoleName = src.RoleName
       WHEN MATCHED THEN
         UPDATE SET Visibility = @Visibility, UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @UpdatedBy
       WHEN NOT MATCHED THEN
         INSERT (FeatureKey, RoleName, Visibility, UpdatedBy)
         VALUES (@FeatureKey, @RoleName, @Visibility, @UpdatedBy);`,
      [
        { name: "FeatureKey", type: TYPES.NVarChar, value: featureKey },
        { name: "RoleName", type: TYPES.NVarChar, value: roleName },
        { name: "Visibility", type: TYPES.NVarChar, value: visibility },
        { name: "UpdatedBy", type: TYPES.NVarChar, value: editor?.email ?? editor?.name ?? null },
      ],
    );

    clearFeatureFlagCache();
    return { status: 200, jsonBody: { ok: true } };
  } catch (error: any) {
    clearFeatureFlagCache();
    context.error("upsertFeatureFlag failed:", error.message);
    return errorResponse("Upsert feature flag failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

const MAX_KEYS_PER_REQUEST = FEATURE_KEYS.length;

interface FlagRowDto {
  featureKey: string;
  roleName: string;
  updatedAt: string;
  updatedBy: string;
  visibility: string;
}

/** The keys a request names: `featureKeys` (a list) or a single `featureKey`; null when neither is usable. */
function requestedKeys(body: Record<string, unknown>): string[] | null {
  const raw = Array.isArray(body.featureKeys) ? body.featureKeys : typeof body.featureKey === "string" ? [body.featureKey] : null;
  if (raw === null || raw.length === 0 || raw.length > MAX_KEYS_PER_REQUEST) return null;
  return [...new Set(raw.map(String))];
}

/**
 * POST /api/setFeatureStates: one state (enabled, preview or hidden) for a feature, or a list of them, for EVERY role,
 * in one transaction (the Features screen's section switch is one request, not dozens). Admin only, like upsertFeatureFlag.
 * Each feature that changes is ledgered with its per-role state before and after. A feature already in that state for
 * every role is left alone and writes nothing. Flags only narrow what a role's capabilities allow, so setting a role
 * that lacks the capability is harmless.
 */
export async function setFeatureStates(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, ACTION_ROLES.manageFeatureFlags.gate);
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(request);
  if (!body) return badRequest("JSON object required");
  const visibility = String(body.visibility ?? "");
  if (!VISIBILITIES.includes(visibility as never)) return badRequest(`Unknown visibility: ${visibility}`);
  const keys = requestedKeys(body);
  if (keys === null) return badRequest("featureKeys must be a list of feature keys");
  const unknown = keys.find((key) => !FEATURE_KEYS.includes(key as never));
  if (unknown !== undefined) return badRequest(`Unknown featureKey: ${unknown}`);

  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    const conn = connection;
    const actor = await resolveLedgerActor(request, conn);
    if (!actor) return { jsonBody: { error: "Unauthorised" }, status: 401 };
    const result = await inTransaction(conn, async () => {
      const rows: FlagRowDto[] = [];
      const now = new Date().toISOString();
      for (const featureKey of keys) {
        const existing = await executeQuery(
          conn,
          "SELECT RoleName, Visibility FROM dbo.FeatureFlags WITH (UPDLOCK, HOLDLOCK) WHERE FeatureKey = @FeatureKey",
          [{ name: "FeatureKey", type: TYPES.NVarChar, value: featureKey }],
        );
        const before: Record<string, string | null> = Object.fromEntries(ROLE_NAMES.map((role) => [role, null]));
        for (const row of existing) before[String(row.RoleName).trim().toLowerCase()] = String(row.Visibility);
        const after: Record<string, string> = Object.fromEntries(ROLE_NAMES.map((role) => [role, visibility]));
        if (ROLE_NAMES.some((role) => before[role] !== visibility)) {
          const ROLE_VALUES = ROLE_NAMES.map((_role, index) => `(@FeatureKey, @Role${index})`).join(", ");
          await executeQuery(
            conn,
            `MERGE dbo.FeatureFlags AS target
             USING (VALUES ${ROLE_VALUES}) AS src (FeatureKey, RoleName)
               ON target.FeatureKey = src.FeatureKey AND target.RoleName = src.RoleName
             WHEN MATCHED THEN
               UPDATE SET Visibility = @Visibility, UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @UpdatedBy
             WHEN NOT MATCHED THEN
               INSERT (FeatureKey, RoleName, Visibility, UpdatedBy) VALUES (src.FeatureKey, src.RoleName, @Visibility, @UpdatedBy);`,
            [
              { name: "FeatureKey", type: TYPES.NVarChar, value: featureKey },
              { name: "Visibility", type: TYPES.NVarChar, value: visibility },
              { name: "UpdatedBy", type: TYPES.NVarChar, value: auth.caller.name },
              ...ROLE_NAMES.map((role, index) => ({ name: `Role${index}`, type: TYPES.NVarChar, value: role })),
            ],
          );
          await record(conn, {
            action: "feature_flag.set_all",
            actor,
            after: { roles: after },
            before: { roles: before },
            subject: { id: featureKey, type: "feature_flag" },
          });
        }
        for (const role of ROLE_NAMES) rows.push({ featureKey, roleName: role, updatedAt: now, updatedBy: auth.caller.name, visibility });
      }
      return txOk(rows);
    });
    clearFeatureFlagCache();
    if (!result.ok) return result.response;
    return { jsonBody: { featureFlags: result.value }, status: 200 };
  } catch (error) {
    clearFeatureFlagCache();
    context.error("setFeatureStates failed:", errorMessage(error));
    return { jsonBody: { error: "The change couldn't be saved. Try again." }, status: 500 };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getFeatureFlags", { methods: ["GET"], authLevel: "anonymous", handler: getFeatureFlags });
app.http("upsertFeatureFlag", { methods: ["POST"], authLevel: "anonymous", handler: upsertFeatureFlag });
app.http("setFeatureStates", { methods: ["POST"], authLevel: "anonymous", handler: setFeatureStates });
