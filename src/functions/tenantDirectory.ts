import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { AppRole, errorResponse, extractToken, requireRole, rolesForRequest, rolesPassGate, unauthorizedResponse } from "../auth";
import { closeConnection, createRequestConnection, executeQuery, type SqlParam } from "../db";
import { errorMessage } from "../errorMessage";
import { showTestParam } from "../test-data";
import { DIRECTORY_COLUMNS, directoryRowToApi } from "../tenantDirectory";

// GET /api/getTenantDirectory[?buildingId=N]: every current, pending, holdover and vacated tenancy in one
// lean list, for the tenant register and the building page's tenant directory. Archived tenancies are left
// out. Rent is the tenancy desk's: facilities read the rest, as getPortfolioOccupancy does.

const GATE = ACTION_ROLES.viewTenantRegister.gate;
const RENT_ROLES: readonly AppRole[] = ACTION_ROLES.viewTenancy.gate;

export async function getTenantDirectory(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, GATE);
  if (denied) return denied;

  const buildingRaw = request.query.get("buildingId");
  const buildingId = buildingRaw === null ? null : Number(buildingRaw);
  if (buildingId !== null && !Number.isInteger(buildingId)) return { status: 400, jsonBody: { error: "buildingId must be a number" } };

  const seesMoney = rolesPassGate(await rolesForRequest(request), RENT_ROLES);
  const showTest = await showTestParam(request);
  const params: SqlParam[] = [showTest, { name: "BuildingId", type: TYPES.Int, value: buildingId }];

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(
      connection,
      `SELECT ${DIRECTORY_COLUMNS} FROM dbo.Tenants t
        WHERE t.ArchivedAt IS NULL AND (t.IsTest = 0 OR @ShowTest = 1) AND (@BuildingId IS NULL OR t.BuildingId = @BuildingId)
        ORDER BY t.LegalName`,
      params,
    );
    const occupancies = await executeQuery(
      connection,
      `SELECT o.TenantId, o.Level, o.Area FROM dbo.TenantOccupancies o JOIN dbo.Tenants t ON t.TenantId = o.TenantId
        WHERE o.ArchivedAt IS NULL AND t.ArchivedAt IS NULL AND (t.IsTest = 0 OR @ShowTest = 1) AND (@BuildingId IS NULL OR t.BuildingId = @BuildingId)
        ORDER BY o.Level, o.Area`,
      params,
    );
    const premises = new Map<number, string[]>();
    for (const occupancy of occupancies) {
      const list = premises.get(occupancy.TenantId as number) ?? [];
      list.push([occupancy.Level, occupancy.Area].filter((part) => typeof part === "string" && part.trim() !== "").join(" / "));
      premises.set(occupancy.TenantId as number, list);
    }
    return {
      status: 200,
      jsonBody: { tenants: rows.map((row) => directoryRowToApi(row, premises.get(row.TenantId as number) ?? [], seesMoney)) },
    };
  } catch (error: unknown) {
    context.error("getTenantDirectory failed:", errorMessage(error));
    return errorResponse("Failed to fetch the tenant register", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getTenantDirectory", { authLevel: "anonymous", handler: getTenantDirectory, methods: ["GET"] });
