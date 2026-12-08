import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { createRequestConnection, executeQuery, closeConnection } from "../db";
import { fetchAllBuildings, MyBuilding } from "../mybuildings-client";
import { AppRole, extractToken, requireRole, unauthorizedResponse, errorResponse } from "../auth";
import { TYPES } from "tedious";
import { clearBuildingsCache } from "./getBuildings";
import { keepStoredIfBlank, warnOnUnexpectedChangeVolume } from "../sync-helpers";

// Columns the sync copies, to tell a row that really changed from one that only had its stamp refreshed.
const MIRRORED = [
  ["BuildingName", "BuildingName"], ["BuildingCode", "BuildingCode"], ["BuildingAddress", "BuildingAddress"],
  ["ThirdPartySystem_BuildingID", "ThirdPartyBuildingID"], ["RegionID", "RegionID"], ["Region", "Region"], ["NLA", "NLA"],
  ["InvoicingAddress", "InvoicingAddress"], ["ContactPhoneNumber", "ContactPhoneNumber"], ["Levels", "Levels"],
  ["Active", "Active"], ["LastModifiedDate", "LastModifiedDate"],
] as const;
// BL-10: a name or address that comes back blank must not blank what Floorplan holds.
const KEEP_IF_BLANK = new Set(["BuildingName", "BuildingAddress", "InvoicingAddress"]);
const same = (a: unknown, b: unknown) => (a === null || a === undefined ? "" : String(a).trim()) === (b === null || b === undefined ? "" : String(b).trim());

async function syncBuildings(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const forbidden = await requireRole(request, [AppRole.ADMIN]);
  if (forbidden) return forbidden;

  let connection;
  try {
    context.log("Fetching buildings from myBuildings API...");
    const buildings = await fetchAllBuildings();
    context.log(`Fetched ${buildings.length} buildings from myBuildings`);

    context.log("Connecting to Azure SQL...");
    connection = await createRequestConnection(token);

    let inserted = 0;
    let updated = 0;
    let changed = 0;

    for (const building of buildings) {
      const existing = await executeQuery(
        connection,
        `SELECT Id, ${MIRRORED.map(([column]) => column).join(", ")} FROM Buildings WHERE BuildingID = @BuildingID`,
        [{ name: "BuildingID", type: TYPES.Int, value: building.BuildingID ?? null }]
      );

      if (existing.length > 0) {
        const params = buildingToParams(building);
        const row = existing[0];
        const differs = MIRRORED.some(([column, param]) => {
          const next = params.find((p) => p.name === param)?.value ?? null;
          return !same(KEEP_IF_BLANK.has(column) ? keepStoredIfBlank(next, row[column]) : next, row[column]);
        });
        if (differs) changed++;
        await executeQuery(connection,
          `UPDATE Buildings SET
            BuildingName=COALESCE(NULLIF(LTRIM(RTRIM(@BuildingName)), ''), BuildingName), BuildingCode=@BuildingCode,
            BuildingAddress=COALESCE(NULLIF(LTRIM(RTRIM(@BuildingAddress)), ''), BuildingAddress), ThirdPartySystem_BuildingID=@ThirdPartyBuildingID,
            RegionID=@RegionID, Region=@Region, NLA=@NLA,
            InvoicingAddress=COALESCE(NULLIF(LTRIM(RTRIM(@InvoicingAddress)), ''), InvoicingAddress), ContactPhoneNumber=@ContactPhoneNumber,
            Levels=@Levels, Active=@Active, LastModifiedDate=@LastModifiedDate,
            LastSyncedAt=GETUTCDATE(), UpdatedAt=GETUTCDATE()
          WHERE BuildingID=@BuildingID`,
          params
        );
        updated++;
      } else {
        await executeQuery(connection,
          `INSERT INTO Buildings
            (BuildingID, BuildingName, BuildingCode, BuildingAddress,
             ThirdPartySystem_BuildingID, RegionID, Region, NLA, InvoicingAddress,
             ContactPhoneNumber, Levels, Active, LastModifiedDate,
             LastSyncedAt, CreatedAt, UpdatedAt)
          VALUES
            (@BuildingID, @BuildingName, @BuildingCode, @BuildingAddress,
             @ThirdPartyBuildingID, @RegionID, @Region, @NLA, @InvoicingAddress,
             @ContactPhoneNumber, @Levels, @Active, @LastModifiedDate,
             GETUTCDATE(), GETUTCDATE(), GETUTCDATE())`,
          buildingToParams(building)
        );
        inserted++;
        changed++;
      }
    }

    clearBuildingsCache();
    context.log(`Sync complete: ${inserted} inserted, ${updated} updated, ${changed} changed`);
    warnOnUnexpectedChangeVolume(context, "syncBuildings", { changed, inserted, total: buildings.length, updated });
    return { status: 200, jsonBody: { message: "Sync complete", total: buildings.length, inserted, updated, changed } };
  } catch (error: any) {
    context.error("Sync failed:", error.message);
    return errorResponse("Sync failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

function buildingToParams(building: MyBuilding) {
  return [
    { name: "BuildingID", type: TYPES.Int, value: building.BuildingID ?? null },
    { name: "BuildingName", type: TYPES.NVarChar, value: building.BuildingName ?? null },
    { name: "BuildingCode", type: TYPES.NVarChar, value: building.BuildingCode ?? null },
    { name: "BuildingAddress", type: TYPES.NVarChar, value: building.BuildingAddress ?? null },
    { name: "ThirdPartyBuildingID", type: TYPES.NVarChar, value: building.ThirdPartySystem_BuildingID ?? null },
    { name: "RegionID", type: TYPES.Int, value: building.RegionID ?? null },
    { name: "Region", type: TYPES.NVarChar, value: building.Region ?? null },
    { name: "NLA", type: TYPES.NVarChar, value: building.NLA ?? null },
    { name: "InvoicingAddress", type: TYPES.NVarChar, value: building.InvoicingAddress ?? null },
    { name: "ContactPhoneNumber", type: TYPES.NVarChar, value: building.ContactPhoneNumber ?? null },
    { name: "Levels", type: TYPES.NVarChar, value: building.Levels ? JSON.stringify(building.Levels) : null },
    { name: "Active", type: TYPES.Bit, value: building.Active ?? true },
    { name: "LastModifiedDate", type: TYPES.NVarChar, value: building.LastModifiedDate ?? null },
  ];
}

app.http("syncBuildings", { methods: ["POST"], authLevel: "anonymous", handler: syncBuildings });
