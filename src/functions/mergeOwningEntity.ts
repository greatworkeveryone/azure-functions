// Merge two owning entities: every building on A moves to B, then A is archived. One transaction, positive selection
// (WHERE OwningEntityId = A), one audit row per building moved plus one for the merge. A is archived, never deleted, so it
// can be restored; the buildings do not move back by themselves. Each building's revision goes up, so an open edit is stale.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { badRequest, conflict, inTransaction, notFound, readJsonBody, txFail, txOk } from "../assetRegisterSupport";
import { executeQuery } from "../db";
import { parseEntityId, parseEntityVersion, STALE_ENTITY } from "../owningEntities";
import { audit, hex, int, lockedEntity, str, VERSION_OK, withOwningEntities } from "./owningEntities";

function moved(profileJson: unknown, id: number, name: string): string | null {
  try {
    const profile = JSON.parse(String(profileJson)) as Record<string, unknown>;
    return JSON.stringify({ ...profile, owningEntityId: id, ownershipEntity: name });
  } catch {
    return null;
  }
}

export async function mergeOwningEntity(req: HttpRequest, ctx: InvocationContext): Promise<HttpResponseInit> {
  return withOwningEntities(req, ctx, ACTION_ROLES.manageOwningEntities.gate, async (request, s) => {
    const body = await readJsonBody(request);
    const from = parseEntityId(body?.fromEntityId);
    const to = parseEntityId(body?.intoEntityId);
    const version = parseEntityVersion(body?.rowVersion);
    if (!from || !to || !version) return badRequest("Choose the owner to merge, the owner to merge it into, and send the version you were shown");
    if (from === to) return badRequest("Choose a different owner to merge into");
    const result = await inTransaction(s.connection, async () => {
      const [source, target] = [await lockedEntity(s, from), await lockedEntity(s, to)];
      if (!source || !target) return txFail(notFound("Entity not found"));
      if (source.ArchivedAt) return txFail(conflict("This entity is already archived"));
      if (target.ArchivedAt) return txFail(conflict("The owner you are merging into is archived. Bring it back first."));
      const archived = await executeQuery(
        s.connection,
        `UPDATE e SET ArchivedAt=SYSUTCDATETIME(),ArchivedBy=@By,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@By OUTPUT INSERTED.OwningEntityId FROM dbo.OwningEntities e WHERE e.OwningEntityId=@Id AND ${VERSION_OK} AND e.ArchivedAt IS NULL`,
        [int("Id", from), str("By", s.caller.name), hex("Version", version)],
      );
      if (!archived.length) return txFail(conflict(STALE_ENTITY));
      const buildings = await executeQuery(
        s.connection,
        "SELECT BuildingId,ProfileJson,Revision FROM dbo.BuildingRegister WITH (UPDLOCK,HOLDLOCK) WHERE OwningEntityId=@From",
        [int("From", from)],
      );
      for (const b of buildings) {
        const after = moved(b.ProfileJson, to, String(target.Name));
        const revision = Number(b.Revision) + 1;
        const params = [int("Building", Number(b.BuildingId)), int("To", to), int("Revision", revision), str("Actor", s.caller.name), str("Oid", s.caller.oid), str("Before", String(b.ProfileJson)), str("After", after ?? String(b.ProfileJson))];
        await executeQuery(
          s.connection,
          "UPDATE dbo.BuildingRegister SET OwningEntityId=@To,ProfileJson=@After,Revision=@Revision,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@Actor,UpdatedByOid=@Oid WHERE BuildingId=@Building AND OwningEntityId=@From",
          [...params, int("From", from)],
        );
        await executeQuery(
          s.connection,
          "INSERT dbo.BuildingRegisterAudit(BuildingId,Revision,BeforeJson,AfterJson,ActorName,ActorOid) VALUES (@Building,@Revision,@Before,@After,@Actor,@Oid)",
          params,
        );
        await audit(s, to, "building_moved", { buildingId: Number(b.BuildingId), fromEntityId: from, fromName: source.Name, toEntityId: to, toName: target.Name });
      }
      await audit(s, from, "merged", { intoEntityId: to, intoName: target.Name, buildingsMoved: buildings.length, buildingIds: buildings.map((b) => Number(b.BuildingId)) });
      return txOk({ merged: true, buildingsMoved: buildings.length });
    });
    return result.ok ? { status: 200, jsonBody: result.value } : result.response;
  });
}

app.http("mergeOwningEntity", { authLevel: "anonymous", handler: mergeOwningEntity, methods: ["POST"] });
