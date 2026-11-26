import { randomUUID } from "crypto";
import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import {
  AGREED_SERVICE_COLUMNS,
  agreedServiceToApi,
  ledgerSnapshot,
  parseAgreedServiceFields,
  type AgreedServiceApi,
  type AgreedServiceFields,
} from "../agreedServices";
import { errorResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  executeQuery,
  rollbackTransaction,
  type SqlParam,
} from "../db";
import { errorMessage } from "../errorMessage";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { showTestParam } from "../test-data";
import { ledgerRefusal } from "../tenancyScheduleWrite";

// What Randazzo Properties has agreed to provide a tenant under a tenancy (migration 202).
// Read by the tenancy desk and facilities; written by the tenancy desk only (the roles table's
// viewAgreedServices and editAgreedServices). Rows are archived with a reason, never deleted; a
// write carries the row's Version and a stale one is refused with 409; every change is ledgered.

const VIEW_GATE = ACTION_ROLES.viewAgreedServices.gate;
const EDIT_GATE = ACTION_ROLES.editAgreedServices.gate;
const MAX_TENANCIES = 50;

const SELECT = `SELECT ${AGREED_SERVICE_COLUMNS}
  FROM dbo.TenancyAgreedServices s
  JOIN dbo.Tenants t ON t.TenantId = s.TenantId
  LEFT JOIN dbo.Contractors c ON c.ContractorID = s.ContractorId`;

function idList(raw: string | null): number[] | null {
  if (!raw) return [];
  const ids = raw.split(",").map((part) => Number(part.trim()));
  return ids.every((id) => Number.isInteger(id) && id > 0) && ids.length <= MAX_TENANCIES ? ids : null;
}

// ── GET /api/getAgreedServices?tenancyId=N | tenancyIds=1,2,3 | buildingId=N [&includeArchived=true]
// A tenant is the party across its tenancies, so the client sends all of the party's tenancy ids.

