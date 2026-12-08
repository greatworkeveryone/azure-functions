import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { createRequestConnection, executeQuery, closeConnection, SqlParam } from "../db";
import { fetchAllContractors, MyContractor } from "../mybuildings-client";
import { AppRole, extractToken, requireRole, unauthorizedResponse, errorResponse } from "../auth";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { inTransaction, txOk } from "../assetRegisterSupport";
import { contactDetailsChanged, SYNC_CHANGED_BY } from "../contractorContactHold";
import { contractorPushEnabled } from "../contractorPush";

// Columns the sync copies from myBuildings, in the order the ledger shows them. The `param` is the
// name contractorToParams uses; the stored column is `column`.
const SYNC_FIELDS = [
  { column: "ThirdPartySystem_ContractorID", param: "ThirdPartyContractorID" },
  { column: "ContractorName", param: "ContractorName" },
  { column: "ContractorComments", param: "ContractorComments" },
  { column: "ContractorCategory", param: "ContractorCategory" },
  { column: "ABN", param: "ABN" },
  { column: "Active", param: "Active" },
  { column: "Suspended", param: "Suspended" },
  { column: "EmailAddress", param: "EmailAddress" },
  { column: "PhoneNumber", param: "PhoneNumber" },
  { column: "MobileNumber", param: "MobileNumber" },
  { column: "ContactFirstName", param: "ContactFirstName" },
  { column: "ContactLastName", param: "ContactLastName" },
] as const;

const comparable = (v: unknown) => (typeof v === "string" ? v.trim() : v ?? null);

