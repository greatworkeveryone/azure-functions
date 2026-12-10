// Owning entities: list, create or change, archive and restore.
//
// The list a building's "Registered owner / entity" is chosen from. Nothing is deleted: an archived entity keeps
// its row and who archived it, and a building that already uses it keeps showing it. Every change carries the
// entity's ROWVERSION as its version (409 when stale) and writes an audit row. Buildings.OwnerName is not touched.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import type { Connection } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { authorizeWrite, badRequest, conflict, inTransaction, notFound, readJsonBody, txFail, txOk, type Caller } from "../assetRegisterSupport";
import { errorResponse, forbiddenResponse, rolesForRequest, rolesPassGate, type AppRole } from "../auth";
import { closeConnection, createRequestConnection, executeQuery, type SqlParam, type SqlRow } from "../db";
import {
  ABN_MESSAGE,
  parseAbn,
  parseCompanyFileId,
  parseEntityId,
  parseEntityName,
  parseEntityVersion,
  STALE_ENTITY,
} from "../owningEntities";
import { rowVersionHex } from "../tenancyScheduleWrite";

export const int = (name: string, value: number | null): SqlParam => ({ name, type: TYPES.Int, value });
export const str = (name: string, value: string | null): SqlParam => ({ name, type: TYPES.NVarChar, value });
export const hex = (name: string, value: string): SqlParam => ({ name, type: TYPES.VarChar, value });

export const COLUMNS = `e.OwningEntityId,e.Name,e.Abn,e.MyobCompanyFileId,f.Name AS MyobCompanyFileName,e.ArchivedAt,e.ArchivedBy,e.RowVer,e.UpdatedAt,e.UpdatedBy`;
export const FROM = `FROM dbo.OwningEntities e LEFT JOIN dbo.MyobCompanyFiles f ON f.CompanyFileId=e.MyobCompanyFileId`;
export const VERSION_OK = "e.RowVer=CONVERT(BINARY(8),@Version,2)";
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

function present(r: SqlRow, manager: boolean, count?: number) {
  const base = { owningEntityId: Number(r.OwningEntityId), name: String(r.Name), archivedAt: iso(r.ArchivedAt) };
  if (!manager) return base;
  return {
    ...base,
    abn: r.Abn ?? null,
    myobCompanyFileId: r.MyobCompanyFileId ?? null,
    myobCompanyFileName: r.MyobCompanyFileName ?? null,
    archivedBy: r.ArchivedBy ?? null,
    rowVersion: rowVersionHex(r.RowVer),
    updatedAt: iso(r.UpdatedAt),
    updatedBy: r.UpdatedBy ?? null,
    buildingCount: count ?? 0,
  };
}

export interface State {
  caller: Caller;
  connection: Connection;
  manager: boolean;
}
type Work = (request: HttpRequest, state: State) => Promise<HttpResponseInit>;

