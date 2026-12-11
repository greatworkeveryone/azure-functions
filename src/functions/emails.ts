// Emails — intake + promote actions for the Incoming page. Rows arrive from
// the email-sync queue (processEmailSync → upsertGraphEmails) or ingestEmail;
// `matchJobId` sets MatchedJobID deterministically. Promote endpoints turn
// an email into a Job, Quote, Invoice, job-timeline update
// (promoteEmailToJobUpdate) or a recorded director decision
// (recordEmailQuoteDecision), then flip it to 'promoted'.

import { createHash } from "node:crypto";
import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES, type Connection } from "tedious";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  executeQuery,
  rollbackTransaction,
} from "../db";
import { AppRole, extractToken, requireRole, verifiedIdentityFromRequest, unauthorizedResponse, errorResponse } from "../auth";
import { ACTION_ROLES } from "../action-roles";
import { generateReadSasUrl } from "../blob-storage";
import { EMAIL_ATTACHMENT_SHAPE, isBlobName, WR_ATTACHMENTS_SHAPES } from "../blob-names";
import { GraphEmail } from "../graph";
import { formatDocNumber, nameToAcronym } from "../doc-number";
import { matchJobId } from "../email/job-match";
import { parseSupplierInvoiceNumber } from "../supplier-invoice-number";
import { incomingMailbox, mailboxConfigError } from "../email/mailbox";
import { resolveInvoiceContractor } from "../invoice-contractor";
import { emailSyncQueueOutput, enqueueEmailSync } from "../email/sync-queue";
import { advanceJobStatus } from "../jobStatusHelpers";
import { assessSender, contractorAddressOf, senderRecordParams, senderRefusalBody } from "../email/sender-check";
import { AwaitingRole, JobEvent, JobStatus, nextState, type JobState } from "../jobStatusMachine";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { resolveActivePlannerTasks } from "../planner";
import { approveDirectorQuote, rejectQuote } from "../quote-decisions";
import { record } from "../ledger";
import { ledgerUserActor, resolveLedgerActor } from "../ledger/actor";
import { contractorFacts, jobScope, ledgerReason, quoteFacts } from "../ledger/moneyDecisions";
import { recordRefusal, recordRoleRefusal } from "../ledger/refusals";
import { LEDGER_LIMITS } from "../ledger/validate";
import { parseMoneyField } from "../money";
import { amountRefusal, jobMoneyRefusal, refusalResponse } from "../moneyRules";
import { loadJobForMoney, refuseMoneyChange } from "../moneyJob-db";
import { requireMoneyContext } from "../moneyGate";
import { linkDirectorReply } from "../email/director-reply-link";
import { showTestParam } from "../test-data";
import { escapeLikePattern } from "../searchUtils";
import { replyDecisionMessage, replyStatesDecision } from "../email/reply-decision";
import { errorMessage } from "../errorMessage";
import { todayInDarwin } from "../darwinDate";
import { recordNoDefaultAssignee, resolveDefaultAssigneeCovered } from "../jobDefaultAssignee";
import { isUniqueViolation } from "../sqlErrors";
import { emailScreeningRefusal } from "../emailScreening/gate";

// Server-generated email-attachment blobs land under emails/{messageId}/...
// where {messageId} is a sanitised, URL-safe slug. Used to reject ingest /
// claim attempts that point Attachments rows at arbitrary blob paths.
const EMAIL_BLOB_PREFIX_RE = /^emails\/[A-Za-z0-9_-]+\//;

// Shape returned next to the raw AttachmentBlobs string so the frontend can
// render click-to-open chips without a second round-trip for each file.
export interface EmailAttachmentDescriptor {
  blobName: string;
  fileName: string;
  url: string;
}

function hydrateAttachments(
  raw: string | null | undefined,
): EmailAttachmentDescriptor[] {
  if (!raw) return [];
  let names: unknown;
  try {
    names = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(names)) return [];
  const hour = 60 * 60 * 1000;
  return names
    .filter((n) => (typeof n === "string" && n.length > 0) || (typeof n === "object" && n !== null && "blobName" in n))
    .map((n) => {
      const blobName = typeof n === "string" ? n : (n as { blobName: string }).blobName;
      const fileName = typeof n === "string"
        ? (blobName.split("/").pop() ?? blobName)
        : (n as { blobName: string; fileName: string }).fileName;
      return { blobName, fileName };
    })
    // A stored name that is not minted gets no link (SEC-01) rather than failing the inbox.
    .filter((a) => isBlobName(a.blobName, WR_ATTACHMENTS_SHAPES))
    .map((a) => ({ ...a, url: generateReadSasUrl(a.blobName, hour) }));
}

const EMAIL_COLUMNS = `
  EmailID, FromAddress, FromName, Subject, Body, ReceivedAt,
  AttachmentBlobs, MatchedJobID, Status, ProcessedAt, CreatedAt,
  AIParsedAt, AIClassification, AIConfidence, AIParsedData,
  AIFlaggedForReview, Source, SenderAuthenticated, AuthenticationResults
`;

// ── GET /api/getEmails ───────────────────────────────────────────────────────
// Query params:
//   statuses  — comma-separated list, e.g. "unread,matched" (default: unread,matched)
//   page      — 1-based page number (default: 1)
//   pageSize  — rows per page (default: 50, max: 100)
//   search    — optional free-text; filters by FromAddress or Subject (LIKE)
//   flagged   — "true" lists only email the AI couldn't read (AIFlaggedForReview);
//               otherwise those are left out, as the inbox always has. They are
//               never hidden from staff altogether (DL-34): Incoming shows them
//               under "AI couldn't read", and unflagEmail puts one back.

// Each status becomes a parameter; a long list is a mistake, not a filter.
const MAX_STATUS_FILTERS = 20;

