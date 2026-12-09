// Library sections (LB6): list, create or change, reorder, archive, restore and merge.
//
// A section replaces a procedure's free-text category. Nothing is deleted: an archived section keeps its row,
// who archived it and why; archiving is refused while procedures still use it (merge moves them first).
// Every change carries the section's ROWVERSION as its version (409 when stale) and writes an audit row.
// dbo.Procedures.Category is never rewritten here.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { badRequest, conflict, inTransaction, notFound, readJsonBody, txFail, txOk, authorizeWrite, type Caller } from "../assetRegisterSupport";
import { closeConnection, createRequestConnection, executeQuery, type SqlParam, type SqlRow } from "../db";
import { errorResponse, rolesForRequest, rolesPassGate } from "../auth";
import { rowVersionHex } from "../tenancyScheduleWrite";
import {
  parseSectionId,
  parseSectionName,
  parseSectionReason,
  parseSectionVersion,
  STALE_SECTION,
} from "../librarySections";
import type { Connection } from "tedious";

const int = (name: string, value: number | null): SqlParam => ({ name, type: TYPES.Int, value });
const str = (name: string, value: string | null): SqlParam => ({ name, type: TYPES.NVarChar, value });
const hex = (name: string, value: string): SqlParam => ({ name, type: TYPES.VarChar, value });

const COLUMNS = `s.SectionId,s.Name,s.OwnerUserId,u.DisplayName AS OwnerName,s.SortOrder,s.ArchivedAt,s.ArchivedBy,s.ArchiveReason,s.RowVer,s.UpdatedAt,s.UpdatedBy`;
const FROM = `FROM dbo.LibrarySections s LEFT JOIN dbo.AppUsers u ON u.UserID=s.OwnerUserId`;
const VERSION_OK = "s.RowVer=CONVERT(BINARY(8),@Version,2)";

function present(r: SqlRow, count?: number) {
  return {
    sectionId: Number(r.SectionId),
    name: String(r.Name),
    ownerUserId: r.OwnerUserId === null ? null : Number(r.OwnerUserId),
    ownerName: r.OwnerName ?? null,
    sortOrder: Number(r.SortOrder),
    archivedAt: r.ArchivedAt ? new Date(r.ArchivedAt as string).toISOString() : null,
    archivedBy: r.ArchivedBy ?? null,
    archiveReason: r.ArchiveReason ?? null,
    rowVersion: rowVersionHex(r.RowVer),
    updatedAt: r.UpdatedAt ? new Date(r.UpdatedAt as string).toISOString() : null,
    updatedBy: r.UpdatedBy ?? null,
    ...(count === undefined ? {} : { procedureCount: count }),
  };
}

interface State {
  caller: Caller;
  connection: Connection;
  manager: boolean;
}
type Work = (request: HttpRequest, state: State) => Promise<HttpResponseInit>;

async function withLibrarySections(request: HttpRequest, ctx: InvocationContext, write: boolean, work: Work): Promise<HttpResponseInit> {
  const gate = write ? ACTION_ROLES.manageLibrarySections.gate : ACTION_ROLES.viewDocumentation.gate;
  const auth = await authorizeWrite(request, gate);
  if (!auth.ok) return auth.response;
  let connection: Connection | undefined;
  try {
    const roles = await rolesForRequest(request);
    connection = await createRequestConnection(auth.token);
    const result = await work(request, {
      caller: auth.caller,
      connection,
      manager: rolesPassGate(roles, ACTION_ROLES.manageLibrarySections.gate),
    });
    return { ...result, headers: { ...result.headers, "Cache-Control": "no-store" } };
  } catch (e) {
    ctx.error("Library sections request failed", e instanceof Error ? e.message : "unknown error");
    return errorResponse("Library sections request failed", e);
  } finally {
    if (connection) closeConnection(connection);
  }
}

