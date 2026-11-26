import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES, type Connection } from "tedious";
import { TENANCY_DESK } from "../action-roles";
import { VIEW_ASSETS_ROLES } from "../assetRegister";
import { authorize, badRequest } from "../assetRegisterSupport";
import { errorResponse, rolesForRequest, rolesPassGate } from "../auth";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { showTestParam } from "../test-data";

// Who is on which level of a building, for the people who stand in it. Facilities staff cannot read the
// tenancy register (it holds rent), so this read carries only what finding a tenant takes: the tenancy's name,
// each area with its level, and the on-site contact. The lease end is added only for the roles that may see
// lease terms (TENANCY_DESK); it is left out of the response for everyone else, not hidden by the screen.
// Archived tenancies and areas are left out; test records only with the admin's Show test data on (D9).

const DIRECTORY_SQL = `SELECT t.TenantId, t.LegalName, t.TradingName, t.Status, t.Expiry,
       t.PrimaryContactName, t.PrimaryContactPhone, t.PrimaryContactEmail,
       o.OccupancyId, o.Level, o.Area, o.SizeSqm
  FROM dbo.Tenants t
  LEFT JOIN dbo.TenantOccupancies o ON o.TenantId = t.TenantId AND o.ArchivedAt IS NULL
 WHERE t.BuildingId = @BuildingId AND t.ArchivedAt IS NULL
   AND (t.IsTest = 0 OR @ShowTest = 1)
 ORDER BY t.LegalName, t.TenantId, o.Level, o.Area`;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isoDate = (d: unknown): string | null => {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d as string);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};

interface DirectoryTenancy {
  contact: { email: string; name: string; phone: string };
  expiry?: string | null;
  legalName: string;
  occupancies: { area: string; level: string; occupancyId: string; sizeSqm: number }[];
  status: string;
  tenantId: number;
  tradingName: string;
}

export async function getBuildingDirectory(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const auth = await authorize(request, VIEW_ASSETS_ROLES);
  if (!auth.ok) return auth.response;
  const raw = request.query.get("buildingId"),
    buildingId = raw === null ? NaN : Number(raw);
  if (!Number.isInteger(buildingId) || !buildingId || Math.abs(buildingId) > 2147483647)
    return badRequest("Choose a building");
  const showLease = rolesPassGate(await rolesForRequest(request), TENANCY_DESK);
  const showTest = await showTestParam(request);
  let connection: Connection | undefined;
  try {
    connection = await createRequestConnection(auth.token);
    const rows = await executeQuery(connection, DIRECTORY_SQL, [
      { name: "BuildingId", type: TYPES.Int, value: buildingId },
      showTest,
    ]);
    const byTenant = new Map<number, DirectoryTenancy>();
    for (const row of rows) {
      const tenantId = row.TenantId as number;
      let tenancy = byTenant.get(tenantId);
      if (!tenancy) {
        tenancy = {
          contact: {
            email: text(row.PrimaryContactEmail),
            name: text(row.PrimaryContactName),
            phone: text(row.PrimaryContactPhone),
          },
          legalName: text(row.LegalName),
          occupancies: [],
          status: text(row.Status) || "current",
          tenantId,
          tradingName: text(row.TradingName),
        };
        if (showLease) tenancy.expiry = isoDate(row.Expiry);
        byTenant.set(tenantId, tenancy);
      }
      if (row.OccupancyId)
        tenancy.occupancies.push({
          area: text(row.Area),
          level: text(row.Level),
          occupancyId: String(row.OccupancyId),
          sizeSqm: Number(row.SizeSqm) || 0,
        });
    }
    return {
      headers: { "Cache-Control": "no-store" },
      jsonBody: { buildingId, tenancies: [...byTenant.values()] },
      status: 200,
    };
  } catch (error) {
    context.error("Building directory read failed", error);
    return errorResponse("Could not load who is in this building", error);
  } finally {
    if (connection) closeConnection(connection);
  }
}
app.http("getBuildingDirectory", { authLevel: "anonymous", handler: getBuildingDirectory, methods: ["GET"] });
