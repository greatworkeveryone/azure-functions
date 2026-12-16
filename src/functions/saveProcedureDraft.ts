// POST /api/saveProcedureDraft   { slug, title, summary, blocks, category?, audience?, updatedAt? }
//
// Never touches a published row: it updates the single draft or creates one at the
// next version number, creating the parent dbo.Procedures row on first save of a
// new slug. An edit withdraws any request for approval (migration 142): what was
// asked about is gone.
//
// Optional `updatedAt` (alias `version`): the draft's updatedAt as last read (the
// value this endpoint and getProcedures' createdAt return). When sent and the draft
// has since been saved, published or removed, nothing is written and the answer is
// 409 with the current updatedAt. Omitted, the save is last-writer-wins as before.
// `updatedAt` may instead be the draft's RowVer as 16 hex characters (migration 225; the response's `version`): two saves
// in one second then no longer share a token. Opaque to the client; while the column is absent the timestamp is used.
//
// Optional `expectNoDraft: true`: the editor opened the procedure with no draft (just after a publish, or a new
// slug). When a draft exists by the time the save runs, nothing is written and the answer is 409, so a first draft
// cannot overwrite a colleague's. Without either token the save is last-writer-wins, for old clients only: the
// screens always send one.
//
// Before a draft is replaced its text is copied to dbo.ProcedureDraftHistory (migration 223, append-only). The copy
// is skipped, not failed, while that table does not exist yet.
//
// The response carries the new updatedAt and approvalRequestCleared (true when the
// save withdrew a pending request for approval).
//
// Optional `sectionId` (LB6): the library section (dbo.LibrarySections) the procedure sits in. It must be a live
// section, else 409 (the list changed: reload and choose again). On a new slug the legacy category is set to the
// section's name; on an existing one only SectionId moves and Category is left as it was. Omitted, nothing changes.
//
// An editor writes for their own team: a draft of a procedure written for another
// team, or a new procedure for another team, is refused (403) before anything is
// written. Director and admin write for any audience (procedureAudience.ts).

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
import { APPROVAL_POLICIES, APPROVAL_SUBJECTS } from "../escalation/approvals/policies";
import { concludeApproval } from "../escalation/approvals/raise";
import { resolveLedgerActor } from "../ledger/actor";
import { errorResponse, extractToken, requireRole, serviceUnavailableResponse, unauthorizedResponse, userInfoFromToken } from "../auth";
import { outsideAudienceResponse, readCallerRoles, storedAudience } from "../procedureAccess";
import { canReadProcedure } from "../procedureAudience";
import { KNOWN_AUDIENCES, MAX_BLOCKS_BYTES, validateBlocks } from "../procedureLibrary";
import { PROCEDURE_EDITOR_GATE } from "../procedureRoles";
import { parseSectionId } from "../librarySections";
import { parseDraftToken, procedureRowVerExists, rowVerHex } from "../procedureDraftToken";