async function audit(s: State, sectionId: number, action: string, detail: unknown) {
  await executeQuery(
    s.connection,
    "INSERT dbo.LibrarySectionAudit (SectionId,Action,DetailJson,ActorName,ActorOid) VALUES (@Id,@Action,@Detail,@Name,@Oid)",
    [int("Id", sectionId), str("Action", action), str("Detail", JSON.stringify(detail)), str("Name", s.caller.name), str("Oid", s.caller.oid)],
  );
}

async function ownerRefusal(s: State, ownerUserId: number | null): Promise<string | null> {
  if (ownerUserId === null) return null;
  const found = await executeQuery(s.connection, "SELECT UserID FROM dbo.AppUsers WHERE UserID=@Id AND IsActive=1", [int("Id", ownerUserId)]);
  return found.length ? null : "Choose an active person as the owner";
}

async function lockedSection(s: State, id: number) {
  return (await executeQuery(s.connection, `SELECT ${COLUMNS} ${FROM.replace("dbo.LibrarySections s", "dbo.LibrarySections s WITH (UPDLOCK,HOLDLOCK)")} WHERE s.SectionId=@Id`, [int("Id", id)]))[0];
}

export async function getLibrarySections(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withLibrarySections(req, ctx, false, async (request, s) => {
    // Counts and archived sections are for those who manage the list; a reader gets the live sections.
    const all = s.manager && request.query.get("includeArchived") === "true";
    const rows = await executeQuery(
      s.connection,
      `SELECT ${COLUMNS},(SELECT COUNT(*) FROM dbo.Procedures p WHERE p.SectionId=s.SectionId) AS ProcedureCount ${FROM} WHERE (@All=1 OR s.ArchivedAt IS NULL) ORDER BY s.SortOrder,s.Name`,
      [{ name: "All", type: TYPES.Bit, value: all }],
    );
    return { status: 200, jsonBody: { sections: rows.map((r) => present(r, s.manager ? Number(r.ProcedureCount) : undefined)) } };
  });
}

export async function saveLibrarySection(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withLibrarySections(req, ctx, true, async (request, s) => {
    const body = await readJsonBody(request);
    const name = parseSectionName(body?.name);
    if (!name) return badRequest("Give the section a name of up to 100 characters");
    const ownerUserId = body?.ownerUserId === null || body?.ownerUserId === undefined ? null : parseSectionId(body.ownerUserId);
    if (body?.ownerUserId !== null && body?.ownerUserId !== undefined && ownerUserId === null) return badRequest("Choose an active person as the owner");
    const id = body?.sectionId === undefined ? null : parseSectionId(body.sectionId);
    if (body?.sectionId !== undefined && !id) return badRequest("Section ID is not valid");
    const version = parseSectionVersion(body?.rowVersion);
    if (id && !version) return badRequest("Send the version you were shown");
    const refused = await ownerRefusal(s, ownerUserId);
    if (refused) return badRequest(refused);
    const result = await inTransaction(s.connection, async () => {
      const clash = await executeQuery(s.connection, "SELECT SectionId,ArchivedAt FROM dbo.LibrarySections WHERE Name=@Name AND SectionId<>ISNULL(@Id,0)", [str("Name", name), int("Id", id)]);
      if (clash.length)
        return txFail(conflict(clash[0].ArchivedAt ? "An archived section already has that name" : "Another section already has that name"));
      if (!id) {
        const made = await executeQuery(
          s.connection,
          "INSERT dbo.LibrarySections (Name,OwnerUserId,SortOrder,CreatedBy,UpdatedBy) OUTPUT INSERTED.SectionId SELECT @Name,@Owner,ISNULL(MAX(SortOrder),0)+10,@By,@By FROM dbo.LibrarySections",
          [str("Name", name), int("Owner", ownerUserId), str("By", s.caller.name)],
        );
        const created = Number(made[0].SectionId);
        await audit(s, created, "created", { name, ownerUserId });
        return txOk({ sectionId: created });
      }
      const row = await lockedSection(s, id);
      if (!row) return txFail(notFound("Section not found"));
      if (row.ArchivedAt) return txFail(conflict("This section is archived"));
      const changed = await executeQuery(
        s.connection,
        `UPDATE s SET Name=@Name,OwnerUserId=@Owner,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.SectionId FROM dbo.LibrarySections s WHERE s.SectionId=@Id AND ${VERSION_OK} AND s.ArchivedAt IS NULL`,
        [int("Id", id), str("Name", name), int("Owner", ownerUserId), str("By", s.caller.name), hex("Version", version as string)],
      );
      if (!changed.length) return txFail(conflict(STALE_SECTION));
      await audit(s, id, "changed", { before: { name: row.Name, ownerUserId: row.OwnerUserId ?? null }, after: { name, ownerUserId } });
      return txOk({ sectionId: id });
    });
    return result.ok ? { status: id ? 200 : 201, jsonBody: result.value } : result.response;
  });
}