export async function getEmails(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL]);
  if (denied) return denied;

  const rawStatuses = request.query.get("statuses") ?? "unread,matched";
  const statusList = rawStatuses
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (statusList.length > MAX_STATUS_FILTERS) {
    return { status: 400, jsonBody: { error: `statuses accepts at most ${MAX_STATUS_FILTERS} values` } };
  }

  const page = Math.max(1, Number(request.query.get("page") ?? "1"));
  const pageSize = Math.min(100, Math.max(1, Number(request.query.get("pageSize") ?? "50")));
  const offset = (page - 1) * pageSize;
  const search = request.query.get("search")?.trim() || undefined;

  const flaggedOnly = request.query.get("flagged") === "true";
  const whereParts: string[] = [flaggedOnly ? "AIFlaggedForReview = 1" : "AIFlaggedForReview = 0"];
  const params: { name: string; type: any; value: any }[] = [];

  if (search) {
    // User text is a literal, not a pattern: % _ [ are escaped (one scan per wildcard otherwise).
    whereParts.push("(FromAddress LIKE @Search ESCAPE '\\' OR Subject LIKE @Search ESCAPE '\\')");
    params.push({ name: "Search", type: TYPES.NVarChar, value: `%${escapeLikePattern(search)}%` });
  }

  if (statusList.length === 1) {
    whereParts.push("Status = @Status");
    params.push({ name: "Status", type: TYPES.NVarChar, value: statusList[0] });
  } else if (statusList.length > 1) {
    // Build Status IN (@S0, @S1, ...) from the validated list
    const placeholders = statusList.map((_, i) => `@S${i}`).join(", ");
    whereParts.push(`Status IN (${placeholders})`);
    statusList.forEach((s, i) =>
      params.push({ name: `S${i}`, type: TYPES.NVarChar, value: s }),
    );
  }

  // Test emails (D9) only with the admin's Show test data on.
  whereParts.push("(IsTest = 0 OR @ShowTest = 1)");
  params.push(await showTestParam(request));
  const where = `WHERE ${whereParts.join(" AND ")}`;

  let connection;
  try {
    connection = await createRequestConnection(token);

    const countRows = await executeQuery(
      connection,
      `SELECT COUNT(*) AS Total FROM Emails ${where}`,
      params,
    );
    const total = (countRows[0]?.Total as number) ?? 0;

    const rows = await executeQuery(
      connection,
      `SELECT ${EMAIL_COLUMNS} FROM Emails ${where}
       ORDER BY ReceivedAt DESC
       OFFSET @Offset ROWS FETCH NEXT @PageSize ROWS ONLY`,
      [...params,
        { name: "Offset",   type: TYPES.Int, value: offset },
        { name: "PageSize", type: TYPES.Int, value: pageSize },
      ],
    );
    const emails = rows.map((row) => ({
      ...row,
      attachments: hydrateAttachments(row.AttachmentBlobs as string | null),
    }));
    return { status: 200, jsonBody: { count: emails.length, emails, page, pageSize, total } };
  } catch (error: any) {
    context.error("getEmails failed:", error.message);
    return errorResponse("Failed to fetch emails", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getEmail?emailId=N ─────────────────────────────────────────────
// Single-email lookup used by the Quote step's "View email" affordance when a
// user is validating an AI-parsed quote. Returns 404 if the id doesn't exist.

async function getEmail(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL]);
  if (denied) return denied;

  const emailId = Number(request.query.get("emailId"));
  if (!emailId) {
    return { status: 400, jsonBody: { error: "emailId (number) is required" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(
      connection,
      `SELECT ${EMAIL_COLUMNS} FROM Emails WHERE EmailID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: emailId }],
    );
    if (rows.length === 0) {
      return { status: 404, jsonBody: { error: "Email not found" } };
    }
    const row = rows[0];
    return {
      status: 200,
      jsonBody: {
        email: {
          ...row,
          attachments: hydrateAttachments(row.AttachmentBlobs as string | null),
        },
      },
    };
  } catch (error: any) {
    context.error("getEmail failed:", error.message);
    return errorResponse("Failed to fetch email", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/ingestEmail ────────────────────────────────────────────────────
// Body: { MessageID, FromAddress, Subject, Body, ReceivedAt, AttachmentBlobs? }
// Called by whatever email pipeline lands messages in our inbox. Dedupes on
// MessageID so replays are safe. Stamped Source = 'ingest' (never from the
// body) — FromAddress is caller-supplied, so these rows can't record a
// director decision.

const MAX_INGEST_ATTACHMENTS = 50;

export async function ingestEmail(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.ACCOUNTS_APPROVAL, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`ingestEmail:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { MessageID, FromAddress, Subject, Body, ReceivedAt, AttachmentBlobs } = body ?? {};
    if (!MessageID || typeof MessageID !== "string") {
      return { status: 400, jsonBody: { error: "MessageID (string) required" } };
    }
    const ingestBlobNames: string[] = [];

    // AttachmentBlobs is either a JSON array of blob-name strings or a JSON
    // array of { blobName, fileName } objects. Reject anything outside the
    // email-sync prefix so a caller can't slip Attachments rows pointing at
    // arbitrary blob paths into the inbox.
    if (typeof AttachmentBlobs === "string" && AttachmentBlobs.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(AttachmentBlobs);
      } catch {
        return { status: 400, jsonBody: { error: "AttachmentBlobs must be valid JSON" } };
      }
      if (!Array.isArray(parsed)) {
        return { status: 400, jsonBody: { error: "AttachmentBlobs must be a JSON array" } };
      }
      if (parsed.length > MAX_INGEST_ATTACHMENTS) {
        return { status: 400, jsonBody: { error: `AttachmentBlobs accepts at most ${MAX_INGEST_ATTACHMENTS} entries` } };
      }
      for (const entry of parsed) {
        const blobName = typeof entry === "string"
          ? entry
          : (entry && typeof entry === "object" && "blobName" in entry && typeof (entry as { blobName: unknown }).blobName === "string"
            ? (entry as { blobName: string }).blobName
            : null);
        if (!isBlobName(blobName, EMAIL_ATTACHMENT_SHAPE)) {
          return { status: 400, jsonBody: { error: "AttachmentBlobs entries must be email-attachments/{messageId}/{uuid} names" } };
        }
        ingestBlobNames.push(blobName);
      }
    }

    connection = await createRequestConnection(token);

    // A blob belongs to the email it arrived on. Pointing a new row at another
    // email's attachment would let an invoice be re-homed under a made-up sender.
    if (ingestBlobNames.length > 0) {
      const owned = await executeQuery(
        connection,
        `SELECT TOP 1 MessageID FROM Emails
          WHERE MessageID <> @MessageID
            AND (${ingestBlobNames.map((_, i) => `AttachmentBlobs LIKE @B${i} ESCAPE '\\'`).join(" OR ")})`,
        [
          { name: "MessageID", type: TYPES.NVarChar, value: MessageID },
          ...ingestBlobNames.map((b, i) => ({ name: `B${i}`, type: TYPES.NVarChar, value: `%${escapeLikePattern(b)}%` })),
        ],
      );
      if (owned.length > 0) {
        return { status: 409, jsonBody: { error: "AttachmentBlobs entries already belong to another email" } };
      }
    }

    // Deterministic job match — shared with the Graph sync and the parse
    // worker (src/email/job-ref.ts) so MatchedJobID means the same everywhere.
    const matchedJobId = await matchJobId(
      connection,
      typeof Subject === "string" ? Subject : null,
      typeof Body === "string" ? Body : null,
    );

    await executeQuery(
      connection,
      `IF NOT EXISTS (SELECT 1 FROM Emails WHERE MessageID = @MessageID)
         INSERT INTO Emails
           (MessageID, FromAddress, Subject, Body, ReceivedAt, AttachmentBlobs,
            MatchedJobID, Status, Source)
         VALUES
           (@MessageID, @FromAddress, @Subject, @Body, @ReceivedAt, @AttachmentBlobs,
            @MatchedJobID, @Status, 'ingest');`,
      [
        { name: "MessageID", type: TYPES.NVarChar, value: MessageID },
        { name: "FromAddress", type: TYPES.NVarChar, value: FromAddress ?? null },
        { name: "Subject", type: TYPES.NVarChar, value: Subject ?? null },
        { name: "Body", type: TYPES.NVarChar, value: Body ?? null },
        { name: "ReceivedAt", type: TYPES.DateTime2, value: ReceivedAt ?? null },
        { name: "AttachmentBlobs", type: TYPES.NVarChar, value: AttachmentBlobs ?? null },
        { name: "MatchedJobID", type: TYPES.Int, value: matchedJobId },
        { name: "Status", type: TYPES.NVarChar, value: matchedJobId ? "matched" : "unread" },
      ],
    );

    const stored = await executeQuery(
      connection,
      `SELECT ${EMAIL_COLUMNS} FROM Emails WHERE MessageID = @MessageID`,
      [{ name: "MessageID", type: TYPES.NVarChar, value: MessageID }],
    );
    return { status: 200, jsonBody: { email: stored[0] } };
  } catch (error: any) {
    context.error("ingestEmail failed:", error.message);
    return errorResponse("Ingest email failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/promoteEmailToQuote ───────────────────────────────────────────
// Body: { EmailID, Amount?, ContractorID?, ContractorName?, Notes?, CreatedBy? }
// Creates a Quote against the email's MatchedJobID and flips the email to
// "promoted". The amount is usually extracted from the email body by the
// upstream parser; fall back to a user-supplied figure if absent.

export async function promoteEmailToQuote(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.promoteEmail.gate);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`promoteEmailToQuote:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { EmailID, JobID, Amount: rawAmount, ContractorID, ContractorName, Notes, confirmUnverifiedSender } = body ?? {};
    if (typeof EmailID !== "number") {
      return { status: 400, jsonBody: { error: "EmailID (number) required" } };
    }
    const amount = parseMoneyField(rawAmount, "Amount");
    if (!amount.ok) return { status: 400, jsonBody: { error: amount.error } };
    const Amount = amount.value;
    // J3: a quote is added with an amount above $0, by email as by hand.
    const badAmount = amountRefusal(Amount, "Amount", true);
    if (badAmount) return refusalResponse(badAmount);
    // CreatedBy is derived from the verified token, by name: separation of
    // duties compares it with the approver's name (J3). Body field is ignored.
    const CreatedBy = identity.name;

    connection = await createRequestConnection(token);

    const emailRows = await executeQuery(
      connection,
      `SELECT EmailID, MatchedJobID, ReceivedAt, AIClassification, FromAddress, Source, SenderAuthenticated FROM Emails WHERE EmailID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );
    const email = emailRows[0];
    if (!email) {
      return { status: 404, jsonBody: { error: "Email not found" } };
    }
    // U4: a dangerous email takes no money action until a manager has approved it with a reason (off unless the emailScreening flag is on).
    const screened = await emailScreeningRefusal(connection, EmailID, (message) => context.error(message));
    if (screened) return { status: screened.status, jsonBody: screened.body };
    // SECS-02: mail that cannot be tied to the contractor needs the promoter's say-so, kept on the quote.
    const sender = assessSender(email, await contractorAddressOf(connection, typeof ContractorID === "number" ? ContractorID : null));
    if (sender.check !== "verified" && confirmUnverifiedSender !== true) {
      return { status: 422, jsonBody: senderRefusalBody(sender) };
    }
    // JobID from the request body takes precedence; fall back to MatchedJobID on the email row.
    const jobId = (typeof JobID === "number" ? JobID : null) ?? (email.MatchedJobID as number | null);
    if (!jobId) {
      return {
        status: 400,
        jsonBody: { error: "JobID required (or email must be matched to a job)." },
      };
    }

    // J3: the quote, its number and the email flip commit together, on a job
    // read under lock that still takes money records.
    await beginTransaction(connection);
    try {
      const moneyJob = await loadJobForMoney(connection, jobId);
      if (!moneyJob) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Job not found" } };
      }
      const jobRefusal = jobMoneyRefusal(moneyJob);
      if (jobRefusal) {
        return await refuseMoneyChange(connection, request, {
          attempted: "quote.create",
          jobId,
          refusal: jobRefusal,
          state: { jobStatus: moneyJob.status, sourceEmailId: EmailID },
          subject: { id: jobId, type: "job" },
        });
      }

      const seqRows = await executeQuery(
        connection,
        "SELECT ISNULL(MAX(Seq), 0) + 1 AS NextSeq FROM Quotes WHERE JobID = @JobID",
        [{ name: "JobID", type: TYPES.Int, value: jobId }],
      );
      const nextSeq = (seqRows[0]?.NextSeq as number) ?? 1;
      const quoteNumber = formatDocNumber({
        prefix: "QT",
        jobId,
        acronym: nameToAcronym(ContractorName ?? ""),
        seq: nextSeq,
      });

      // Only mark as needing AI validation when the email was actually AI-classified as
      // a quote. If the user promoted it manually (email classified as something else),
      // stamp AIValidatedAt immediately so the banner never appears.
      const needsAIValidation = (email.AIClassification as string | null) === "quote";
      const inserted = await executeQuery(
        connection,
        needsAIValidation
          ? `INSERT INTO Quotes
               (JobID, QuoteNumber, Seq, ContractorID, ContractorName, Amount,
                Notes, SourceEmailID, ReceivedAt, CreatedBy, CreatedByOid,
                SenderCheck, SenderAddress, SenderConfirmedBy, SenderConfirmedAt)
             OUTPUT INSERTED.QuoteID
             VALUES
               (@JobID, @QuoteNumber, @Seq, @ContractorID, @ContractorName, @Amount,
                @Notes, @EmailID, @ReceivedAt, @CreatedBy, @CreatedByOid,
                @SenderCheck, @SenderAddress, @SenderConfirmedBy, @SenderConfirmedAt);`
          : `INSERT INTO Quotes
               (JobID, QuoteNumber, Seq, ContractorID, ContractorName, Amount,
                Notes, SourceEmailID, ReceivedAt, CreatedBy, CreatedByOid, AIValidatedAt, AIValidatedBy,
                SenderCheck, SenderAddress, SenderConfirmedBy, SenderConfirmedAt)
             OUTPUT INSERTED.QuoteID
             VALUES
               (@JobID, @QuoteNumber, @Seq, @ContractorID, @ContractorName, @Amount,
                @Notes, @EmailID, @ReceivedAt, @CreatedBy, @CreatedByOid, SYSUTCDATETIME(), @AIValidatedBy,
                @SenderCheck, @SenderAddress, @SenderConfirmedBy, @SenderConfirmedAt);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "QuoteNumber", type: TYPES.NVarChar, value: quoteNumber },
          { name: "Seq", type: TYPES.Int, value: nextSeq },
          { name: "ContractorID", type: TYPES.Int, value: ContractorID ?? null },
          { name: "ContractorName", type: TYPES.NVarChar, value: ContractorName ?? null },
          { name: "Amount", type: TYPES.Decimal, value: Amount ?? null },
          { name: "Notes", type: TYPES.NVarChar, value: Notes ?? null },
          { name: "EmailID", type: TYPES.Int, value: EmailID },
          { name: "ReceivedAt", type: TYPES.DateTime2, value: email.ReceivedAt ?? null },
          { name: "CreatedBy", type: TYPES.NVarChar, value: CreatedBy ?? null },
          { name: "CreatedByOid", type: TYPES.NVarChar, value: callerOid },
          ...senderRecordParams(sender, CreatedBy),
          ...(needsAIValidation ? [] : [{ name: "AIValidatedBy", type: TYPES.NVarChar, value: CreatedBy ?? null }]),
        ],
      );
      const newQuoteId = inserted[0].QuoteID as number;

      // Same as a typed-in quote (upsertQuote): the history entry, and the job
      // moving on to quote approval, commit with the quote (S1-5, 13 Oct L6).
      const amountLabel = typeof Amount === "number" ? ` · $${Amount.toLocaleString()}` : "";
      const contractorLabel = ContractorName ? ` · ${ContractorName}` : "";
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, QuoteID, SourceEmailID)
         VALUES (@JobID, @CreatedBy, @Text, 'quote_added', @QuoteID, @EmailID);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          { name: "Text", type: TYPES.NVarChar, value: `Added quote ${quoteNumber}${contractorLabel}${amountLabel} from an email` },
          { name: "QuoteID", type: TYPES.Int, value: newQuoteId },
          { name: "EmailID", type: TYPES.Int, value: EmailID },
        ],
      );
      await advanceJobStatus(connection, jobId, JobEvent.QUOTE_RECEIVED, {
        actor: identity.name,
        quoteId: newQuoteId,
        note: `Quote ${quoteNumber} received — awaiting approval.`,
      });

      await executeQuery(
        connection,
        `UPDATE Emails SET Status = 'promoted', ProcessedAt = SYSUTCDATETIME()
         WHERE EmailID = @Id`,
        [{ name: "Id", type: TYPES.Int, value: EmailID }],
      );
      await commitTransaction(connection);

      return { status: 200, jsonBody: { quoteId: newQuoteId, jobId } };
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
  } catch (error: any) {
    context.error("promoteEmailToQuote failed:", error.message);
    return errorResponse("Promote email failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/archiveEmail ──────────────────────────────────────────────────
// Body: { EmailID: number }
// Sets Status = 'archived' and stamps ProcessedAt so the email leaves the
// active inbox without being tied to a job/quote/invoice. Who archived it and
// when are stamped on the row (ArchivedBy/ArchivedAt, migration 133) and
// ledgered (email.archive), all in one transaction (SEC-05).

async function archiveEmail(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`archiveEmail:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { EmailID } = body ?? {};
    if (typeof EmailID !== "number") {
      return { status: 400, jsonBody: { error: "EmailID (number) required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      const archived = await executeQuery(
        connection,
        `UPDATE Emails SET Status = 'archived', ProcessedAt = SYSUTCDATETIME(),
                ArchivedAt = SYSUTCDATETIME(), ArchivedBy = @ArchivedBy
         OUTPUT INSERTED.EmailID, INSERTED.MatchedJobID, DELETED.Status AS PreviousStatus
         WHERE EmailID = @Id`,
        [
          { name: "Id", type: TYPES.Int, value: EmailID },
          { name: "ArchivedBy", type: TYPES.NVarChar, value: identity.name },
        ],
      );
      if (archived.length === 0) {
        await rollbackTransaction(connection);
        return { status: 404, jsonBody: { error: "Email not found" } };
      }
      await record(connection, {
        action: "email.archive",
        actor,
        after: { status: "archived" },
        before: { status: (archived[0].PreviousStatus as string | null) ?? null },
        jobId: (archived[0].MatchedJobID as number | null) ?? null,
        subject: { id: EmailID, type: "email" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    return { status: 200, jsonBody: { ok: true } };
  } catch (error: any) {
    context.error("archiveEmail failed:", error.message);
    return errorResponse("Archive email failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/flagEmailForReview ────────────────────────────────────────────
// Body: { EmailID: number }
// Sets AIFlaggedForReview = 1, removing the email from the active inbox and
// surfacing it on the admin Flagged Incoming page for model review.

async function flagEmailForReview(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`flagEmailForReview:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { EmailID } = body ?? {};
    if (typeof EmailID !== "number") {
      return { status: 400, jsonBody: { error: "EmailID (number) required" } };
    }

    connection = await createRequestConnection(token);
    await executeQuery(
      connection,
      `UPDATE Emails SET AIFlaggedForReview = 1 WHERE EmailID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );

    return { status: 200, jsonBody: { ok: true } };
  } catch (error: any) {
    context.error("flagEmailForReview failed:", error.message);
    return errorResponse("Flag email for review failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/promoteEmailToJob ─────────────────────────────────────────────
// Body: { EmailID: number, CreatedBy?: string }
// Creates a Job row sourced from the email (title from subject), marks the
// email as 'promoted', and returns the new job id.

async function promoteEmailToJob(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.promoteEmail.gate);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`promoteEmailToJob:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { EmailID, ExistingJobID } = body ?? {};
    if (typeof EmailID !== "number") {
      return { status: 400, jsonBody: { error: "EmailID (number) required" } };
    }
    // CreatedBy is derived from the verified token; body field is ignored.
    const CreatedBy = callerOid;

    connection = await createRequestConnection(token);

    let jobId: number;

    if (typeof ExistingJobID === "number") {
      // Job was already created by the caller (e.g. EmailJobForm) — just mark the email.
      jobId = ExistingJobID;
    } else {
      const emailRows = await executeQuery(
        connection,
        `SELECT EmailID, Subject FROM Emails WHERE EmailID = @Id`,
        [{ name: "Id", type: TYPES.Int, value: EmailID }],
      );
      if (!emailRows[0]) {
        return { status: 404, jsonBody: { error: "Email not found" } };
      }

      const subject = (emailRows[0].Subject as string | null) ?? "Email job";
      const title = subject.length > 200 ? subject.slice(0, 200) : subject;

      const owner = await resolveDefaultAssigneeCovered(connection, { buildingId: null, kind: "facilities", today: todayInDarwin() });
      const inserted = await executeQuery(
        connection,
        `INSERT INTO Jobs (Title, Status, CreatedBy, CreationMethod, SourceEmailID, AssignedTo, AssignedToUserID)
         OUTPUT INSERTED.JobID
         VALUES (@Title, 'New', @CreatedBy, 'email', @EmailID, @AssignedTo, @AssignedToUserID)`,
        [
          { name: "AssignedTo", type: TYPES.NVarChar, value: owner?.name ?? null },
          { name: "AssignedToUserID", type: TYPES.Int, value: owner?.userId ?? null },
          { name: "Title", type: TYPES.NVarChar, value: title },
          { name: "CreatedBy", type: TYPES.NVarChar, value: CreatedBy ?? null },
          { name: "EmailID", type: TYPES.Int, value: EmailID },
        ],
      );
      jobId = inserted[0].JobID as number;
      if (!owner) await recordNoDefaultAssignee(connection, jobId, "facilities", "Floorplan");
    }

    await executeQuery(
      connection,
      `UPDATE Emails SET Status = 'promoted', ProcessedAt = SYSUTCDATETIME()
       WHERE EmailID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );

    return { status: 200, jsonBody: { jobId } };
  } catch (error: any) {
    context.error("promoteEmailToJob failed:", error.message);
    return errorResponse("Promote email to job failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/promoteEmailToInvoice ─────────────────────────────────────────
// Body: { EmailID, JobID, Amount?, ContractorID?, ContractorName?, Description?, CreatedBy?,
//         InvoiceNumber?, SupplierInvoiceNumber? }
// Creates an Invoice row linked to the job, marks the email as 'promoted'.
// ContractorID is stored when the request has it (the picker, or the quote or
// order the invoice answers); a name on its own is never matched to a contractor.

export async function promoteEmailToInvoice(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.promoteEmail.gate);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`promoteEmailToInvoice:${callerOid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { EmailID, JobID, Amount: rawAmount, ContractorID, ContractorName, Description, InvoiceNumber, SupplierInvoiceNumber, confirmUnverifiedSender } = body ?? {};
    if (typeof EmailID !== "number" || typeof JobID !== "number") {
      return {
        status: 400,
        jsonBody: { error: "EmailID and JobID (numbers) are required" },
      };
    }
    // InvoiceNumber here is what the AI extracted from the supplier's invoice
    // (or the operator corrected it to), so it is also the supplier's number.
    const supplierNumber = parseSupplierInvoiceNumber(SupplierInvoiceNumber ?? InvoiceNumber);
    if (!supplierNumber.ok) return { status: 400, jsonBody: { error: supplierNumber.error } };
    const amount = parseMoneyField(rawAmount, "Amount");
    if (!amount.ok) return { status: 400, jsonBody: { error: amount.error } };
    const Amount = amount.value;
    // J3: an invoice is added with an amount above $0, by email as by hand.
    const badAmount = amountRefusal(Amount, "Amount", true);
    if (badAmount) return refusalResponse(badAmount);
    // CreatedBy is derived from the verified token, by name: separation of
    // duties compares it with the approver's name (J3). Body field is ignored.
    const CreatedBy = identity.name;

    connection = await createRequestConnection(token);

    // The contractor by id, when the request names one; otherwise just the name.
    const contractor = await resolveInvoiceContractor(connection, { ContractorID, ContractorName });
    if (!contractor.ok) return { status: 400, jsonBody: { error: contractor.error } };

    // SECS-02: mail that cannot be tied to the contractor needs the promoter's say-so, kept on the invoice.
    const senderRows = await executeQuery(
      connection,
      `SELECT EmailID, FromAddress, Source, SenderAuthenticated FROM Emails WHERE EmailID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );
    if (!senderRows[0]) return { status: 404, jsonBody: { error: "Email not found" } };
    // U4: as for a quote, a dangerous email needs a manager's approval first.
    const screened = await emailScreeningRefusal(connection, EmailID, (message) => context.error(message));
    if (screened) return { status: screened.status, jsonBody: screened.body };
    const sender = assessSender(senderRows[0], await contractorAddressOf(connection, contractor.id as number | null));
    if (sender.check !== "verified" && confirmUnverifiedSender !== true) {
      return { status: 422, jsonBody: senderRefusalBody(sender) };
    }

    // J3: the invoice and the email flip commit together, on a job read under
    // lock that still takes money records. An emailed invoice is a
    // contractor's (incoming), so a done job needs its reopen (decision 18
    // lets only outgoing invoices through).
    await beginTransaction(connection);
    try {
      const moneyJob = await loadJobForMoney(connection, JobID);
      if (!moneyJob) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Job not found" } };
      }
      const jobRefusal = jobMoneyRefusal(moneyJob, { outgoingInvoice: false });
      if (jobRefusal) {
        return await refuseMoneyChange(connection, request, {
          attempted: "invoice.create",
          jobId: JobID,
          refusal: jobRefusal,
          state: { jobStatus: moneyJob.status, sourceEmailId: EmailID },
          subject: { id: JobID, type: "job" },
        });
      }

      const inserted = await executeQuery(
        connection,
        `INSERT INTO JobInvoices
           (JobID, Amount, ContractorID, ContractorName, InvoiceNumber, SupplierInvoiceNumber, Notes, SourceEmailID, CreatedBy, CreatedByOid, Status,
            SenderCheck, SenderAddress, SenderConfirmedBy, SenderConfirmedAt)
         OUTPUT INSERTED.JobInvoiceID
         VALUES (@JobID, @Amount, @ContractorID, @ContractorName, @InvoiceNumber, @SupplierInvoiceNumber, @Description, @EmailID, @CreatedBy, @CreatedByOid, 'pending',
                 @SenderCheck, @SenderAddress, @SenderConfirmedBy, @SenderConfirmedAt)`,
        [
          { name: "JobID", type: TYPES.Int, value: JobID },
          { name: "Amount", type: TYPES.Decimal, value: Amount ?? null },
          { name: "ContractorID", type: TYPES.Int, value: contractor.id ?? null },
          { name: "ContractorName", type: TYPES.NVarChar, value: contractor.name ?? null },
          { name: "InvoiceNumber", type: TYPES.NVarChar, value: InvoiceNumber ?? null },
          { name: "SupplierInvoiceNumber", type: TYPES.NVarChar, value: supplierNumber.value ?? null },
          { name: "Description", type: TYPES.NVarChar, value: Description ?? null },
          { name: "EmailID", type: TYPES.Int, value: EmailID },
          { name: "CreatedBy", type: TYPES.NVarChar, value: CreatedBy ?? null },
          { name: "CreatedByOid", type: TYPES.NVarChar, value: callerOid },
          ...senderRecordParams(sender, CreatedBy),
        ],
      );
      const invoiceId = inserted[0].JobInvoiceID as number;

      // Same as a typed-in invoice (upsertJobInvoice): the history entry, and
      // the job at Work moving on to accounts, commit with the invoice (S1-5, 13 Oct L16).
      const amountLabel = typeof Amount === "number" ? ` · $${Amount.toLocaleString()}` : "";
      const contractorLabel = contractor.name ? ` · ${contractor.name}` : "";
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, InvoiceID, SourceEmailID)
         VALUES (@JobID, @CreatedBy, @Text, 'invoice_added', @InvoiceID, @EmailID);`,
        [
          { name: "JobID", type: TYPES.Int, value: JobID },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          { name: "Text", type: TYPES.NVarChar, value: `Added invoice${contractorLabel}${amountLabel} from an email` },
          { name: "InvoiceID", type: TYPES.Int, value: invoiceId },
          { name: "EmailID", type: TYPES.Int, value: EmailID },
        ],
      );
      await advanceJobStatus(connection, JobID, JobEvent.WORK_COMPLETED, {
        actor: identity.name,
        invoiceId,
        note: "Invoice received — awaiting accounts review.",
      });

      await executeQuery(
        connection,
        `UPDATE Emails SET Status = 'promoted', ProcessedAt = SYSUTCDATETIME()
         WHERE EmailID = @Id`,
        [{ name: "Id", type: TYPES.Int, value: EmailID }],
      );
      await commitTransaction(connection);

      return { status: 200, jsonBody: { invoiceId } };
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
  } catch (error: any) {
    context.error("promoteEmailToInvoice failed:", error.message);
    return errorResponse("Promote email to invoice failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// Promote and file-on-job roles: the who-can-do-what table (action-roles.ts:
// promoteEmail, recordEmailOnJob), which the frontend reads too.

const MAX_SQL_INT = 2147483647;
const MAX_NOTE_LENGTH = 4000;

function isValidId(x: unknown): x is number {
  return typeof x === "number" && Number.isInteger(x) && x > 0 && x <= MAX_SQL_INT;
}

// Email already consumed by a promote / decision — can't be acted on again.
function alreadyHandledResponse(status: string | null): HttpResponseInit | null {
  return status === "promoted" || status === "archived"
    ? { status: 422, jsonBody: { error: `Email is already ${status}` } }
    : null;
}

// ── POST /api/promoteEmailToJobUpdate ───────────────────────────────────────
// Body: { EmailID: number, JobID: number, Text: string, MarkWorkCompleted refused with 422 }
// Records a reply on an existing job as a timeline note (EventType
// 'email_update', SourceEmailID set) and optionally fires WORK_COMPLETED:
// pre-check nextState(current, WORK_COMPLETED) — null → 422, nothing
// written — then advanceJobStatus; !advanced (the job moved underneath us)
// → 409 and rollback. Note + status change + email flip are one transaction.

export const WORK_COMPLETE_ELSEWHERE =
  "A reply can't mark work complete. Mark it complete on the purchase order, or on a contract or internal job add the contractor's invoice. The note can still be filed.";

interface PromoteEmailToJobUpdateBody {
  EmailID?: unknown;
  JobID?: unknown;
  MarkWorkCompleted?: unknown;
  Text?: unknown;
}

export async function promoteEmailToJobUpdate(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.recordEmailOnJob.gate);
  if (denied) return denied;

  // CreatedBy comes from the verified token — never from the body.
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const rl = checkRateLimit(`promoteEmailToJobUpdate:${identity.oid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  const body = ((await request.json().catch(() => null)) ?? {}) as PromoteEmailToJobUpdateBody;
  const { EmailID, JobID, Text, MarkWorkCompleted } = body;
  if (!isValidId(EmailID) || !isValidId(JobID)) {
    return { status: 400, jsonBody: { error: "EmailID and JobID (positive integers) are required" } };
  }
  if (typeof Text !== "string" || Text.trim().length === 0) {
    return { status: 400, jsonBody: { error: "Text (non-empty string) is required" } };
  }
  if (Text.length > MAX_NOTE_LENGTH) {
    return { status: 400, jsonBody: { error: `Text must be at most ${MAX_NOTE_LENGTH} characters` } };
  }
  if (MarkWorkCompleted !== undefined && typeof MarkWorkCompleted !== "boolean") {
    return { status: 400, jsonBody: { error: "MarkWorkCompleted must be a boolean when provided" } };
  }
  // REV-01: an email reply moves nothing. Work is marked complete on the purchase order, or by adding the
  // invoice on a contract or internal job, where the work-complete rule and the sender checks run.
  if (MarkWorkCompleted === true) {
    return { status: 422, jsonBody: { code: "work_not_complete", error: WORK_COMPLETE_ELSEWHERE } };
  }

  let connection: Connection | undefined;
  let inTransaction = false;
  try {
    connection = await createRequestConnection(token);

    const emailRows = await executeQuery(
      connection,
      "SELECT Status, MatchedJobID FROM Emails WHERE EmailID = @Id",
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );
    if (emailRows.length === 0) return { status: 404, jsonBody: { error: "Email not found" } };
    const handled = alreadyHandledResponse(emailRows[0].Status as string | null);
    if (handled) return handled;
    const priorJobId = emailRows[0].MatchedJobID as number | null;
    const jobRows = await executeQuery(
      connection,
      "SELECT Status, AwaitingRole FROM Jobs WHERE JobID = @JobID",
      [{ name: "JobID", type: TYPES.Int, value: JobID }],
    );
    if (jobRows.length === 0) return { status: 404, jsonBody: { error: "Job not found" } };

    await beginTransaction(connection);
    inTransaction = true;

    const inserted = await executeQuery(
      connection,
      `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, SourceEmailID)
       OUTPUT INSERTED.JobEventID
       VALUES (@JobID, @CreatedBy, @Text, 'email_update', @EmailID);`,
      [
        { name: "JobID", type: TYPES.Int, value: JobID },
        { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
        { name: "Text", type: TYPES.NVarChar, value: Text.trim() },
        { name: "EmailID", type: TYPES.Int, value: EmailID },
      ],
    );
    const eventId = inserted[0].JobEventID as number;

    // A reply never changes a job's status: this only files the note and touches the job's clock.
    const newStatus: string | null = null;
    await executeQuery(
      connection,
      "UPDATE Jobs SET LastModifiedDate = SYSUTCDATETIME() WHERE JobID = @JobID",
      [{ name: "JobID", type: TYPES.Int, value: JobID }],
    );

    // Conditional flip: a concurrent promote leaves 0 rows → rollback + 409.
    const flipped = await executeQuery(
      connection,
      `UPDATE Emails
         SET Status = 'promoted',
             ProcessedAt = SYSUTCDATETIME(),
             MatchedJobID = @JobID
       OUTPUT inserted.EmailID
       WHERE EmailID = @Id AND Status NOT IN ('promoted', 'archived')`,
      [
        { name: "Id", type: TYPES.Int, value: EmailID },
        { name: "JobID", type: TYPES.Int, value: JobID },
      ],
    );
    if (flipped.length === 0) {
      await rollbackTransaction(connection);
      inTransaction = false;
      return { status: 409, jsonBody: { error: "Email was handled concurrently — reload and try again" } };
    }
    if (priorJobId != null && priorJobId !== JobID) {
      context.log(`promoteEmailToJobUpdate: email ${EmailID} MatchedJobID overridden ${priorJobId} -> ${JobID} by operator`);
    }

    await commitTransaction(connection);
    inTransaction = false;

    return { status: 200, jsonBody: { eventId, jobId: JobID, newStatus } };
  } catch (error: unknown) {
    if (connection && inTransaction) await rollbackTransaction(connection).catch(() => undefined);
    context.error("promoteEmailToJobUpdate failed:", errorMessage(error));
    return errorResponse("Promote email to job update failed", error);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/recordEmailQuoteDecision ──────────────────────────────────────
// Body: { EmailID: number, QuoteID: number, Decision: "approved" | "rejected", Note?: string }
// Records a director's emailed approve / reject on a quote awaiting director
// sign-off. The caller is the operator (roles mirror promoteEmailToQuote);
// the director's authority comes from the SENDER checks: FromAddress must be a
// recipient of that quote's director packet AND an active AppUsers row with
// the literal Role = 'director' (admins excluded, as in directorApproveQuote).
// Before any of that the row must be mailbox-synced (Source = 'graph' —
// ingestEmail takes FromAddress from the caller) with an authenticated sender
// (SenderAuthenticated = 1, see src/email/sender-auth.ts) — From is spoofable.
// The actor stamped on the quote is that director's DisplayName, never the
// body. Helpers + email flip + ledger row are one transaction.
// Reply-to-approve is OFF unless EMAIL_REPLY_DECISIONS_ENABLED is exactly
// "true" (decision 2, SEC-07): the reply is then only filed on the job
// (email.reply_linked) and the 403 answer carries the job's link.
//
// Ledger (PLAN §3.12): the same quote.director_approve / quote.director_reject
// as the in-app buttons, ruleApplied "email_reply", the email in `after`. The
// ledger's actor is the person who decided: the director who replied, as
// Quotes.DirectorApprovedBy already says. The signed-in operator who put the
// reply into Floorplan is in `after.recordedBy`. A reply that can't stand as a
// director's decision is a refused attempt, ledgered as one against the
// operator who tried to record it.

interface RecordEmailQuoteDecisionBody {
  Decision?: unknown;
  EmailID?: unknown;
  Note?: unknown;
  QuoteID?: unknown;
}

// DirectorEmailSentTo is a JSON array (quotes.ts); tolerate a comma list.
function parseRecipientList(raw: string | null): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = raw.split(",");
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((r): r is string => typeof r === "string")
    .map((r) => r.trim().toLowerCase())
    .filter((r) => r.length > 0);
}

const REPLY_EXCERPT_CHARS = 500;

/** SHA-256 of the whole reply plus its first 500 characters, for the ledger. */
export function replyEvidence(body: unknown): { replyExcerpt: string | null; replySha256: string | null } {
  const text = typeof body === "string" ? body : "";
  if (!text) return { replyExcerpt: null, replySha256: null };
  return { replyExcerpt: text.trim().slice(0, REPLY_EXCERPT_CHARS), replySha256: createHash("sha256").update(text).digest("hex") };
}

export async function recordEmailQuoteDecision(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.recordEmailOnJob.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, {
      attempted: (body) => (body.Decision === "rejected" ? "quote.director_reject" : "quote.director_approve"),
      idField: "QuoteID",
      subjectType: "quote",
    });
    return denied;
  }

  // Decisions belong in the app, where the approver is a verified sign-in rather
  // than a reply's From address. Read per call so it can be flipped without a redeploy.
  const replyDecisionsOn = process.env.EMAIL_REPLY_DECISIONS_ENABLED === "true";
  // Recording a director's decision is a money action (S11), like directorApproveQuote.
  // Off, the call only files the reply and decides nothing, so it stays ungated.
  if (replyDecisionsOn) {
    const gate = await requireMoneyContext(request);
    if (gate) return gate;
  }

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  const rl = checkRateLimit(`recordEmailQuoteDecision:${identity.oid}`, { limit: 60, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  const body = ((await request.json().catch(() => null)) ?? {}) as RecordEmailQuoteDecisionBody;
  const { EmailID, QuoteID, Decision, Note } = body;
  if (!isValidId(EmailID) || !isValidId(QuoteID)) {
    return { status: 400, jsonBody: { error: "EmailID and QuoteID (positive integers) are required" } };
  }
  if (Decision !== "approved" && Decision !== "rejected") {
    return { status: 400, jsonBody: { error: 'Decision must be "approved" or "rejected"' } };
  }
  if (Note !== undefined && typeof Note !== "string") {
    return { status: 400, jsonBody: { error: "Note must be a string when provided" } };
  }
  if (Note !== undefined && Note.length > MAX_NOTE_LENGTH) {
    return { status: 400, jsonBody: { error: `Note must be at most ${MAX_NOTE_LENGTH} characters` } };
  }

  let connection: Connection | undefined;
  let inTransaction = false;
  try {
    const conn = await createRequestConnection(token);
    connection = conn;
    if (!replyDecisionsOn) {
      context.warn(
        `recordEmailQuoteDecision: reply-to-approve is off — filing email ${EmailID} on the job for ${identity.oid}; no decision recorded`,
      );
      return await linkDirectorReply(conn, { emailId: EmailID, operatorName: identity.name, quoteId: QuoteID });
    }
    // The signed-in person recording the reply (not who decided it).
    const operator = await resolveLedgerActor(request, conn);
    if (!operator) return unauthorizedResponse();

    const attempted = Decision === "approved" ? "quote.director_approve" : "quote.director_reject";
    // A reply that can't stand as the director's decision is a refused
    // attempt: ledgered, then answered exactly as it always was.
    const refuse = async (status: number, code: string, error: string, jobId: number | null): Promise<HttpResponseInit> => {
      await recordRefusal(conn, operator, { id: QuoteID, type: "quote" }, { attempted, code, message: error }, jobId);
      return { status, jsonBody: { error } };
    };

    const emailRows = await executeQuery(
      conn,
      "SELECT EmailID, FromAddress, Status, MatchedJobID, ReceivedAt, Source, SenderAuthenticated, Body FROM Emails WHERE EmailID = @Id",
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );
    if (emailRows.length === 0) return { status: 404, jsonBody: { error: "Email not found" } };
    // U4: a dangerous email cannot stand as a director's decision until a manager has approved it; the refusal is ledgered like any other.
    const screened = await emailScreeningRefusal(conn, EmailID, (message) => context.error(message));
    if (screened) {
      await recordRefusal(conn, operator, { id: QuoteID, type: "quote" }, { attempted, code: screened.body.code, message: screened.body.error }, (emailRows[0].MatchedJobID as number | null | undefined) ?? null);
      return { status: screened.status, jsonBody: screened.body };
    }
    const sender = ((emailRows[0].FromAddress as string | null) ?? "").trim().toLowerCase();
    const handled = alreadyHandledResponse(emailRows[0].Status as string | null);
    if (handled) return handled;
    const matchedJobId = (emailRows[0].MatchedJobID as number | null | undefined) ?? null;
    if (emailRows[0].Source !== "graph") {
      return refuse(422, "email_not_from_mailbox", "Only emails received through the mailbox can record a director decision", matchedJobId);
    }
    const senderAuthenticated = emailRows[0].SenderAuthenticated;
    if (senderAuthenticated !== true && senderAuthenticated !== 1) {
      return refuse(
        422,
        "sender_not_authenticated",
        "The sender of this email couldn't be authenticated (DMARC/internal check failed) — ask the director to approve in-app",
        matchedJobId,
      );
    }
    if (!sender) return { status: 422, jsonBody: { error: "Email has no sender address" } };

    const quoteRows = await executeQuery(
      conn,
      "SELECT Status, JobID, DirectorEmailSentTo, DirectorEmailSentAt FROM Quotes WHERE QuoteID = @Id",
      [{ name: "Id", type: TYPES.Int, value: QuoteID }],
    );
    if (quoteRows.length === 0) return { status: 404, jsonBody: { error: "Quote not found" } };
    if ((quoteRows[0].Status as string | null) !== "awaiting_director") {
      return { status: 409, jsonBody: { error: "Quote must be in awaiting_director state" } };
    }

    // Bind the email to this quote: same job, and received after the packet went out.
    const quoteJobId = (quoteRows[0].JobID as number | null | undefined) ?? null;
    if (emailRows[0].MatchedJobID == null || emailRows[0].MatchedJobID !== quoteRows[0].JobID) {
      return refuse(422, "email_not_matched", "Email is not matched to this quote's job", quoteJobId);
    }
    const sentAt = quoteRows[0].DirectorEmailSentAt as Date | null;
    const receivedAt = emailRows[0].ReceivedAt as Date | null;
    if (!sentAt) {
      return refuse(422, "no_director_request", "No director approval email has been sent for this quote", quoteJobId);
    }
    if (!receivedAt || new Date(receivedAt).getTime() < new Date(sentAt).getTime()) {
      return refuse(422, "reply_predates_request", "Email was received before the director approval email was sent", quoteJobId);
    }

    // Check 1: the reply came from someone the packet was sent to.
    const recipients = parseRecipientList(quoteRows[0].DirectorEmailSentTo as string | null);
    if (!recipients.includes(sender)) {
      return refuse(422, "sender_not_recipient", "Sender was not a recipient of the director approval email", quoteJobId);
    }

    // Check 2: that address is a registered, active director (AppUsers.Email is stored lowercased).
    const directorRows = await executeQuery(
      conn,
      `SELECT UserID, DisplayName FROM AppUsers
        WHERE Email = @Email AND Role = 'director' AND IsActive = 1`,
      [{ name: "Email", type: TYPES.NVarChar, value: sender }],
    );
    if (directorRows.length === 0) {
      return refuse(422, "sender_not_director", "Sender is not an active director", quoteJobId);
    }
    const directorName = ((directorRows[0].DisplayName as string | null) ?? "").trim() || sender;
    const directorUserId = (directorRows[0].UserID as number | null | undefined) ?? null;

    // Check 3: the director's own words say this decision. The operator picks
    // Decision; the reply has to back it, or any later "call me" could be filed as approval.
    const stated = replyStatesDecision(emailRows[0].Body as string | null, Decision);
    if (!stated.ok) {
      return refuse(422, `reply_${stated.reason}`, replyDecisionMessage(Decision, stated.reason), quoteJobId);
    }

    await beginTransaction(conn);
    inTransaction = true;

    const outcome =
      Decision === "approved"
        ? await approveDirectorQuote(conn, {
            approvedBy: directorName,
            note: Note ?? null,
            quoteId: QuoteID,
            sourceEmailAddress: sender,
            sourceEmailId: EmailID,
          })
        : await rejectQuote(conn, {
            expectedStatuses: ["awaiting_director"],
            note: Note ?? null,
            quoteId: QuoteID,
            rejectedBy: directorName,
            sourceEmailAddress: sender,
            sourceEmailId: EmailID,
          });
    if (!outcome.ok) {
      await rollbackTransaction(conn);
      inTransaction = false;
      if ("code" in outcome) {
        // A job rule refused the director's decision (J3): a refused attempt.
        await recordRefusal(conn, operator, { id: QuoteID, type: "quote" }, { attempted, code: outcome.code, message: outcome.error }, outcome.jobId);
        return { status: outcome.status, jsonBody: { code: outcome.code, error: outcome.error } };
      }
      return { status: outcome.status, jsonBody: { error: outcome.error } };
    }

    // Conditional flip: a concurrent decision leaves 0 rows → rollback + 409.
    const flipped = await executeQuery(
      conn,
      `UPDATE Emails SET Status = 'promoted', ProcessedAt = SYSUTCDATETIME()
       OUTPUT inserted.EmailID
       WHERE EmailID = @Id AND Status NOT IN ('promoted', 'archived')`,
      [{ name: "Id", type: TYPES.Int, value: EmailID }],
    );
    if (flipped.length === 0) {
      await rollbackTransaction(conn);
      inTransaction = false;
      return { status: 409, jsonBody: { error: "Email was handled concurrently — reload and try again" } };
    }

    // Both helpers act only on a quote awaiting the director here. The director
    // who replied decided; the operator is recorded alongside the email.
    const scope = await jobScope(conn, outcome.jobId);
    await record(conn, {
      action: attempted,
      actor: ledgerUserActor({
        name: directorName.slice(0, LEDGER_LIMITS.name),
        roles: [AppRole.DIRECTOR],
        userId: directorUserId,
      }),
      after: {
        recordedBy: { name: operator.name, userId: operator.kind === "user" ? operator.userId : null },
        // What the director wrote, so the operator-chosen Decision can be checked against it.
        ...replyEvidence(emailRows[0].Body),
        sourceEmailId: EmailID,
        status: Decision === "approved" ? "approved" : "rejected",
        ...quoteFacts(outcome.quote),
      },
      before: { status: "awaiting_director", ...contractorFacts(outcome.quote) },
      buildingId: scope.buildingId,
      jobId: scope.jobId,
      reason: ledgerReason(Note),
      ruleApplied: "email_reply",
      subject: { id: QuoteID, type: "quote" },
    });

    await commitTransaction(conn);
    inTransaction = false;

    // Approve, or reject out of awaiting_director, closes the director's Planner task. Best-effort.
    if (Decision === "approved" || outcome.previousStatus === "awaiting_director") {
      try {
        await resolveActivePlannerTasks("job", outcome.jobId, ["director_approval"]);
      } catch (err: unknown) {
        context.warn("plannerResolve (recordEmailQuoteDecision):", errorMessage(err));
      }
    }

    return { status: 200, jsonBody: { quote: outcome.quote } };
  } catch (error: unknown) {
    if (connection && inTransaction) await rollbackTransaction(connection).catch(() => undefined);
    context.error("recordEmailQuoteDecision failed:", errorMessage(error));
    return errorResponse("Record email quote decision failed", error);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getEmailThread?emailId=N ───────────────────────────────────────
// Returns all outbound replies stored in EmailReplies for the given email.

async function getEmailThread(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL]);
  if (denied) return denied;

  const emailId = Number(request.query.get("emailId"));
  if (!emailId) {
    return { status: 400, jsonBody: { error: "emailId (number) is required" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(
      connection,
      `SELECT ReplyID, EmailID, Body, ToAddress, SentBy, SentAt,
              GraphSent, GraphError, AttachmentNames
       FROM EmailReplies WHERE EmailID = @Id ORDER BY SentAt ASC`,
      [{ name: "Id", type: TYPES.Int, value: emailId }],
    );
    return { status: 200, jsonBody: { replies: rows } };
  } catch (error: any) {
    context.error("getEmailThread failed:", error.message);
    return errorResponse("Failed to fetch email thread", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/sendEmailReply ─────────────────────────────────────────────────
// Body: { EmailID, Body, SentBy?, ToAddress? }
// Stores the reply in EmailReplies, then attempts a Graph API send. Graph
// failure is recorded in GraphError but does not cause a non-200 response —
// the reply is always persisted so users can see what was recorded.

async function sendEmailReply(
  request: HttpRequest,
  _context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.ACCOUNTS_APPROVAL, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  // disabled 2026-05-30 — see plan
  return { status: 503, jsonBody: { error: "Outbound mail is temporarily disabled" } };
}

// ── Shared: upsert a batch of Graph emails into the DB ───────────────────────

// Column widths (migrations 008, 077). With "advance the watermark only after
// storing", a value too long for its column would stop the mailbox at that
// message for good, so text is cut to fit instead (DL-13).
const SUBJECT_MAX = 500;
const ADDRESS_MAX = 255;
const fit = (value: string | null, max: number) => (value === null ? null : value.slice(0, max));

// `inbound` is set only when migration 176's columns are in use (INBOUND_TRIAGE_*, INBOUND_EXTRA_MAILBOXES):
// the row then records which mailbox it came from and the reply headers. Without it the statement is
// exactly what it was before 176, so a database that has not had 176 applied is never asked for them.
export interface UpsertOptions {
  inbound?: {
    mailbox: string;
    /** The mailboxes triage reads (lower case): a copy of a stored message that also reached one is moved to it. */
    triageMailboxes?: readonly string[];
  };
}

// UPDLOCK + HOLDLOCK: the range lock spans check and insert, so two
// concurrent syncs can't both pass the check. A unique violation (091)
// means another sync won the race — the row is stored, so skip it.
// Message-ID is sender-written, so the attachment backfill (a re-sync that
// first saw the message before its attachments landed) only fills a row from
// the same sender, and never an authenticated row from an unauthenticated message.
const INSERT_EMAIL = `IF NOT EXISTS (SELECT 1 FROM Emails WITH (UPDLOCK, HOLDLOCK) WHERE MessageID = @MessageID)
         INSERT INTO Emails (MessageID, FromAddress, FromName, Subject, Body, ReceivedAt, MatchedJobID, Status, AttachmentBlobs,
                             Source, SenderAuthenticated, AuthenticationResults)
         VALUES (@MessageID, @FromAddress, @FromName, @Subject, @Body, @ReceivedAt, @MatchedJobID, 'unread', @AttachmentBlobs,
                 'graph', @SenderAuthenticated, @AuthenticationResults)
       ELSE IF @AttachmentBlobs IS NOT NULL
         UPDATE Emails SET AttachmentBlobs = @AttachmentBlobs
         WHERE MessageID = @MessageID AND AttachmentBlobs IS NULL
           AND FromAddress = @FromAddress
           AND (ISNULL(SenderAuthenticated, 0) = 0 OR @SenderAuthenticated = 1)`;

const INSERT_EMAIL_INBOUND = `IF NOT EXISTS (SELECT 1 FROM Emails WITH (UPDLOCK, HOLDLOCK) WHERE MessageID = @MessageID)
         INSERT INTO Emails (MessageID, FromAddress, FromName, Subject, Body, ReceivedAt, MatchedJobID, Status, AttachmentBlobs,
                             Source, SenderAuthenticated, AuthenticationResults, Mailbox, InReplyTo, ReferenceIds)
         VALUES (@MessageID, @FromAddress, @FromName, @Subject, @Body, @ReceivedAt, @MatchedJobID, 'unread', @AttachmentBlobs,
                 'graph', @SenderAuthenticated, @AuthenticationResults, @Mailbox, @InReplyTo, @ReferenceIds)
       ELSE BEGIN
         IF @AttachmentBlobs IS NOT NULL
           UPDATE Emails SET AttachmentBlobs = @AttachmentBlobs
           WHERE MessageID = @MessageID AND AttachmentBlobs IS NULL
             AND FromAddress = @FromAddress
             AND (ISNULL(SenderAuthenticated, 0) = 0 OR @SenderAuthenticated = 1);
         -- MessageID is unique (091), so a message sent to two mailboxes is stored once, under whichever
         -- synced first. A copy that also reached a triage mailbox is triage mail: move the row to that
         -- mailbox while nobody has it. Triage only ever routes rows in a triage mailbox, so a row that is
         -- not in one has no routing decision to lose. Same sender only, as above.
         IF @TriageMailboxes IS NOT NULL AND @Mailbox IN (SELECT [value] FROM OPENJSON(@TriageMailboxes))
           UPDATE Emails SET Mailbox = @Mailbox
           WHERE MessageID = @MessageID AND FromAddress = @FromAddress AND AssignedToUserId IS NULL
             AND (Mailbox IS NULL OR Mailbox NOT IN (SELECT [value] FROM OPENJSON(@TriageMailboxes)));
       END`;

export async function upsertGraphEmails(
  connection: import("tedious").Connection,
  emails: GraphEmail[],
  options: UpsertOptions = {},
): Promise<void> {
  const statement = options.inbound ? INSERT_EMAIL_INBOUND : INSERT_EMAIL;
  for (const email of emails) {
    const matchedJobId = await matchJobId(connection, email.subject, email.bodyContent);
    const attachmentBlobsJson =
      email.attachmentBlobNames.length > 0
        ? JSON.stringify(email.attachmentBlobNames)
        : null;

    try {
      await executeQuery(
        connection,
        statement,
        [
          { name: "MessageID", type: TYPES.NVarChar, value: email.internetMessageId },
          { name: "FromAddress", type: TYPES.NVarChar, value: fit(email.fromAddress, ADDRESS_MAX) },
          { name: "FromName", type: TYPES.NVarChar, value: fit(email.fromName, ADDRESS_MAX) },
          { name: "Subject", type: TYPES.NVarChar, value: fit(email.subject, SUBJECT_MAX) },
          { name: "Body", type: TYPES.NVarChar, value: email.bodyContent },
          { name: "ReceivedAt", type: TYPES.DateTime2, value: email.receivedAt ? new Date(email.receivedAt) : null },
          { name: "MatchedJobID", type: TYPES.Int, value: matchedJobId },
          { name: "AttachmentBlobs", type: TYPES.NVarChar, value: attachmentBlobsJson },
          { name: "SenderAuthenticated", type: TYPES.Bit, value: email.senderAuthenticated },
          { name: "AuthenticationResults", type: TYPES.NVarChar, value: email.authenticationResults },
          ...(options.inbound
            ? [
                { name: "Mailbox", type: TYPES.NVarChar, value: options.inbound.mailbox },
                { name: "TriageMailboxes", type: TYPES.NVarChar, value: options.inbound.triageMailboxes?.length ? JSON.stringify(options.inbound.triageMailboxes) : null },
                { name: "InReplyTo", type: TYPES.NVarChar, value: email.inReplyTo ?? null },
                { name: "ReferenceIds", type: TYPES.NVarChar, value: email.referenceIds ?? null },
              ]
            : []),
        ],
      );
    } catch (err: unknown) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
}

// ── POST /api/syncEmailsNow ─────────────────────────────────────────────────
// Manual "check mail now". Enqueues an email-sync message and returns 202;
// processEmailSync (parseEmails.ts) does the Graph sync and the parse, so
// the request never waits on Graph or a cold model.

export async function syncEmailsNow(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.ACCOUNTS_APPROVAL, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  if (!incomingMailbox()) {
    return { status: 500, jsonBody: { error: mailboxConfigError() } };
  }

  enqueueEmailSync(context, "manual");
  return { status: 202, jsonBody: { queued: true } };
}

app.http("getEmails", { methods: ["GET"], authLevel: "anonymous", handler: getEmails });
app.http("getEmail", { methods: ["GET"], authLevel: "anonymous", handler: getEmail });
app.http("ingestEmail", { methods: ["POST"], authLevel: "anonymous", handler: ingestEmail });
app.http("promoteEmailToQuote", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: promoteEmailToQuote,
});
app.http("flagEmailForReview", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: flagEmailForReview,
});
app.http("archiveEmail", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: archiveEmail,
});
app.http("promoteEmailToJob", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: promoteEmailToJob,
});
app.http("promoteEmailToInvoice", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: promoteEmailToInvoice,
});
app.http("promoteEmailToJobUpdate", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: promoteEmailToJobUpdate,
});
app.http("recordEmailQuoteDecision", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: recordEmailQuoteDecision,
});
app.http("getEmailThread", {
  methods: ["GET"],
  authLevel: "anonymous",
  handler: getEmailThread,
});
app.http("sendEmailReply", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: sendEmailReply,
});

app.http("syncEmailsNow", {
  methods: ["POST"],
  authLevel: "anonymous",
  extraOutputs: [emailSyncQueueOutput],
  handler: syncEmailsNow,
});