export async function getAgreedServices(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, VIEW_GATE);
  if (denied) return denied;

  const single = request.query.get("tenancyId");
  const ids = idList(single ?? request.query.get("tenancyIds"));
  const buildingRaw = request.query.get("buildingId");
  const buildingId = buildingRaw === null ? null : Number(buildingRaw);
  if (ids === null || (buildingId !== null && !Number.isInteger(buildingId))) {
    return { status: 400, jsonBody: { error: `tenancyId, tenancyIds (at most ${MAX_TENANCIES}) or buildingId must be numbers` } };
  }
  if (ids.length === 0 && buildingId === null) return { status: 400, jsonBody: { error: "tenancyId, tenancyIds or buildingId required" } };

  const where: string[] = ["(t.IsTest = 0 OR @ShowTest = 1)"];
  const params: SqlParam[] = [await showTestParam(request)];
  if (request.query.get("includeArchived") !== "true") where.push("s.ArchivedAt IS NULL");
  if (ids.length > 0) {
    where.push(`s.TenantId IN (${ids.map((_id, index) => `@T${index}`).join(", ")})`);
    ids.forEach((id, index) => params.push({ name: `T${index}`, type: TYPES.Int, value: id }));
  } else {
    where.push("s.BuildingId = @BuildingId");
    params.push({ name: "BuildingId", type: TYPES.Int, value: buildingId });
  }

  let connection: Connection | undefined;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(connection, `${SELECT} WHERE ${where.join(" AND ")} ORDER BY s.TenantId, s.ServiceKind, s.CreatedAt`, params);
    return { status: 200, jsonBody: { services: rows.map(agreedServiceToApi) } };
  } catch (error: unknown) {
    context.error("getAgreedServices failed:", errorMessage(error));
    return errorResponse("Failed to fetch agreed services", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/upsertAgreedService
// Create: { TenantId, ServiceKind, Description, PaidBy, Frequency?, ContractorId?, FromDate?, ToDate?, ClauseRef?, Notes? }
// Edit:   the same plus { AgreedServiceId, Version } where Version is the one the person read.
// An archived service is restored first, then edited.

export async function upsertAgreedService(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, EDIT_GATE);
  if (denied) return denied;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const parsed = parseAgreedServiceFields(body);
  if ("error" in parsed) return { status: 400, jsonBody: { error: parsed.error } };
  const fields = parsed.fields;
  const serviceId = typeof body?.AgreedServiceId === "string" && body.AgreedServiceId ? body.AgreedServiceId : null;
  const expected = body?.Version;
  if (serviceId && (typeof expected !== "number" || !Number.isInteger(expected) || expected < 1)) {
    return { status: 400, jsonBody: { error: "Version required to edit: reload the service and try again" } };
  }

  let connection: Connection | undefined;
  try {
    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      const result = serviceId
        ? await editService(connection, serviceId, expected as number, fields, actor)
        : await createService(connection, Number(body?.TenantId), fields, actor);
      if ("response" in result) {
        await rollbackTransaction(connection).catch(() => {});
        return result.response;
      }
      await commitTransaction(connection);
      return { status: serviceId ? 200 : 201, jsonBody: { service: result.service } };
    } catch (error: unknown) {
      await rollbackTransaction(connection).catch(() => {});
      const refusal = ledgerRefusal(error);
      if (refusal) return refusal;
      throw error;
    }
  } catch (error: unknown) {
    context.error("upsertAgreedService failed:", errorMessage(error));
    return errorResponse("Failed to save the agreed service", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

type Connection = NonNullable<Awaited<ReturnType<typeof createRequestConnection>>>;
type Actor = NonNullable<Awaited<ReturnType<typeof resolveLedgerActor>>>;
type Outcome = { service: AgreedServiceApi } | { response: HttpResponseInit };

function actorParams(actor: Actor): SqlParam[] {
  const id = actor.kind === "user" ? String(actor.userId ?? actor.name) : actor.name;
  return [
    { name: "ById", type: TYPES.NVarChar, value: id },
    { name: "ByName", type: TYPES.NVarChar, value: actor.name },
  ];
}

function fieldParams(fields: AgreedServiceFields): SqlParam[] {
  return [
    { name: "ServiceKind", type: TYPES.NVarChar, value: fields.serviceKind },
    { name: "Description", type: TYPES.NVarChar, value: fields.description },
    { name: "Frequency", type: TYPES.NVarChar, value: fields.frequency },
    { name: "PaidBy", type: TYPES.NVarChar, value: fields.paidBy },
    { name: "ContractorId", type: TYPES.Int, value: fields.contractorId },
    { name: "FromDate", type: TYPES.Date, value: fields.fromDate },
    { name: "ToDate", type: TYPES.Date, value: fields.toDate },
    { name: "ClauseRef", type: TYPES.NVarChar, value: fields.clauseRef },
    { name: "Notes", type: TYPES.NVarChar, value: fields.notes },
  ];
}

async function readService(connection: Connection, id: string): Promise<AgreedServiceApi | null> {
  const rows = await executeQuery(connection, `${SELECT} WHERE s.AgreedServiceId = @Id`, [{ name: "Id", type: TYPES.NVarChar, value: id }]);
  return rows[0] ? agreedServiceToApi(rows[0]) : null;
}

async function createService(connection: Connection, tenantId: number, fields: AgreedServiceFields, actor: Actor): Promise<Outcome> {
  if (!Number.isInteger(tenantId) || tenantId <= 0) return { response: { status: 400, jsonBody: { error: "TenantId required" } } };
  const tenancy = await executeQuery(connection, "SELECT BuildingId, ArchivedAt FROM dbo.Tenants WITH (UPDLOCK, HOLDLOCK) WHERE TenantId = @TenantId", [
    { name: "TenantId", type: TYPES.Int, value: tenantId },
  ]);
  if (!tenancy[0]) return { response: { status: 404, jsonBody: { error: "Tenancy not found" } } };
  if (tenancy[0].ArchivedAt) return { response: { status: 409, jsonBody: { error: "This tenancy is archived. Restore it before adding a service." } } };
  const id = randomUUID();
  await executeQuery(
    connection,
    `INSERT INTO dbo.TenancyAgreedServices (AgreedServiceId, TenantId, BuildingId, ServiceKind, Description, Frequency, PaidBy, ContractorId,
       FromDate, ToDate, ClauseRef, Notes, CreatedById, CreatedByName, UpdatedById, UpdatedByName)
     VALUES (@Id, @TenantId, @BuildingId, @ServiceKind, @Description, @Frequency, @PaidBy, @ContractorId,
       @FromDate, @ToDate, @ClauseRef, @Notes, @ById, @ByName, @ById, @ByName)`,
    [
      { name: "Id", type: TYPES.NVarChar, value: id },
      { name: "TenantId", type: TYPES.Int, value: tenantId },
      { name: "BuildingId", type: TYPES.Int, value: tenancy[0].BuildingId as number },
      ...fieldParams(fields),
      ...actorParams(actor),
    ],
  );
  const service = await readService(connection, id);
  if (!service) throw new Error("Agreed service not found after insert");
  await record(connection, {
    action: "agreed_service.create",
    actor,
    after: ledgerSnapshot(service),
    buildingId: service.buildingId,
    subject: { id, type: "agreed_service" },
    tenantId,
  });
  return { service };
}

async function editService(connection: Connection, id: string, expected: number, fields: AgreedServiceFields, actor: Actor): Promise<Outcome> {
  const locked = await executeQuery(
    connection,
    `SELECT s.Version, s.UpdatedByName, s.UpdatedAt, s.ArchivedAt FROM dbo.TenancyAgreedServices s WITH (UPDLOCK, HOLDLOCK) WHERE s.AgreedServiceId = @Id`,
    [{ name: "Id", type: TYPES.NVarChar, value: id }],
  );
  if (!locked[0]) return { response: { status: 404, jsonBody: { error: "Agreed service not found" } } };
  if (locked[0].Version !== expected) {
    const who = String(locked[0].UpdatedByName ?? "").trim() || "someone else";
    return {
      response: {
        jsonBody: { conflict: { changedBy: who }, error: `This service was changed by ${who} since you opened it. Reload to see their change.` },
        status: 409,
      },
    };
  }
  if (locked[0].ArchivedAt) return { response: { status: 409, jsonBody: { error: "This service is archived. Restore it before editing." } } };
  const before = await readService(connection, id);
  await executeQuery(
    connection,
    `UPDATE dbo.TenancyAgreedServices
        SET ServiceKind = @ServiceKind, Description = @Description, Frequency = @Frequency, PaidBy = @PaidBy, ContractorId = @ContractorId,
            FromDate = @FromDate, ToDate = @ToDate, ClauseRef = @ClauseRef, Notes = @Notes,
            Version = Version + 1, UpdatedAt = SYSUTCDATETIME(), UpdatedById = @ById, UpdatedByName = @ByName
      WHERE AgreedServiceId = @Id AND Version = @Expected`,
    [{ name: "Id", type: TYPES.NVarChar, value: id }, { name: "Expected", type: TYPES.Int, value: expected }, ...fieldParams(fields), ...actorParams(actor)],
  );
  const service = await readService(connection, id);
  if (!service || !before) throw new Error("Agreed service not found after update");
  await record(connection, {
    action: "agreed_service.edit",
    actor,
    after: ledgerSnapshot(service),
    before: ledgerSnapshot(before),
    buildingId: service.buildingId,
    subject: { id, type: "agreed_service" },
    tenantId: service.tenantId,
  });
  return { service };
}

// ── POST /api/archiveAgreedService, unarchiveAgreedService
// Body { AgreedServiceId, Reason, Version }. Archive leaves the row on file; restore brings it back.

async function setArchived(request: HttpRequest, context: InvocationContext, archive: boolean): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const id = typeof body?.AgreedServiceId === "string" ? body.AgreedServiceId : "";
  const reason = typeof body?.Reason === "string" ? body.Reason.trim() : "";
  const expected = body?.Version;
  if (!id) return { status: 400, jsonBody: { error: "AgreedServiceId required" } };
  if (!reason) return { status: 400, jsonBody: { error: "A reason is required" } };
  if (reason.length > 2000) return { status: 400, jsonBody: { error: "Reason must be 2000 characters or fewer" } };
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 1) return { status: 400, jsonBody: { error: "Version required" } };

  let connection: Connection | undefined;
  try {
    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    await beginTransaction(connection);
    try {
      const locked = await executeQuery(
        connection,
        `SELECT s.Version, s.UpdatedByName, s.ArchivedAt, s.TenantId, s.BuildingId FROM dbo.TenancyAgreedServices s WITH (UPDLOCK, HOLDLOCK) WHERE s.AgreedServiceId = @Id`,
        [{ name: "Id", type: TYPES.NVarChar, value: id }],
      );
      const row = locked[0];
      const stop = (response: HttpResponseInit) => rollbackTransaction(connection!).catch(() => {}).then(() => response);
      if (!row) return await stop({ status: 404, jsonBody: { error: "Agreed service not found" } });
      if (row.Version !== expected) {
        const who = String(row.UpdatedByName ?? "").trim() || "someone else";
        return await stop({ jsonBody: { conflict: { changedBy: who }, error: `This service was changed by ${who} since you opened it. Reload to see their change.` }, status: 409 });
      }
      if ((row.ArchivedAt !== null && row.ArchivedAt !== undefined) === archive) {
        return await stop({ status: 409, jsonBody: { error: archive ? "This service is already archived." : "This service is not archived." } });
      }
      await executeQuery(
        connection,
        archive
          ? `UPDATE dbo.TenancyAgreedServices SET ArchivedAt = SYSUTCDATETIME(), ArchivedBy = @ByName, ArchiveReason = @Reason,
               Version = Version + 1, UpdatedAt = SYSUTCDATETIME(), UpdatedById = @ById, UpdatedByName = @ByName WHERE AgreedServiceId = @Id`
          : `UPDATE dbo.TenancyAgreedServices SET ArchivedAt = NULL, ArchivedBy = NULL, ArchiveReason = NULL,
               Version = Version + 1, UpdatedAt = SYSUTCDATETIME(), UpdatedById = @ById, UpdatedByName = @ByName WHERE AgreedServiceId = @Id`,
        [{ name: "Id", type: TYPES.NVarChar, value: id }, { name: "Reason", type: TYPES.NVarChar, value: reason }, ...actorParams(actor)],
      );
      await record(connection, {
        action: archive ? "agreed_service.archive" : "agreed_service.unarchive",
        actor,
        buildingId: row.BuildingId as number,
        reason,
        subject: { id, type: "agreed_service" },
        tenantId: row.TenantId as number,
      });
      const service = await readService(connection, id);
      await commitTransaction(connection);
      return { status: 200, jsonBody: { service } };
    } catch (error: unknown) {
      await rollbackTransaction(connection).catch(() => {});
      const refusal = ledgerRefusal(error);
      if (refusal) return refusal;
      throw error;
    }
  } catch (error: unknown) {
    context.error(`${archive ? "archive" : "unarchive"}AgreedService failed:`, errorMessage(error));
    return errorResponse(archive ? "Archive failed" : "Restore failed", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

// Each route checks the caller's role itself, where the route guard test reads it; setArchived does the rest.
export async function archiveAgreedService(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, EDIT_GATE);
  return denied ?? setArchived(request, context, true);
}

export async function unarchiveAgreedService(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, EDIT_GATE);
  return denied ?? setArchived(request, context, false);
}

app.http("getAgreedServices", { authLevel: "anonymous", handler: getAgreedServices, methods: ["GET"] });
app.http("upsertAgreedService", { authLevel: "anonymous", handler: upsertAgreedService, methods: ["POST"] });
app.http("archiveAgreedService", { authLevel: "anonymous", handler: archiveAgreedService, methods: ["POST"] });
app.http("unarchiveAgreedService", { authLevel: "anonymous", handler: unarchiveAgreedService, methods: ["POST"] });