export async function reorderLibrarySections(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withLibrarySections(req, ctx, true, async (request, s) => {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body?.sectionIds) ? (body.sectionIds as unknown[]).map(parseSectionId) : [];
    if (!ids.length || ids.some((id) => id === null) || new Set(ids).size !== ids.length) return badRequest("Send every section once, in the order you want");
    const result = await inTransaction(s.connection, async () => {
      const live = await executeQuery(s.connection, "SELECT SectionId FROM dbo.LibrarySections WITH (UPDLOCK,HOLDLOCK) WHERE ArchivedAt IS NULL");
      const liveIds = live.map((r) => Number(r.SectionId)).sort((a, b) => a - b);
      if (liveIds.join() !== [...(ids as number[])].sort((a, b) => a - b).join()) return txFail(conflict("The list of sections changed. Reload to see it as it is now."));
      await executeQuery(
        s.connection,
        "UPDATE s SET SortOrder=(o.[key]+1)*10,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By FROM dbo.LibrarySections s JOIN OPENJSON(@Order) o ON CAST(o.[value] AS INT)=s.SectionId WHERE s.ArchivedAt IS NULL",
        [str("Order", JSON.stringify(ids)), str("By", s.caller.name)],
      );
      await audit(s, ids[0] as number, "reordered", { order: ids });
      return txOk({ reordered: true });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

export async function archiveLibrarySection(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withLibrarySections(req, ctx, true, async (request, s) => {
    const body = await readJsonBody(request);
    const id = parseSectionId(body?.sectionId);
    const version = parseSectionVersion(body?.rowVersion);
    if (!id || !version) return badRequest("Section ID and the version you were shown are required");
    const reason = parseSectionReason(body?.reason);
    if (!reason) return badRequest("Say why, in 10 to 500 characters");
    const result = await inTransaction(s.connection, async () => {
      const row = await lockedSection(s, id);
      if (!row) return txFail(notFound("Section not found"));
      if (row.ArchivedAt) return txFail(conflict("This section is already archived"));
      const used = Number((await executeQuery(s.connection, "SELECT COUNT(*) AS N FROM dbo.Procedures WHERE SectionId=@Id", [int("Id", id)]))[0].N);
      if (used > 0)
        return txFail({
          status: 409,
          jsonBody: { code: "in_use", error: `${used} ${used === 1 ? "procedure still uses" : "procedures still use"} this section. Merge it into another section to move them first.`, procedureCount: used },
        });
      const changed = await executeQuery(
        s.connection,
        `UPDATE s SET ArchivedAt=SYSUTCDATETIME(),ArchivedBy=@By,ArchiveReason=@Reason,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.SectionId FROM dbo.LibrarySections s WHERE s.SectionId=@Id AND ${VERSION_OK} AND s.ArchivedAt IS NULL`,
        [int("Id", id), str("By", s.caller.name), str("Reason", reason), hex("Version", version)],
      );
      if (!changed.length) return txFail(conflict(STALE_SECTION));
      await audit(s, id, "archived", { reason });
      return txOk({ archived: true });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

/** Brings an archived section back at the end of the list. Same gate and audit as archiving; nothing about its procedures changes. */
export async function restoreLibrarySection(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withLibrarySections(req, ctx, true, async (request, s) => {
    const body = await readJsonBody(request);
    const id = parseSectionId(body?.sectionId);
    const version = parseSectionVersion(body?.rowVersion);
    if (!id || !version) return badRequest("Section ID and the version you were shown are required");
    const result = await inTransaction(s.connection, async () => {
      const row = await lockedSection(s, id);
      if (!row) return txFail(notFound("Section not found"));
      if (!row.ArchivedAt) return txFail(conflict("This section is not archived"));
      const changed = await executeQuery(
        s.connection,
        `UPDATE s SET ArchivedAt=NULL,ArchivedBy=NULL,ArchiveReason=NULL,SortOrder=(SELECT ISNULL(MAX(SortOrder),0)+10 FROM dbo.LibrarySections),UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.SectionId FROM dbo.LibrarySections s WHERE s.SectionId=@Id AND ${VERSION_OK} AND s.ArchivedAt IS NOT NULL`,
        [int("Id", id), str("By", s.caller.name), hex("Version", version)],
      );
      if (!changed.length) return txFail(conflict(STALE_SECTION));
      await audit(s, id, "restored", { archivedBy: row.ArchivedBy ?? null, archiveReason: row.ArchiveReason ?? null });
      return txOk({ restored: true });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

export async function mergeLibrarySections(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withLibrarySections(req, ctx, true, async (request, s) => {
    const body = await readJsonBody(request);
    const from = parseSectionId(body?.fromSectionId);
    const into = parseSectionId(body?.intoSectionId);
    const version = parseSectionVersion(body?.fromRowVersion);
    if (!from || !into || !version) return badRequest("Say which section to merge, into which, and send the version you were shown");
    if (from === into) return badRequest("Choose a different section to merge into");
    const result = await inTransaction(s.connection, async () => {
      const [source, target] = [await lockedSection(s, from), await lockedSection(s, into)];
      if (!source || !target) return txFail(notFound("Section not found"));
      if (source.ArchivedAt || target.ArchivedAt) return txFail(conflict("A section that is archived cannot be merged"));
      const moved = await executeQuery(s.connection, "UPDATE dbo.Procedures SET SectionId=@Into OUTPUT INSERTED.Slug WHERE SectionId=@From", [int("From", from), int("Into", into)]);
      const changed = await executeQuery(
        s.connection,
        `UPDATE s SET ArchivedAt=SYSUTCDATETIME(),ArchivedBy=@By,ArchiveReason=@Reason,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.SectionId FROM dbo.LibrarySections s WHERE s.SectionId=@From AND ${VERSION_OK} AND s.ArchivedAt IS NULL`,
        [int("From", from), str("By", s.caller.name), str("Reason", `Merged into ${target.Name}`), hex("Version", version)],
      );
      if (!changed.length) return txFail(conflict(STALE_SECTION));
      const slugs = moved.map((r) => String(r.Slug));
      await audit(s, from, "merged_out", { into, intoName: target.Name, moved: slugs.length, slugs });
      await audit(s, into, "merged_in", { from, fromName: source.Name, moved: slugs.length, slugs });
      return txOk({ merged: true, moved: slugs.length });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

app.http("getLibrarySections", { authLevel: "anonymous", handler: getLibrarySections, methods: ["GET"] });
app.http("saveLibrarySection", { authLevel: "anonymous", handler: saveLibrarySection, methods: ["POST"] });
app.http("reorderLibrarySections", { authLevel: "anonymous", handler: reorderLibrarySections, methods: ["POST"] });
app.http("archiveLibrarySection", { authLevel: "anonymous", handler: archiveLibrarySection, methods: ["POST"] });
app.http("restoreLibrarySection", { authLevel: "anonymous", handler: restoreLibrarySection, methods: ["POST"] });
app.http("mergeLibrarySections", { authLevel: "anonymous", handler: mergeLibrarySections, methods: ["POST"] });