export async function saveProcedureDraft(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const denied = await requireRole(request, PROCEDURE_EDITOR_GATE);
  if (denied) return denied;

  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const slug = String(body?.slug ?? "").trim();
    const title = String(body?.title ?? "").trim();
    const summary = String(body?.summary ?? "");

    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(slug)) {
      return { status: 400, jsonBody: { error: "slug must be lowercase kebab-case" } };
    }
    if (!title) return { status: 400, jsonBody: { error: "title is required" } };

    const invalid = validateBlocks(body?.blocks);
    if (invalid) return { status: 400, jsonBody: { error: invalid } };

    const blocksJson = JSON.stringify(body?.blocks);
    if (Buffer.byteLength(blocksJson, "utf8") > MAX_BLOCKS_BYTES) {
      return { status: 413, jsonBody: { error: "Procedure is too large" } };
    }

    // Honoured only on first save of a NEW slug — changing an existing
    // procedure's audience is a deliberate separate action, not a side effect.
    const category =
      typeof body?.category === "string" && body.category.trim()
        ? body.category.trim().slice(0, 128)
        : "Reference";
    const audience = (Array.isArray(body?.audience) ? body.audience : [])
      .map(String)
      .filter((role) => KNOWN_AUDIENCES.includes(role));
    const written = audience.length > 0 ? audience : ["all"];

    const draftToken = parseDraftToken(body?.updatedAt ?? body?.version);
    if (draftToken.kind === "bad") {
      return { status: 400, jsonBody: { error: "updatedAt must be the version or date-time of the draft you were shown" } };
    }
    const expectedAt = draftToken.kind === "time" ? draftToken.at : null;
    const expectedVer = draftToken.kind === "version" ? Buffer.from(draftToken.hex, "hex") : null;

    const expectNoDraft = body?.expectNoDraft === true;

    const rawSection = body?.sectionId;
    const sectionId = rawSection === undefined || rawSection === null ? null : parseSectionId(rawSection);
    if (rawSection !== undefined && rawSection !== null && sectionId === null) {
      return { status: 400, jsonBody: { error: "sectionId must be a section from the list" } };
    }

    const author = userInfoFromToken(token);

    connection = await createRequestConnection(token);
    const roles = await readCallerRoles(request);
    if (roles === null) return serviceUnavailableResponse();
    // An existing procedure keeps the audience it was made with; a new one is made with the one asked for.
    const audienceInForce = (await storedAudience(connection, slug)) ?? written;
    if (!canReadProcedure(roles, audienceInForce)) {
      const policy = roles.includes("cfo") ? await executeQuery(connection, "SELECT EndorsementAuthority FROM dbo.Procedures WHERE Slug=@Slug", [{ name: "Slug", type: TYPES.NVarChar, value: slug }]) : [];
      if (policy[0]?.EndorsementAuthority !== "executive") return outsideAudienceResponse();
    }

    let sectionName: string | null = null;
    if (sectionId !== null) {
      const section = await executeQuery(connection, "SELECT Name FROM dbo.LibrarySections WHERE SectionId=@Id AND ArchivedAt IS NULL", [{ name: "Id", type: TYPES.Int, value: sectionId }]);
      if (!section.length) {
        return { status: 409, jsonBody: { error: "That section is no longer in the list. Reload and choose another." } };
      }
      sectionName = String(section[0].Name);
    }

    // RowVer (migration 225) is read when the column exists; until then the CreatedAt token is all there is.
    const hasVer = await procedureRowVerExists(connection);
    const PREV_VER_ASSIGN = hasVer ? "@PrevVer = RowVer," : "";
    const NEW_VER_SELECT = hasVer ? "RowVer AS Version," : "";
    const rows = await executeQuery(
      connection,
      `SET XACT_ABORT ON;
       BEGIN TRANSACTION;

       IF NOT EXISTS (SELECT 1 FROM dbo.Procedures WHERE Slug = @Slug)
         INSERT INTO dbo.Procedures (Slug, Category, Audience, SortOrder, SectionId)
         SELECT @Slug, ISNULL(@SectionName, @Category), @Audience,
                ISNULL((SELECT MAX(SortOrder) FROM dbo.Procedures), 0) + 1, @SectionId;

       -- The draft as it stands, held until commit: its save time and whether a request is pending.
       DECLARE @PrevAt DATETIME2(0), @HadRequest BIT = 0, @PrevVer BINARY(8);
       SELECT @PrevAt = CreatedAt, ${PREV_VER_ASSIGN} @HadRequest = CASE WHEN ApprovalRequestedAt IS NULL THEN 0 ELSE 1 END
       FROM dbo.ProcedureVersions WITH (UPDLOCK, HOLDLOCK) WHERE Slug = @Slug AND Status = 'draft';

       IF (@ExpectedAt IS NOT NULL AND (@PrevAt IS NULL OR @PrevAt <> CAST(@ExpectedAt AS DATETIME2(0))))
          OR (@ExpectedVer IS NOT NULL AND (@PrevAt IS NULL OR @PrevVer IS NULL OR @PrevVer <> @ExpectedVer))
          OR (@ExpectNoDraft = 1 AND @PrevAt IS NOT NULL)
       BEGIN
         ROLLBACK TRANSACTION;
         SELECT 'conflict' AS Outcome, @PrevAt AS UpdatedAt, @PrevVer AS Version, CAST(0 AS BIT) AS ApprovalRequestCleared;
         RETURN;
       END

       -- Keep the text about to be replaced (DL-2). Skipped until migration 223 has been applied.
       IF @PrevAt IS NOT NULL AND OBJECT_ID('dbo.ProcedureDraftHistory', 'U') IS NOT NULL
         INSERT INTO dbo.ProcedureDraftHistory (Slug, VersionNo, Title, Summary, BlocksJson, SavedBy, SavedAt, ReplacedBy)
         SELECT Slug, VersionNo, Title, Summary, BlocksJson, CreatedBy, CreatedAt, @Author
         FROM dbo.ProcedureVersions WHERE Slug = @Slug AND Status = 'draft';

       -- An edit withdraws any request for approval: what was asked about is gone.
       UPDATE dbo.ProcedureVersions
       SET Title = @Title, Summary = @Summary, BlocksJson = @Blocks,
           CreatedBy = @Author, CreatedAt = SYSUTCDATETIME(),
           ApprovalRequestedAt = NULL, ApprovalRequestedBy = NULL,
           ApprovalRequestedFromUserId = NULL, ApprovalRequestedFromName = NULL
       WHERE Slug = @Slug AND Status = 'draft';

       IF @@ROWCOUNT = 0
         INSERT INTO dbo.ProcedureVersions
           (Slug, VersionNo, Title, Summary, BlocksJson, Status, CreatedBy)
         SELECT @Slug, ISNULL(MAX(VersionNo), 0) + 1, @Title, @Summary, @Blocks, 'draft', @Author
         FROM dbo.ProcedureVersions WHERE Slug = @Slug;

       IF @SectionId IS NOT NULL
         UPDATE dbo.Procedures SET SectionId = @SectionId WHERE Slug = @Slug AND ISNULL(SectionId, 0) <> @SectionId;

       SELECT 'ok' AS Outcome, CreatedAt AS UpdatedAt, ${NEW_VER_SELECT} @HadRequest AS ApprovalRequestCleared
       FROM dbo.ProcedureVersions WHERE Slug = @Slug AND Status = 'draft';

       COMMIT TRANSACTION;`,
      [
        { name: "Slug", type: TYPES.NVarChar, value: slug },
        { name: "Category", type: TYPES.NVarChar, value: category },
        { name: "Audience", type: TYPES.NVarChar, value: written.join(",") },
        { name: "Title", type: TYPES.NVarChar, value: title },
        { name: "Summary", type: TYPES.NVarChar, value: summary },
        { name: "Blocks", type: TYPES.NVarChar, value: blocksJson },
        { name: "Author", type: TYPES.NVarChar, value: author?.name ?? author?.email ?? "Unknown" },
        { name: "ExpectedAt", type: TYPES.DateTime2, value: expectedAt },
        { name: "ExpectedVer", type: TYPES.Binary, value: expectedVer },
        { name: "ExpectNoDraft", type: TYPES.Bit, value: expectNoDraft },
        { name: "SectionId", type: TYPES.Int, value: sectionId },
        { name: "SectionName", type: TYPES.NVarChar, value: sectionName },
      ],
    );

    const outcome = rows[0];
    const updatedAt = outcome?.UpdatedAt instanceof Date ? outcome.UpdatedAt.toISOString() : null;
    if (outcome?.Outcome === "conflict") {
      return {
        status: 409,
        jsonBody: { current: { updatedAt, version: rowVerHex(outcome.Version) }, error: "This draft was saved by someone else, or published, since you opened it. Reload to see it as it is now." },
      };
    }
    if (outcome?.ApprovalRequestCleared === true) {
      // The edit withdrew the request for approval, so the escalation that was chasing it ends with it.
      const editor = await resolveLedgerActor(request, connection).catch(() => null);
      if (editor) {
        await concludeApproval(connection, {
          actor: editor,
          code: "withdrawn",
          log: (message) => context.warn(message),
          note: "The draft was edited, so the request for approval was withdrawn",
          policyKeys: [APPROVAL_POLICIES.procedure],
          subjectId: slug,
          subjectType: APPROVAL_SUBJECTS.procedure,
          withdrawn: true,
        });
      }
    }
    return { status: 200, jsonBody: { approvalRequestCleared: outcome?.ApprovalRequestCleared === true, ok: true, updatedAt, version: rowVerHex(outcome?.Version) } };
  } catch (error: any) {
    context.error("saveProcedureDraft failed:", error.message);
    return errorResponse("Save procedure draft failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("saveProcedureDraft", { methods: ["POST"], authLevel: "anonymous", handler: saveProcedureDraft });
