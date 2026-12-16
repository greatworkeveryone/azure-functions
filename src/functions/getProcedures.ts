// GET /api/getProcedures
//
// The SOP library: controlled documents with immutable versions. It serves each
// reader what is written for them (procedureAudience.ts: a manager sees their
// officers' procedures, the CFO accounts', director and admin all) and drafts only
// to editors, for the procedures they can read. The frontend filters the same way,
// but presentation is not security. Editors also get the directors they can ask to
// approve a draft.
//
// Business rules (one draft + one published per slug, published implies approved)
// are enforced by migration 088's filtered unique indexes and CHECKs, not by
// handler discipline.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { closeConnection, createRequestConnection, createServiceRequestConnection, executeQuery } from "../db";
import { TYPES } from "tedious";
import { AppRole, errorResponse, forbiddenResponse, extractToken, requireRole, unauthorizedResponse } from "../auth";
import { listActiveUsers } from "../escalation/store";
import { readCallerRoles } from "../procedureAccess";
import { approvalRequestOf, parseBlocks, splitAudience, toIsoDate, toIsoDateTime } from "../procedureLibrary";
import { ENDORSER_ROLES, canAccessProcedure } from "../procedureEndorsement";
import { PROCEDURE_EDITOR_GATE } from "../procedureRoles";
import { procedureRowVerExists, rowVerHex } from "../procedureDraftToken";

/**
 * The directors an editor can ask to approve a draft, by name. Read on the service
 * connection (the user table is not the editor's to read) and never fatal: the
 * library is more use without the picker than not at all.
 */
const DRAFT_HISTORY_CAP = 20;