// POST /api/syncContractors - fetch from myBuildings and upsert into SQL
async function syncContractors(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  let connection;
  try {
    context.log("Fetching contractors from myBuildings API...");
    const contractors = await fetchAllContractors();
    context.log(`Fetched ${contractors.length} contractors`);

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    const conn = connection;
    // BL-8: with the push off, a Floorplan edit exists only here. Its row is left alone until the push is on.
    const pushOn = contractorPushEnabled();
    let inserted = 0;
    let updated = 0;
    let changed = 0;
    const heldForFloorplanEdits: { ContractorID: number | undefined; ContractorName: string | null }[] = [];

    for (const c of contractors) {
      const existing = await executeQuery(conn,
        `SELECT Id, ${SYNC_FIELDS.map((f) => f.column).join(", ")},
           CASE WHEN UpdatedAt > COALESCE(LastSyncedAt, '19000101') THEN 1 ELSE 0 END AS EditedSinceSync
         FROM Contractors WHERE ContractorID = @ContractorID`,
        [{ name: "ContractorID", type: TYPES.Int, value: c.ContractorID }]
      );

      const p = contractorToParams(c);

      if (existing.length > 0) {
        const row = existing[0];
        if (!pushOn && Number(row.EditedSinceSync) === 1) {
          heldForFloorplanEdits.push({ ContractorID: c.ContractorID, ContractorName: (row.ContractorName as string | null) ?? null });
          continue;
        }
        const before: Record<string, unknown> = {};
        const after: Record<string, unknown> = {};
        for (const f of SYNC_FIELDS) {
          const next = p.find((x) => x.name === f.param)?.value ?? null;
          if (comparable(row[f.column]) !== comparable(next)) {
            before[f.column] = row[f.column] ?? null;
            after[f.column] = next;
          }
        }
        // SECA-04 / REV-07: a changed email or ABN arriving from myBuildings starts the same hold an edit here
        // does. Nobody in Floorplan made the change, so nobody can tick past it as its editor.
        const holds = contactDetailsChanged(
          { ABN: row.ABN as string | null, EmailAddress: row.EmailAddress as string | null },
          { ABN: c.ABN ?? null, EmailAddress: c.EmailAddress ?? null },
        );
        const HOLD_COLUMNS = holds
          ? ", ContactChangedAt=SYSUTCDATETIME(), ContactChangedBy=@ChangedBy, ContactChangedByOid=NULL, ContactConfirmedAt=NULL, ContactConfirmedBy=NULL"
          : "";
        const write = () => executeQuery(conn,
          `UPDATE Contractors SET
           ThirdPartySystem_ContractorID=@ThirdPartyContractorID,
           ContractorName=@ContractorName, ContractorComments=@ContractorComments,
           ContractorCategory=@ContractorCategory, ABN=@ABN, Active=@Active,
           Suspended=@Suspended, EmailAddress=@EmailAddress,
           PhoneNumber=@PhoneNumber, MobileNumber=@MobileNumber,
           ContactFirstName=@ContactFirstName, ContactLastName=@ContactLastName,
           LastSyncedAt=GETUTCDATE(), UpdatedAt=GETUTCDATE()${HOLD_COLUMNS}
           WHERE ContractorID=@ContractorID`, holds ? [...p, { name: "ChangedBy", type: TYPES.NVarChar, value: SYNC_CHANGED_BY }] : p);
        if (Object.keys(after).length === 0) {
          await write();
        } else {
          // The change and its record commit together: no ledger row, no change.
          await inTransaction(conn, async () => {
            await write();
            await record(conn, {
              action: "contractor.sync",
              actor,
              after,
              before,
              subject: { id: c.ContractorID as number, type: "contractor" },
            });
            return txOk(undefined);
          });
          changed++;
        }
        updated++;
      } else {
        await executeQuery(conn,
          `INSERT INTO Contractors (ContractorID, ThirdPartySystem_ContractorID,
           ContractorName, ContractorComments, ContractorCategory, ABN, Active,
           Suspended, EmailAddress, PhoneNumber, MobileNumber,
           ContactFirstName, ContactLastName,
           LastSyncedAt, CreatedAt, UpdatedAt)
           VALUES (@ContractorID, @ThirdPartyContractorID,
           @ContractorName, @ContractorComments, @ContractorCategory, @ABN, @Active,
           @Suspended, @EmailAddress, @PhoneNumber, @MobileNumber,
           @ContactFirstName, @ContactLastName,
           GETUTCDATE(), GETUTCDATE(), GETUTCDATE())`, p);
        inserted++;
      }
    }
    if (heldForFloorplanEdits.length > 0) {
      context.warn(`syncContractors left ${heldForFloorplanEdits.length} contractor(s) alone: edited in Floorplan since the last sync and the push to myBuildings is off`);
    }

    return { status: 200, jsonBody: { message: "Sync complete", total: contractors.length, inserted, updated, changed, heldForFloorplanEdits } };
  } catch (error: any) {
    context.error("Sync failed:", error.message);
    return errorResponse("Sync failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// GET /api/getContractors - query from local database
async function getContractors(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  // Accounts + facilities staff both need to look contractor names up when
  // filling out jobs / invoices / POs — gating either side out forced them
  // through a manager for a read that's already non-sensitive (name /
  // category / contact details).
  const denied = await requireRole(request, [AppRole.ACCOUNTS, AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  let connection;
  try {
    connection = await createRequestConnection(token);

    const contractorId = request.query.get("contractorId");
    const active = request.query.get("active");

    let sql = `SELECT
      ContractorID, ContractorName, ContractorCategory,
      ABN, Active, Suspended,
      EmailAddress, PhoneNumber, MobileNumber, ContactFirstName, ContactLastName,
      COALESCE(CONVERT(varchar(33), UpdatedAt, 126), '') AS Version
    FROM Contractors WHERE 1=1`;
    const params: SqlParam[] = [];

    if (contractorId) {
      sql += " AND ContractorID = @ContractorID";
      params.push({ name: "ContractorID", type: TYPES.Int, value: parseInt(contractorId) });
    }
    if (active !== null && active !== undefined) {
      sql += " AND Active = @Active";
      params.push({ name: "Active", type: TYPES.Bit, value: active === "true" });
    }

    sql += " ORDER BY ContractorName";
    const rows = await executeQuery(connection, sql, params);

    return { status: 200, jsonBody: { contractors: rows, count: rows.length } };
  } catch (error: any) {
    context.error("Query failed:", error.message);
    return errorResponse("Query failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

function contractorToParams(c: MyContractor) {
  return [
    { name: "ContractorID", type: TYPES.Int, value: c.ContractorID ?? null },
    { name: "ThirdPartyContractorID", type: TYPES.NVarChar, value: c.ThirdPartySystem_ContractorID ?? null },
    { name: "ContractorName", type: TYPES.NVarChar, value: c.ContractorName ?? null },
    { name: "ContractorComments", type: TYPES.NVarChar, value: c.ContractorComments ?? null },
    { name: "ContractorCategory", type: TYPES.NVarChar, value: c.ContractorCategory ?? null },
    { name: "ABN", type: TYPES.NVarChar, value: c.ABN ?? null },
    { name: "Active", type: TYPES.Bit, value: c.Active ?? true },
    { name: "Suspended", type: TYPES.Bit, value: c.Suspended ?? false },
    { name: "EmailAddress", type: TYPES.NVarChar, value: c.EmailAddress ?? null },
    { name: "PhoneNumber", type: TYPES.NVarChar, value: c.PhoneNumber ?? null },
    { name: "MobileNumber", type: TYPES.NVarChar, value: c.MobileNumber ?? null },
    { name: "ContactFirstName", type: TYPES.NVarChar, value: c.ContactFirstName ?? null },
    { name: "ContactLastName", type: TYPES.NVarChar, value: c.ContactLastName ?? null },
  ];
}

app.http("syncContractors", { methods: ["POST"], authLevel: "anonymous", handler: syncContractors });
app.http("getContractors", { methods: ["GET"], authLevel: "anonymous", handler: getContractors });
