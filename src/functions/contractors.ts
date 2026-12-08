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
import { unsentEditFields, type UnsentEditRow } from "../contractorSyncHold";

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
    // BL-8 / C1-C3: an edit made in Floorplan that never reached myBuildings keeps its fields, whether the push is on or
    // off now. Every other field still flows from upstream. See contractorSyncHold.ts.
    const pushOn = contractorPushEnabled();
    let inserted = 0;
    let updated = 0;
    let changed = 0;
    const heldForFloorplanEdits: { ContractorID: number | undefined; ContractorName: string | null; fields: string[] }[] = [];

    for (const c of contractors) {
      const p = contractorToParams(c);
      const exists = (await executeQuery(conn, "SELECT 1 AS Found FROM Contractors WHERE ContractorID = @ContractorID",
        [{ name: "ContractorID", type: TYPES.Int, value: c.ContractorID }])).length > 0;

      if (exists) {
        // One transaction per contractor with the row locked, so an edit cannot land between the read and the write.
        const outcome = await inTransaction(conn, async () => {
          const row = (await executeQuery(conn,
            `SELECT Id, ${SYNC_FIELDS.map((f) => f.column).join(", ")}
             FROM Contractors WITH (UPDLOCK, ROWLOCK) WHERE ContractorID = @ContractorID`,
            [{ name: "ContractorID", type: TYPES.Int, value: c.ContractorID }]))[0];
          if (!row) return txOk({ held: [] as string[], differs: false, name: null as string | null });
          const unsent = unsentEditFields(await executeQuery(conn,
            `SELECT l.[Before] AS [Before], l.[After] AS [After], l.[Computed] AS [Computed]
             FROM dbo.DecisionLedger l
             WHERE l.Action = N'contractor.update' AND l.SubjectType = N'contractor' AND l.SubjectId = CAST(@ContractorID AS NVARCHAR(64))
               AND l.OccurredAt > COALESCE((SELECT LastSyncedAt FROM Contractors WHERE ContractorID = @ContractorID), '19000101')
             ORDER BY l.LedgerId`,
            [{ name: "ContractorID", type: TYPES.Int, value: c.ContractorID }]) as UnsentEditRow[], SYNC_FIELDS.map((f) => f.column));
          const before: Record<string, unknown> = {};
          const after: Record<string, unknown> = {};
          const held: string[] = [];
          const next: Record<string, unknown> = {};
          for (const f of SYNC_FIELDS) {
            const upstream = p.find((x) => x.name === f.param)?.value ?? null;
            if (comparable(row[f.column]) === comparable(upstream)) { next[f.column] = row[f.column] ?? null; continue; }
            if (unsent.has(f.column)) { held.push(f.column); next[f.column] = row[f.column] ?? null; continue; }
            before[f.column] = row[f.column] ?? null;
            after[f.column] = upstream;
            next[f.column] = upstream;
          }
          // SECA-04 / REV-07: a changed email or ABN arriving from myBuildings starts the same hold an edit here
          // does. Nobody in Floorplan made the change, so nobody can tick past it as its editor.
          const holds = contactDetailsChanged(
            { ABN: row.ABN as string | null, EmailAddress: row.EmailAddress as string | null },
            { ABN: (next.ABN as string | null) ?? null, EmailAddress: (next.EmailAddress as string | null) ?? null },
          );
          const HOLD_COLUMNS = holds
            ? ", ContactChangedAt=SYSUTCDATETIME(), ContactChangedBy=@ChangedBy, ContactChangedByOid=NULL, ContactConfirmedAt=NULL, ContactConfirmedBy=NULL"
            : "";
          const sets = SYNC_FIELDS.filter((f) => !held.includes(f.column)).map((f) => `${f.column}=@${f.param}`);
          // A held edit keeps its ledger row after LastSyncedAt, so LastSyncedAt waits until it is settled.
          if (held.length === 0) sets.push("LastSyncedAt=GETUTCDATE()");
          await executeQuery(conn,
            `UPDATE Contractors SET ${sets.join(", ")}, UpdatedAt=GETUTCDATE()${HOLD_COLUMNS}
             WHERE ContractorID=@ContractorID`, holds ? [...p, { name: "ChangedBy", type: TYPES.NVarChar, value: SYNC_CHANGED_BY }] : p);
          const differs = Object.keys(after).length > 0;
          // The change and its record commit together: no ledger row, no change.
          if (differs) {
            await record(conn, {
              action: "contractor.sync",
              actor,
              after,
              before,
              subject: { id: c.ContractorID as number, type: "contractor" },
            });
          }
          return txOk({ held, differs, name: (row.ContractorName as string | null) ?? null });
        });
        if (!outcome.ok) throw new Error("contractor sync transaction failed");
        if (outcome.value.held.length > 0) {
          heldForFloorplanEdits.push({ ContractorID: c.ContractorID, ContractorName: outcome.value.name ?? null, fields: outcome.value.held });
        }
        if (outcome.value.differs) changed++;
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
      context.warn(`syncContractors kept Floorplan edits on ${heldForFloorplanEdits.length} contractor(s): they never reached myBuildings (push is ${pushOn ? "on" : "off"} now)`);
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