async function listApprovers(context: InvocationContext): Promise<Array<{ name: string; role: string; userId: number }>> {
  let connection;
  try {
    connection = await createServiceRequestConnection();
    const users = await listActiveUsers(connection);
    return users
      .filter((user) => ENDORSER_ROLES.includes(user.role))
      .map((user) => ({ name: user.name, role: user.role, userId: user.userId }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error: any) {
    context.warn(`procedures: could not list approvers: ${error.message}`);
    return [];
  } finally {
    if (connection) closeConnection(connection);
  }
}

/**
 * The procedures archived (DE-4, migration 227), by slug. Read apart from the main query so a database without the
 * columns still lists every procedure, as before: an unreadable answer is "none archived".
 */
async function readArchived(connection: Awaited<ReturnType<typeof createRequestConnection>>): Promise<Map<string, { at: string; by: string | null }>> {
  const archived = new Map<string, { at: string; by: string | null }>();
  try {
    const rows = await executeQuery(connection, "SELECT Slug, ArchivedAt, ArchivedBy FROM dbo.Procedures WHERE ArchivedAt IS NOT NULL");
    for (const row of rows) if (row.ArchivedAt) archived.set(String(row.Slug), { at: toIsoDateTime(row.ArchivedAt) ?? "", by: (row.ArchivedBy as string | null) ?? null });
  } catch {
    // The columns are not there yet: nothing is archived.
  }
  return archived;
}

/**
 * ?draftHistory=<slug>: the text of the drafts that were replaced, newest first, at most 20 (migration 223). Editors
 * only, and only for a procedure written for their team. Empty while the table does not exist yet.
 */
async function readDraftHistory(
  request: HttpRequest,
  context: InvocationContext,
  token: string,
  slug: string,
  isEditor: boolean,
  roles: string[],
): Promise<HttpResponseInit> {
  if (!isEditor) return forbiddenResponse("Only people who edit procedures can see earlier drafts.");
  let connection;
  try {
    connection = await createRequestConnection(token);
    const policy = await executeQuery(connection, "SELECT Audience, EndorsementAuthority FROM dbo.Procedures WHERE Slug = @Slug", [
      { name: "Slug", type: TYPES.NVarChar, value: slug },
    ]);
    if (policy.length === 0) return { status: 200, jsonBody: { history: [] } };
    if (!canAccessProcedure(roles, splitAudience(policy[0].Audience), String(policy[0].EndorsementAuthority ?? "team"))) {
      return forbiddenResponse("That procedure is written for another team.");
    }
    const present = await executeQuery(connection, "SELECT OBJECT_ID('dbo.ProcedureDraftHistory', 'U') AS TableId");
    if (present[0]?.TableId == null) return { status: 200, jsonBody: { history: [] } };
    const rows = await executeQuery(
      connection,
      `SELECT TOP (${DRAFT_HISTORY_CAP}) HistoryId, VersionNo, Title, Summary, BlocksJson, SavedBy, SavedAt
       FROM dbo.ProcedureDraftHistory WHERE Slug = @Slug ORDER BY ReplacedAt DESC, HistoryId DESC`,
      [{ name: "Slug", type: TYPES.NVarChar, value: slug }],
    );
    const history = rows.slice(0, DRAFT_HISTORY_CAP).map((row) => ({
      blocks: parseBlocks(row.BlocksJson, slug, (message) => context.warn(message)),
      historyId: String(row.HistoryId),
      savedAt: toIsoDateTime(row.SavedAt),
      savedBy: String(row.SavedBy),
      summary: String(row.Summary),
      title: String(row.Title),
      version: Number(row.VersionNo),
    }));
    return { status: 200, jsonBody: { history } };
  } catch (error: any) {
    context.error("getProcedures draft history failed:", error.message);
    return errorResponse("Get earlier drafts failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function getProcedures(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.USER]);
  if (denied) return denied;

  // A transient 503 from the role lookup counts as "cannot see drafts": hiding
  // drafts on failure is the safe direction.
  const isEditor = (await requireRole(request, PROCEDURE_EDITOR_GATE)) === null;

  // Everyone reads what is written for them, through the role hierarchy. If their
  // roles can't be read they get what is for everyone: fail closed.
  const roles = (await readCallerRoles(request)) ?? [];

  const historySlug = request.query?.get?.("draftHistory");
  if (historySlug) return readDraftHistory(request, context, token, historySlug, isEditor, roles);

  // ?archived=true lists only the archived ones, for the people who manage the library; otherwise they are left out.
  const archivedOnly = isEditor && request.query?.get?.("archived") === "true";

  let connection;
  try {
    connection = await createRequestConnection(token);
    const archived = await readArchived(connection);
    const VER_COLUMN = (await procedureRowVerExists(connection)) ? ", v.RowVer" : "";
    const rows = await executeQuery(
      connection,
      `SELECT p.Slug, p.Category, p.Audience, p.SortOrder, p.Owner, p.EndorsementAuthority, p.EndorsementVersion, p.SectionId, sec.Name AS SectionName,
              v.VersionId, v.VersionNo, v.Title, v.Summary, v.BlocksJson, v.Status,
              v.CreatedBy, v.CreatedAt, v.ApprovedBy, v.ApprovedAt, v.PublishedAt, v.ReviewDue,
              v.ApprovalRequestedAt, v.ApprovalRequestedBy, v.ApprovalRequestedFromUserId, v.ApprovalRequestedFromName${VER_COLUMN}
       FROM dbo.Procedures p
       LEFT JOIN dbo.LibrarySections sec ON sec.SectionId = p.SectionId
       LEFT JOIN dbo.ProcedureVersions v ON v.Slug = p.Slug
       ORDER BY p.SortOrder, p.Slug, v.VersionNo DESC`,
    );

    const published = new Set(rows.filter(row => row.Status === "published").map(row => String(row.Slug)));
    const bySlug = new Map<string, { versions: unknown[]; [key: string]: unknown }>();
    for (const row of rows) {
      const slug = String(row.Slug);
      let record = bySlug.get(slug);
      if (!record) {
        const audience = splitAudience(row.Audience);
        if (!canAccessProcedure(roles, audience, String(row.EndorsementAuthority ?? "team"))) continue;
        if (archived.has(slug) !== archivedOnly) continue;
        record = {
          ...(archived.has(slug) ? { archivedAt: archived.get(slug)!.at, archivedBy: archived.get(slug)!.by } : {}),
          audience,
          endorsementAuthority: row.EndorsementAuthority ?? "team",
          endorsementVersion: Number(row.EndorsementVersion ?? 0),
          category: String(row.Category),
          sectionId: row.SectionId === null || row.SectionId === undefined ? null : Number(row.SectionId),
          sectionName: row.SectionName ?? null,
          order: Number(row.SortOrder),
          owner: row.Owner ?? undefined,
          slug,
          versions: [],
        };
        bySlug.set(slug, record);
      }
      if (!row.VersionId) continue;
      if (String(row.Status) === "draft" && !isEditor && published.has(slug)) continue;

      record.versions.push({
        approvedAt: toIsoDateTime(row.ApprovedAt),
        approvedBy: row.ApprovedBy ?? undefined,
        blocks: parseBlocks(row.BlocksJson, slug, (message) => context.warn(message)),
        createdAt: toIsoDateTime(row.CreatedAt),
        createdBy: String(row.CreatedBy),
        publishedAt: toIsoDateTime(row.PublishedAt),
        ...approvalRequestOf(row),
        reviewDue: toIsoDate(row.ReviewDue),
        ...(rowVerHex(row.RowVer) ? { rowVersion: rowVerHex(row.RowVer) } : {}),
        status: String(row.Status),
        summary: String(row.Summary),
        title: String(row.Title),
        version: Number(row.VersionNo),
        versionId: String(row.VersionId),
      });
    }

    const approvers = isEditor ? await listApprovers(context) : [];
    return { status: 200, jsonBody: { approvers, procedures: [...bySlug.values()] } };
  } catch (error: any) {
    context.error("getProcedures failed:", error.message);
    return errorResponse("Get procedures failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getProcedures", { methods: ["GET"], authLevel: "anonymous", handler: getProcedures });