export async function withOwningEntities(request: HttpRequest, ctx: InvocationContext, gate: readonly AppRole[], work: Work): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, gate);
  if (!auth.ok) return auth.response;
  let connection: Connection | undefined;
  try {
    const roles = await rolesForRequest(request);
    connection = await createRequestConnection(auth.token);
    const result = await work(request, {
      caller: auth.caller,
      connection,
      manager: rolesPassGate(roles, ACTION_ROLES.manageOwningEntities.gate),
    });
    return { ...result, headers: { ...result.headers, "Cache-Control": "no-store" } };
  } catch (e) {
    ctx.error("Owning entities request failed", e instanceof Error ? e.message : "unknown error");
    return errorResponse("Owning entities request failed", e);
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function audit(s: State, id: number, action: string, detail: unknown) {
  await executeQuery(
    s.connection,
    "INSERT dbo.OwningEntityAudit (OwningEntityId,Action,DetailJson,ActorName,ActorOid) VALUES (@Id,@Action,@Detail,@Name,@Oid)",
    [int("Id", id), str("Action", action), str("Detail", JSON.stringify(detail)), str("Name", s.caller.name), str("Oid", s.caller.oid)],
  );
}

export async function lockedEntity(s: State, id: number) {
  const from = FROM.replace("dbo.OwningEntities e", "dbo.OwningEntities e WITH (UPDLOCK,HOLDLOCK)");
  return (await executeQuery(s.connection, `SELECT ${COLUMNS} ${from} WHERE e.OwningEntityId=@Id`, [int("Id", id)]))[0];
}

/** Another live entity with this name (case-insensitive), other than `exceptId`. */
async function nameClash(s: State, name: string, exceptId: number | null) {
  const rows = await executeQuery(
    s.connection,
    "SELECT OwningEntityId FROM dbo.OwningEntities WHERE Name=@Name COLLATE Latin1_General_100_CI_AS AND ArchivedAt IS NULL AND OwningEntityId<>ISNULL(@Id,0)",
    [str("Name", name), int("Id", exceptId)],
  );
  return rows.length > 0;
}

async function companyFileMissing(s: State, id: string | null) {
  if (id === null) return false;
  return !(await executeQuery(s.connection, "SELECT CompanyFileId FROM dbo.MyobCompanyFiles WHERE CompanyFileId=@Id", [str("Id", id)])).length;
}

export async function getOwningEntities(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withOwningEntities(req, ctx, ACTION_ROLES.viewBuildingRegister.gate, async (request, s) => {
    // ABN, counts, MYOB links and archived entities are for those who manage the list; a reader gets the live names.
    const all = s.manager && request.query.get("includeArchived") === "true";
    const rows = await executeQuery(
      s.connection,
      `SELECT ${COLUMNS},(SELECT COUNT(*) FROM dbo.BuildingRegister r WHERE r.OwningEntityId=e.OwningEntityId) AS BuildingCount ${FROM} WHERE (@All=1 OR e.ArchivedAt IS NULL) ORDER BY e.Name`,
      [{ name: "All", type: TYPES.Bit, value: all }],
    );
    const companyFiles = s.manager
      ? (await executeQuery(s.connection, "SELECT CompanyFileId,Name FROM dbo.MyobCompanyFiles ORDER BY Name,CompanyFileId")).map((r) => ({
          id: String(r.CompanyFileId),
          name: String(r.Name ?? r.CompanyFileId),
        }))
      : [];
    const using = new Map<number, { buildingId: number; name: string }[]>();
    if (s.manager) {
      const places = await executeQuery(
        s.connection,
        "SELECT r.OwningEntityId,r.BuildingId,b.BuildingName FROM dbo.BuildingRegister r LEFT JOIN dbo.Buildings b ON b.BuildingID=r.BuildingId WHERE r.OwningEntityId IS NOT NULL ORDER BY b.BuildingName,r.BuildingId",
      );
      for (const p of places) {
        const list = using.get(Number(p.OwningEntityId)) ?? [];
        list.push({ buildingId: Number(p.BuildingId), name: String(p.BuildingName ?? `Building ${p.BuildingId}`) });
        using.set(Number(p.OwningEntityId), list);
      }
    }
    return {
      status: 200,
      jsonBody: { entities: rows.map((r) => ({ ...present(r, s.manager, Number(r.BuildingCount)), ...(s.manager ? { buildings: using.get(Number(r.OwningEntityId)) ?? [] } : {}) })), companyFiles },
    };
  });
}

// A create is open to everyone who can edit the building register (addOwningEntity), so the owner picker is never a
// dead end; a change to an existing entity needs manageOwningEntities, and a creator cannot set the MYOB company file.
export async function saveOwningEntity(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withOwningEntities(req, ctx, ACTION_ROLES.addOwningEntity.gate, async (request, s) => {
    const body = await readJsonBody(request);
    if (body?.owningEntityId !== undefined && !s.manager) return forbiddenResponse("Only an admin or director can change an owner on the list");
    const name = parseEntityName(body?.name);
    if (!name) return badRequest("Give the entity a name of up to 240 characters");
    const abn = parseAbn(body?.abn);
    if (abn === undefined) return badRequest(ABN_MESSAGE);
    const file = s.manager ? parseCompanyFileId(body?.myobCompanyFileId) : null;
    if (file === undefined) return badRequest("Choose a MYOB company file from the list");
    const id = body?.owningEntityId === undefined ? null : parseEntityId(body.owningEntityId);
    if (body?.owningEntityId !== undefined && !id) return badRequest("Entity ID is not valid");
    const version = parseEntityVersion(body?.rowVersion);
    if (id && !version) return badRequest("Send the version you were shown");
    if (await companyFileMissing(s, file)) return badRequest("Choose a MYOB company file from the list");
    const result = await inTransaction(s.connection, async () => {
      if (await nameClash(s, name, id)) return txFail(conflict("Another entity already has that name"));
      if (!id) {
        const made = await executeQuery(
          s.connection,
          "INSERT dbo.OwningEntities (Name,Abn,MyobCompanyFileId,CreatedBy,UpdatedBy) OUTPUT INSERTED.OwningEntityId VALUES (@Name,@Abn,@File,@By,@By)",
          [str("Name", name), str("Abn", abn), str("File", file), str("By", s.caller.name)],
        );
        const created = Number(made[0].OwningEntityId);
        await audit(s, created, "created", { name, abn, myobCompanyFileId: file, addedBy: s.caller.name, addedFromPicker: !s.manager });
        return txOk({ owningEntityId: created });
      }
      const row = await lockedEntity(s, id);
      if (!row) return txFail(notFound("Entity not found"));
      if (row.ArchivedAt) return txFail(conflict("This entity is archived. Bring it back to change it."));
      const changed = await executeQuery(
        s.connection,
        `UPDATE e SET Name=@Name,Abn=@Abn,MyobCompanyFileId=@File,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.OwningEntityId FROM dbo.OwningEntities e WHERE e.OwningEntityId=@Id AND ${VERSION_OK} AND e.ArchivedAt IS NULL`,
        [int("Id", id), str("Name", name), str("Abn", abn), str("File", file), str("By", s.caller.name), hex("Version", version as string)],
      );
      if (!changed.length) return txFail(conflict(STALE_ENTITY));
      await audit(s, id, "changed", {
        before: { name: row.Name, abn: row.Abn ?? null, myobCompanyFileId: row.MyobCompanyFileId ?? null },
        after: { name, abn, myobCompanyFileId: file },
      });
      return txOk({ owningEntityId: id });
    });
    return result.ok ? { status: id ? 200 : 201, jsonBody: result.value } : result.response;
  });
}

export async function archiveOwningEntity(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withOwningEntities(req, ctx, ACTION_ROLES.manageOwningEntities.gate, async (request, s) => {
    const body = await readJsonBody(request);
    const id = parseEntityId(body?.owningEntityId);
    const version = parseEntityVersion(body?.rowVersion);
    if (!id || !version) return badRequest("Entity ID and the version you were shown are required");
    const result = await inTransaction(s.connection, async () => {
      const row = await lockedEntity(s, id);
      if (!row) return txFail(notFound("Entity not found"));
      if (row.ArchivedAt) return txFail(conflict("This entity is already archived"));
      const changed = await executeQuery(
        s.connection,
        `UPDATE e SET ArchivedAt=SYSUTCDATETIME(),ArchivedBy=@By,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.OwningEntityId FROM dbo.OwningEntities e WHERE e.OwningEntityId=@Id AND ${VERSION_OK} AND e.ArchivedAt IS NULL`,
        [int("Id", id), str("By", s.caller.name), hex("Version", version)],
      );
      if (!changed.length) return txFail(conflict(STALE_ENTITY));
      const used = Number((await executeQuery(s.connection, "SELECT COUNT(*) AS N FROM dbo.BuildingRegister WHERE OwningEntityId=@Id", [int("Id", id)]))[0].N);
      await audit(s, id, "archived", { name: row.Name, buildingsUsing: used });
      return txOk({ archived: true, buildingsUsing: used });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

/** Brings an archived entity back. Refused while another live entity has its name. */
export async function restoreOwningEntity(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withOwningEntities(req, ctx, ACTION_ROLES.manageOwningEntities.gate, async (request, s) => {
    const body = await readJsonBody(request);
    const id = parseEntityId(body?.owningEntityId);
    const version = parseEntityVersion(body?.rowVersion);
    if (!id || !version) return badRequest("Entity ID and the version you were shown are required");
    const result = await inTransaction(s.connection, async () => {
      const row = await lockedEntity(s, id);
      if (!row) return txFail(notFound("Entity not found"));
      if (!row.ArchivedAt) return txFail(conflict("This entity is not archived"));
      if (await nameClash(s, String(row.Name), id)) return txFail(conflict("Another entity now has this name. Rename that one first."));
      const changed = await executeQuery(
        s.connection,
        `UPDATE e SET ArchivedAt=NULL,ArchivedBy=NULL,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.OwningEntityId FROM dbo.OwningEntities e WHERE e.OwningEntityId=@Id AND ${VERSION_OK} AND e.ArchivedAt IS NOT NULL`,
        [int("Id", id), str("By", s.caller.name), hex("Version", version)],
      );
      if (!changed.length) return txFail(conflict(STALE_ENTITY));
      await audit(s, id, "restored", { archivedBy: row.ArchivedBy ?? null });
      return txOk({ restored: true });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

app.http("getOwningEntities", { authLevel: "anonymous", handler: getOwningEntities, methods: ["GET"] });
app.http("saveOwningEntity", { authLevel: "anonymous", handler: saveOwningEntity, methods: ["POST"] });
app.http("archiveOwningEntity", { authLevel: "anonymous", handler: archiveOwningEntity, methods: ["POST"] });
app.http("restoreOwningEntity", { authLevel: "anonymous", handler: restoreOwningEntity, methods: ["POST"] });
