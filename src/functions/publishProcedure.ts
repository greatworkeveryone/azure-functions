// POST /api/publishProcedure   { slug, versionId, reviewIntervalMonths }
//
// Promotes a draft, stamping the approver FROM THE TOKEN, never from the body, because
// "who approved this" is the assurance the endpoint exists to provide. A director
// publishes; admin alone does not (requireProcedureApprover).
//
// The draft is read and locked first, and nothing is archived unless it is still
// there. A second Publish of the same draft (two directors asked, two tabs, a retry
// after a timeout) finds no draft, answers 409 and changes nothing: before, it
// archived the version the first one had just published, promoted nothing and
// committed, and the procedure vanished for staff. If the promotion still changes
// nothing, the transaction is rolled back, not committed.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  executeQuery,
  rollbackTransaction,
} from "../db";
import { APPROVAL_POLICIES, APPROVAL_SUBJECTS } from "../escalation/approvals/policies";
import { concludeApproval } from "../escalation/approvals/raise";
import { resolveLedgerActor } from "../ledger/actor";
import { errorResponse, extractToken, unauthorizedResponse, userInfoFromToken } from "../auth";
import { requireProcedureApprover, readCallerRoles } from "../procedureAccess";
import { canEndorseProcedure } from "../procedureEndorsement";
import { splitAudience } from "../procedureLibrary";
import { parseDraftToken, procedureRowVerExists, rowVerHex } from "../procedureDraftToken";
import { REVIEW_INTERVALS } from "../procedureLibrary";

const DRAFT_CHANGED: HttpResponseInit = {
  jsonBody: { code: "DRAFT_CHANGED", error: "The text changed since you read it. Reload to read the latest draft before approving it." },
  status: 409,
};

const NO_DRAFT: HttpResponseInit = {
  jsonBody: { error: "No matching draft to publish: it was already published or replaced." },
  status: 409,
};

export async function publishProcedure(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  // Narrower than editing: writing an SOP and putting it into force are different acts.
  const denied = await requireProcedureApprover(request);
  if (denied) return denied;

  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  let connection;
  let inTransaction = false;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const slug = String(body?.slug ?? "").trim();
    const versionId = String(body?.versionId ?? "").trim();
    const months = Number(body?.reviewIntervalMonths ?? 12);

    // Optional `draftToken`: the draft version token (getProcedures' rowVersion, or createdAt) the approver read.
    // A draft saved since is refused with 409 DRAFT_CHANGED; without a token (an old client) publish works as before.
    const draftToken = parseDraftToken(body?.draftToken);
    if (draftToken.kind === "bad") {
      return { status: 400, jsonBody: { error: "draftToken must be the version of the draft you read" } };
    }

    if (!slug || !versionId) {
      return { status: 400, jsonBody: { error: "slug and versionId are required" } };
    }
    if (!REVIEW_INTERVALS.includes(months)) {
      return {
        status: 400,
        jsonBody: { error: `reviewIntervalMonths must be one of ${REVIEW_INTERVALS.join(", ")}` },
      };
    }

    const approver = userInfoFromToken(token);
    const approverName = approver?.name ?? approver?.email;
    if (!approverName) {
      return { status: 403, jsonBody: { error: "Could not identify the approver" } };
    }

    connection = await createRequestConnection(token);
    await beginTransaction(connection);
    inTransaction = true;

    const key = [
      { name: "Slug", type: TYPES.NVarChar, value: slug },
      { name: "VersionId", type: TYPES.UniqueIdentifier, value: versionId },
    ];

    const policy = await executeQuery(connection,
      "SELECT Audience, EndorsementAuthority FROM dbo.Procedures WITH (UPDLOCK, HOLDLOCK) WHERE Slug = @Slug",
      [{ name: "Slug", type: TYPES.NVarChar, value: slug }]);
    const roles = await readCallerRoles(request);
    if (roles === null || !policy[0] || !canEndorseProcedure(roles, splitAudience(policy[0].Audience), String(policy[0].EndorsementAuthority ?? "team"))) {
      await rollbackTransaction(connection);
      inTransaction = false;
      return { status: roles === null ? 503 : 403, jsonBody: { error: "This procedure requires endorsement by its team manager or the CFO/director, according to its authority setting." } };
    }

    // Read and lock the draft first: nothing is archived unless it is still there.
    const DRAFT_VER_COLUMN = (await procedureRowVerExists(connection)) ? ", RowVer" : "";
    const drafts = await executeQuery(
      connection,
      `SELECT VersionId, CreatedAt${DRAFT_VER_COLUMN} FROM dbo.ProcedureVersions WITH (UPDLOCK, ROWLOCK)
       WHERE Slug = @Slug AND VersionId = @VersionId AND Status = 'draft'`,
      key,
    );
    if (drafts.length === 0) {
      await rollbackTransaction(connection);
      inTransaction = false;
      return NO_DRAFT;
    }
    const read = drafts[0];
    const changed =
      draftToken.kind === "version"
        ? rowVerHex(read.RowVer) !== draftToken.hex
        : draftToken.kind === "time" && !(read.CreatedAt instanceof Date && Math.floor(read.CreatedAt.getTime() / 1000) === Math.floor(draftToken.at.getTime() / 1000));
    if (changed) {
      await rollbackTransaction(connection);
      inTransaction = false;
      return DRAFT_CHANGED;
    }

    // Retire the incumbent first: the one-published filtered index would
    // otherwise reject the promotion below.
    await executeQuery(
      connection,
      `UPDATE dbo.ProcedureVersions SET Status = 'archived' WHERE Slug = @Slug AND Status = 'published'`,
      [{ name: "Slug", type: TYPES.NVarChar, value: slug }],
    );

    const promoted = await executeQuery(
      connection,
      `UPDATE dbo.ProcedureVersions
       SET Status = 'published',
           ApprovedBy = @Approver,
           ApprovedAt = SYSUTCDATETIME(),
           PublishedAt = SYSUTCDATETIME(),
           ReviewDue = CASE WHEN @Months = 0 THEN NULL ELSE CAST(DATEADD(MONTH, @Months, SYSUTCDATETIME()) AS DATE) END
       OUTPUT INSERTED.VersionId
       WHERE Slug = @Slug AND VersionId = @VersionId AND Status = 'draft'`,
      [...key, { name: "Approver", type: TYPES.NVarChar, value: approverName }, { name: "Months", type: TYPES.Int, value: months }],
    );
    if (promoted.length === 0) {
      await rollbackTransaction(connection);
      inTransaction = false;
      return NO_DRAFT;
    }

    await commitTransaction(connection);
    inTransaction = false;
    // The approval the draft was waiting for is answered: end its escalation. Never undoes the publish.
    const answered = await resolveLedgerActor(request, connection).catch(() => null);
    if (answered) {
      await concludeApproval(connection, {
        actor: answered,
        code: "published",
        log: (message) => context.warn(message),
        policyKeys: [APPROVAL_POLICIES.procedure],
        subjectId: slug,
        subjectType: APPROVAL_SUBJECTS.procedure,
      });
    }
    return { status: 200, jsonBody: { ok: true } };
  } catch (error: any) {
    if (connection && inTransaction) await rollbackTransaction(connection).catch(() => undefined);
    context.error("publishProcedure failed:", error.message);
    return errorResponse("Publish procedure failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("publishProcedure", { methods: ["POST"], authLevel: "anonymous", handler: publishProcedure });
