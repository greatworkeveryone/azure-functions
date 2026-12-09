import { hasOpenAttributionDispute, ATTRIBUTION_DISPUTE_MESSAGE } from "../attributionDispute";
// Purchase Orders — CRUD + "send" stub. The send endpoint persists the
// outgoing email metadata and flips SentAt/SentBy; actual PDF generation
// and Microsoft Graph sendMail are follow-on work that plug into the same
// endpoint without schema changes.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import {
  beginTransaction,
  buildUpdateSet,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  executeQuery,
  rollbackTransaction,
} from "../db";
import { AppRole, extractToken, requireRole, rolesForRequest, unauthorizedResponse, errorResponse, verifiedIdentityFromRequest } from "../auth";
import { checkRateLimit, RateLimitOpts } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { poPreviewStaleEffects } from "../poPreviewStale";
import { ACTION_ROLES } from "../action-roles";
import { requireMoneyContext } from "../moneyGate";
import { resolveRecipient } from "../email-recipient";
import { graphSendMail } from "../graph";
import { renderPurchaseOrderPDF } from "../pdf/purchase-order-pdf";
import { defaultPOEmail } from "../pdf/default-po-email";
import {
  deleteBlob,
  downloadBlob,
  generateReadSasUrl,
  uploadPurchaseOrderPdf,
} from "../blob-storage";
import {
  INTERNAL_ACRONYM,
  ensureContractorAcronym,
} from "../contractor-acronym-db";
import { formatDocNumber } from "../doc-number";
import { resolvePoNumber } from "../po-reference-db";
import { advanceJobStatus } from "../jobStatusHelpers";
import { JobEvent } from "../jobStatusMachine";
import { decidePurchaseOrderEdit } from "../edit-effects";
import { record } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import {
  amountChange,
  amountUnchanged,
  approvedQuoteAmount,
  contractorFacts,
  deletionAfter,
  jobScope,
  purchaseOrderFacts,
  purchaseOrderMarkers,
  purchaseOrderSnapshot,
} from "../ledger/moneyDecisions";
import { recordRefusal, recordRoleRefusal, type RefusalTarget } from "../ledger/refusals";

// PDF rendering is CPU-bound; one caller gets ten a minute.
const PO_PDF_LIMIT: RateLimitOpts = { limit: 10, windowMs: 60_000 };
import {
  adminRefusal,
  holdsAdmin,
  jobMoneyRefusal,
  purchaseOrderCostRefusal,
  purchaseOrderQuoteRefusal,
  refusalResponse,
} from "../moneyRules";
import { loadJobForMoney, refuseMoneyChange } from "../moneyJob-db";
import { checkVariance, readVarianceBody, recordVariance, type RecordedVariance, type VarianceBody } from "../moneyVariance-db";
import { raiseAttributionNotice } from "../approvalAttributionNotice";
import { checkPurchaseOrderSpend } from "../purchaseOrderSpend-db";
import { contactChangeHolds, contactChangeSentence } from "../contractorContactHold";
import { isTestJob } from "../testRecords";
import { parseMoneyField } from "../money";
import { Sentry } from "../sentry";
import type { LedgerActor } from "../ledger/types";
import type { Connection } from "tedious";
import type { MoneyRefusal } from "../moneyRules";
import { testRecordResponse } from "../test-data";
import { errorMessage } from "../errorMessage";

/** A PO's amount for the approval rules (PLAN §3.8): the cap, else the estimate; null when neither is known. */
function poAmount(row: { CostNotToExceed?: unknown; EstimatedCost?: unknown }): number | null {
  const raw = row.CostNotToExceed ?? row.EstimatedCost;
  return raw === null || raw === undefined ? null : Number(raw);
}

/** Tells the manager named on an accepted variance (R13), after commit. Never throws. */
async function noticeVariance(connection: Parameters<typeof raiseAttributionNotice>[0], actor: LedgerActor, jobId: number, recorded: RecordedVariance | null): Promise<void> {
  if (!recorded || recorded.attributedToUserId === null) return;
  await raiseAttributionNotice(connection, { actor, managerUserId: recorded.attributedToUserId, ref: { id: recorded.varianceId, jobId, kind: "variance" } });
}

const PO_COLUMNS = `
  PurchaseOrderID, JobID, PONumber, Seq, ContractorID, ContractorName,
  Scope, EstimatedCost, CostNotToExceed, CostJustification,
  EmailSubject, EmailBody, PDFBlobName, SentAt, SentBy,
  MyobCreatedAt, MyobCreatedBy, CompletedAt, CompletedBy,
  CreatedAt, CreatedBy, UpdatedAt
`;

// ── GET /api/getPurchaseOrders?jobId=N ───────────────────────────────────────

async function getPurchaseOrders(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.viewPurchaseOrders.gate);
  if (denied) return denied;

  const jobId = request.query.get("jobId");
  if (!jobId) {
    return { status: 400, jsonBody: { error: "jobId query param required" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const rows = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE JobID = @JobID ORDER BY Seq ASC`,
      [{ name: "JobID", type: TYPES.Int, value: Number(jobId) }],
    );
    return { status: 200, jsonBody: { count: rows.length, purchaseOrders: rows } };
  } catch (error: any) {
    context.error("getPurchaseOrders failed:", error.message);
    return errorResponse("Failed to fetch purchase orders", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/upsertPurchaseOrder ────────────────────────────────────────────
// Body: {
//   PurchaseOrderID?, JobID (required for create),
//   ContractorID?, ContractorName?, Scope?, EstimatedCost?, CostNotToExceed?,
//   CostJustification?, EmailSubject?, EmailBody?, ChargeCode?
// }
// The actor is the verified caller, never the body.
// On create, PONumber = `{BuildingRef}{ChargeCode}{YYMMDD}` (e.g. 66Sm261013),
// with a b..z suffix on a same-day collision; see po-reference-db.ts. Optional
// body ChargeCode overrides the code derived from the job. A building with no
// ReferenceCode falls back to `{YYMMDD}-PO-{JobID}-{ACR}-{Seq}`.
//   ACR is the contractor's 3-letter acronym (lazy-populated on first use),
//       or "INT" for internal jobs with no contractor.
//   Seq is per-contractor (total POs to this contractor ever + 1),
//       or per-job for internal (no-contractor) jobs.
// Wrapped in a transaction with UPDLOCK/HOLDLOCK on the MAX(Seq) read so
// concurrent creates can't collide on the same seq number. Creating a PO is a
// decision (PLAN §3.12): the same transaction carries its ledger row, so the PO
// and the row commit together or not at all.

interface UpsertPurchaseOrderBody {
  PurchaseOrderID?: number;
  JobID?: number;
  ContractorID?: number;
  ContractorName?: string;
  Scope?: string;
  /** Numbers or typed strings such as "1,500.00"; parsed by parseMoneyField. */
  EstimatedCost?: number | string | null;
  CostNotToExceed?: number | string | null;
  CostJustification?: string;
  EmailSubject?: string;
  EmailBody?: string;
  ChargeCode?: string;
  /** @deprecated ignored — identity comes from the token */
  CreatedBy?: string;
  /** R13: a rise above the approved quote within the margin: { attributedToUserId, rationale, directorOverrideReason? }. */
  variance?: unknown;
}

// Editing a PO isn't a ledgered decision; only an attempt to create one is
// recorded, against the job it would have been raised for.
const CREATE_PO_TARGET: RefusalTarget = {
  attempted: (body) => (body.PurchaseOrderID === undefined ? "po.create" : null),
  idField: "JobID",
  subjectType: "job",
};

export async function upsertPurchaseOrder(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  // Plain accounts staff create / edit POs alongside facilities managers —
  // approval/send-to-contractor is the gated step, drafting is not.
  const denied = await requireRole(request, ACTION_ROLES.createPurchaseOrder.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, CREATE_PO_TARGET);
    return denied;
  }

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as UpsertPurchaseOrderBody;
    const {
      PurchaseOrderID,
      JobID,
      ContractorID,
      ContractorName,
      Scope,
      EstimatedCost: rawEstimatedCost,
      CostNotToExceed: rawCostNotToExceed,
      CostJustification,
      EmailSubject,
      EmailBody,
      ChargeCode,
    } = body ?? {};
    const estimated = parseMoneyField(rawEstimatedCost, "EstimatedCost");
    if (!estimated.ok) return { status: 400, jsonBody: { error: estimated.error } };
    const cap = parseMoneyField(rawCostNotToExceed, "CostNotToExceed");
    if (!cap.ok) return { status: 400, jsonBody: { error: cap.error } };
    const EstimatedCost = estimated.value;
    const CostNotToExceed = cap.value;

    connection = await createRequestConnection(token);

    if (PurchaseOrderID === undefined) {
      // Create — runs in a tx so the SELECT MAX(Seq) + INSERT pair is atomic
      // and concurrent creates can't claim the same seq number.
      if (typeof JobID !== "number") {
        return { status: 400, jsonBody: { error: "JobID (number) required to create a PO" } };
      }
      const badCost = purchaseOrderCostRefusal(EstimatedCost, CostNotToExceed, true);
      if (badCost) return refusalResponse(badCost);
      const createVarianceBody = readVarianceBody(body?.variance);
      if (!createVarianceBody.ok) return { status: 400, jsonBody: { error: createVarianceBody.error } };

      const actor = await resolveLedgerActor(request, connection);
      if (!actor) return unauthorizedResponse();

      await beginTransaction(connection);
      try {
        // J3: the job takes money changes, and a PO rests on an approved quote
        // in every job state (contract jobs excepted). The quote's own status is
        // read, not just Jobs.ApprovedQuoteID; the job row is locked to commit.
        const moneyJob = await loadJobForMoney(connection, JobID);
        if (!moneyJob) {
          await rollbackTransaction(connection).catch(() => {});
          return { status: 404, jsonBody: { error: "Job not found" } };
        }
        const gateRefusal = jobMoneyRefusal(moneyJob) ?? purchaseOrderQuoteRefusal(moneyJob);
        if (gateRefusal) {
          // A refused attempt, ledgered in a transaction of its own now that
          // this one has rolled back.
          await rollbackTransaction(connection).catch(() => {});
          await recordRefusal(
            connection,
            actor,
            { id: JobID, type: "job" },
            { attempted: "po.create", code: gateRefusal.code, message: gateRefusal.message, state: { jobStatus: moneyJob.status } },
            JobID,
          );
          return refusalResponse(gateRefusal);
        }

        // SECA-03 / JOB-20: the creator's spending authority, the quoted contractor,
        // and the job's purchase orders taken together (purchaseOrderSpend.ts).
        const createEditor = { email: identity.email, roles: await rolesForRequest(request), userId: actor.kind === "user" ? (actor.userId ?? undefined) : undefined };
        const createAmount = poAmount({ CostNotToExceed, EstimatedCost });
        const spend = await checkPurchaseOrderSpend(connection, {
          actor: createEditor,
          excludePurchaseOrderId: null,
          isTest: await isTestJob(connection, JobID),
          job: moneyJob,
          poContractorId: typeof ContractorID === "number" ? ContractorID : null,
          stage: "create",
          thisAmount: createAmount,
        });
        if (spend.refusal) {
          return await refuseMoneyChange(connection, request, {
            attempted: "po.create",
            jobId: JobID,
            refusal: spend.refusal,
            state: { amount: createAmount, committedAfter: spend.committedAfter },
            subject: { id: JobID, type: "job" },
          });
        }
        const createVariance = moneyJob.hasApprovedQuote
          ? await checkVariance(connection, {
              accepted: { purchaseOrderId: 0 },
              body: createVarianceBody.value as VarianceBody | null,
              buildingId: moneyJob.buildingId,
              editor: createEditor,
              jobId: JobID,
              newAmount: spend.committedAfter,
              subject: "purchase_order",
            })
          : null;
        if (createVariance?.decision.kind === "refused") {
          return await refuseMoneyChange(connection, request, {
            attempted: "po.create",
            jobId: JobID,
            refusal: createVariance.decision.refusal,
            state: { committedAfter: spend.committedAfter, originalApprovedAmount: createVariance.originalAmount },
            subject: { id: JobID, type: "job" },
          });
        }

        const acronym =
          typeof ContractorID === "number"
            ? await ensureContractorAcronym(connection, ContractorID)
            : INTERNAL_ACRONYM;

        // Per-contractor seq for normal POs, per-job seq for internal ones.
        // UPDLOCK + HOLDLOCK take a key-range lock over the aggregated set so
        // another session blocks until this tx commits.
        const seqSql =
          typeof ContractorID === "number"
            ? `SELECT ISNULL(MAX(Seq), 0) + 1 AS NextSeq
                 FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK)
                WHERE ContractorID = @ContractorID`
            : `SELECT ISNULL(MAX(Seq), 0) + 1 AS NextSeq
                 FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK)
                WHERE JobID = @JobID AND ContractorID IS NULL`;
        const seqParams =
          typeof ContractorID === "number"
            ? [{ name: "ContractorID", type: TYPES.Int, value: ContractorID }]
            : [{ name: "JobID", type: TYPES.Int, value: JobID }];
        const seqRows = await executeQuery(connection, seqSql, seqParams);
        const nextSeq = (seqRows[0]?.NextSeq as number) ?? 1;

        // Johanne's MYOB format (building + charge code + date); the legacy
        // number is only the fallback for a building with no ReferenceCode.
        const po = await resolvePoNumber(connection, {
          jobId: JobID,
          requestedChargeCode: ChargeCode,
          fallbackPoNumber: formatDocNumber({ prefix: "PO", jobId: JobID, acronym, seq: nextSeq }),
        });
        if (po.warning) context.warn(po.warning);
        const poNumber = po.poNumber;

        const inserted = await executeQuery(
          connection,
          `INSERT INTO PurchaseOrders
             (JobID, PONumber, Seq, ContractorID, ContractorName, Scope,
              EstimatedCost, CostNotToExceed, CostJustification,
              EmailSubject, EmailBody, CreatedBy, ChargeCode)
           OUTPUT INSERTED.PurchaseOrderID
           VALUES
             (@JobID, @PONumber, @Seq, @ContractorID, @ContractorName, @Scope,
              @EstimatedCost, @CostNotToExceed, @CostJustification,
              @EmailSubject, @EmailBody, @CreatedBy, @ChargeCode);`,
          [
            { name: "JobID", type: TYPES.Int, value: JobID },
            { name: "PONumber", type: TYPES.NVarChar, value: poNumber },
            { name: "Seq", type: TYPES.Int, value: nextSeq },
            { name: "ContractorID", type: TYPES.Int, value: ContractorID ?? null },
            { name: "ContractorName", type: TYPES.NVarChar, value: ContractorName ?? null },
            { name: "Scope", type: TYPES.NVarChar, value: Scope ?? null },
            { name: "EstimatedCost", type: TYPES.Decimal, value: EstimatedCost ?? null },
            { name: "CostNotToExceed", type: TYPES.Decimal, value: CostNotToExceed ?? null },
            { name: "CostJustification", type: TYPES.NVarChar, value: CostJustification ?? null },
            { name: "EmailSubject", type: TYPES.NVarChar, value: EmailSubject ?? null },
            { name: "EmailBody", type: TYPES.NVarChar, value: EmailBody ?? null },
            { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
            { name: "ChargeCode", type: TYPES.NVarChar, value: po.chargeCode },
          ],
        );
        const newId = inserted[0].PurchaseOrderID as number;

        // First PO insert advances (Awaiting Approval, facilities) → (Work, facilities),
        // and only on a quote whose approval was just verified (J3); a contract
        // job's PO doesn't stand in for a quote approval. No-op if already past
        // that state (subsequent POs, manual moves, etc).
        if (moneyJob.hasApprovedQuote) {
          await advanceJobStatus(connection, JobID, JobEvent.PO_CREATED, {
            actor: identity.name,
            purchaseOrderId: newId,
            note: `PO ${poNumber} created — work in progress.`,
          });
        }
        await executeQuery(
          connection,
          `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
           VALUES (@JobID, @CreatedBy, @Text, 'po_generated', @POID);`,
          [
            { name: "JobID", type: TYPES.Int, value: JobID },
            { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
            { name: "Text", type: TYPES.NVarChar, value: `Raised PO ${poNumber}${ContractorName ? ` to ${ContractorName}` : ""}` },
            { name: "POID", type: TYPES.Int, value: newId },
          ],
        );

        const scope = await jobScope(connection, JobID);
        await record(connection, {
          action: "po.create",
          actor,
          after: purchaseOrderFacts({
            ContractorID: ContractorID ?? null,
            ContractorName: ContractorName ?? null,
            CostNotToExceed: CostNotToExceed ?? null,
            EstimatedCost: EstimatedCost ?? null,
            PONumber: poNumber,
          }),
          buildingId: scope.buildingId,
          jobId: scope.jobId,
          subject: { id: newId, type: "purchase_order" },
        });

        let createdVariance: RecordedVariance | null = null;
        if (createVariance && (createVariance.decision.kind === "within_tolerance" || createVariance.decision.kind === "director_override")) {
          createdVariance = await recordVariance(connection, {
            actor,
            after: purchaseOrderFacts({ ContractorID: ContractorID ?? null, ContractorName: ContractorName ?? null, CostNotToExceed: CostNotToExceed ?? null, EstimatedCost: EstimatedCost ?? null, PONumber: poNumber }),
            before: contractorFacts({ ContractorID: ContractorID ?? null, ContractorName: ContractorName ?? null }),
            decision: createVariance.decision,
            jobId: JobID,
            previousAmount: createVariance.originalAmount,
            quoteId: createVariance.quoteId,
            scope,
            subject: { id: newId, type: "purchase_order" },
          });
        }

        await commitTransaction(connection);
        await noticeVariance(connection, actor, JobID, createdVariance);

        const stored = await executeQuery(
          connection,
          `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
          [{ name: "Id", type: TYPES.Int, value: newId }],
        );
        return { status: 200, jsonBody: { purchaseOrder: stored[0] } };
      } catch (err) {
        await rollbackTransaction(connection).catch(() => {});
        throw err;
      }
    }

    // Update
    if (typeof PurchaseOrderID !== "number") {
      return { status: 400, jsonBody: { error: "PurchaseOrderID must be a number" } };
    }
    const varianceBody = readVarianceBody(body?.variance);
    if (!varianceBody.ok) return { status: 400, jsonBody: { error: varianceBody.error } };
    const update = buildUpdateSet(
      {
        ContractorID: TYPES.Int,
        ContractorName: TYPES.NVarChar,
        CostJustification: TYPES.NVarChar,
        CostNotToExceed: TYPES.Decimal,
        EmailBody: TYPES.NVarChar,
        EmailSubject: TYPES.NVarChar,
        EstimatedCost: TYPES.Decimal,
        Scope: TYPES.NVarChar,
      },
      {
        ContractorID,
        ContractorName,
        CostJustification,
        CostNotToExceed,
        EmailBody,
        EmailSubject,
        EstimatedCost,
        Scope,
      },
    );
    // UpdatedAt is always bumped on an update — it's a SQL expression, not a
    // user value, so it lives outside the allowlist.
    const setClause = update
      ? `${update.setClause}, UpdatedAt = SYSUTCDATETIME()`
      : "UpdatedAt = SYSUTCDATETIME()";

    const badCost = purchaseOrderCostRefusal(EstimatedCost, CostNotToExceed, false);
    if (badCost) return refusalResponse(badCost);

    // A cost or payee edit can void the sent and MYOB markers, which is a
    // decision (PLAN §3.12): the reset and its ledger row commit together or
    // not at all. Only an edit that carries a cost or a payee looks up who is
    // editing.
    let actor: LedgerActor | null = null;
    if (EstimatedCost !== undefined || CostNotToExceed !== undefined || ContractorID !== undefined || ContractorName !== undefined) {
      actor = await resolveLedgerActor(request, connection);
      if (!actor) return unauthorizedResponse();
    }

    let recordedVariance: RecordedVariance | null = null;
    let varianceJobId = 0;
    await beginTransaction(connection);
    try {
      // Lock order is the job first, then the purchase order, the same as creating one: the other way round
      // lets a create and an edit on one job deadlock, and the loser sees a 500. The job is looked up unlocked
      // only to know which one to lock.
      const lockFirst = await executeQuery(connection, "SELECT JobID FROM PurchaseOrders WHERE PurchaseOrderID = @Id", [
        { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
      ]);
      if (lockFirst.length > 0) await loadJobForMoney(connection, lockFirst[0].JobID as number);

      // Read the existing PO before mutating so we can diff for the audit
      // trail and decide whether to clear the Sent / MYOB markers. Locked until
      // commit, so the markers recorded as reset are the ones reset.
      const beforeRows = await executeQuery(
        connection,
        `SELECT PurchaseOrderID, JobID, PONumber, ContractorName,
                EstimatedCost, CostNotToExceed, SentAt, MyobCreatedAt, CompletedAt,
                SentBy, MyobCreatedBy, ContractorID,
                Scope, CostJustification, EmailSubject, EmailBody, PDFBlobName
           FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK) WHERE PurchaseOrderID = @Id`,
        [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
      );
      if (beforeRows.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Purchase order not found" } };
      }
      const before = beforeRows[0];
      const jobId = before.JobID as number;
      const poNumber =
        (before.PONumber as string | null) ?? `#${PurchaseOrderID}`;

      // J3: the job still takes money changes (not internal, done or archived).
      const moneyJob = await loadJobForMoney(connection, jobId);
      const jobRefusal = moneyJob ? jobMoneyRefusal(moneyJob) : null;
      if (jobRefusal) {
        return await refuseMoneyChange(connection, request, {
          attempted: "po.edit",
          jobId,
          refusal: jobRefusal,
          state: { jobStatus: moneyJob?.status ?? null },
          subject: { id: PurchaseOrderID, type: "purchase_order" },
        });
      }

      // R13: a cost that rises past the approved quote stays approved only within
      // the margin, with a rationale and a named manager; a decrease, or a rise up
      // to an amount already accepted, needs nothing. Outside the margin: refused.
      const previousAmount = poAmount(before);
      const editedAmount = poAmount({
        CostNotToExceed: CostNotToExceed !== undefined ? CostNotToExceed : before.CostNotToExceed,
        EstimatedCost: EstimatedCost !== undefined ? EstimatedCost : before.EstimatedCost,
      });
      const costRises =
        (EstimatedCost !== undefined || CostNotToExceed !== undefined) &&
        (editedAmount === null || previousAmount === null || Math.round(editedAmount * 100) > Math.round(previousAmount * 100));
      // SECA-03 / JOB-20: a new payee or a higher cost is checked like a new order.
      const editEditor = { email: identity.email, roles: await rolesForRequest(request), userId: actor?.kind === "user" ? (actor.userId ?? undefined) : undefined };
      let otherCommitted = 0;
      if (moneyJob && (costRises || ContractorID !== undefined)) {
        const spend = await checkPurchaseOrderSpend(connection, {
          actor: editEditor,
          excludePurchaseOrderId: PurchaseOrderID,
          isTest: await isTestJob(connection, jobId),
          job: moneyJob,
          poContractorId: ContractorID !== undefined ? ContractorID : ((before.ContractorID as number | null) ?? null),
          stage: "create",
          thisAmount: editedAmount,
        });
        otherCommitted = spend.otherCommitted;
        if (spend.refusal) {
          return await refuseMoneyChange(connection, request, {
            attempted: "po.edit",
            jobId,
            refusal: spend.refusal,
            state: { amount: editedAmount, committedAfter: spend.committedAfter },
            subject: { id: PurchaseOrderID, type: "purchase_order" },
          });
        }
      }
      const variance = costRises
        ? await checkVariance(connection, {
            accepted: { purchaseOrderId: PurchaseOrderID },
            body: varianceBody.value as VarianceBody | null,
            buildingId: moneyJob?.buildingId ?? null,
            editor: editEditor,
            jobId,
            newAmount: editedAmount === null ? null : Math.round((editedAmount + otherCommitted) * 100) / 100,
            subject: "purchase_order",
          })
        : null;
      if (variance?.decision.kind === "refused") {
        return await refuseMoneyChange(connection, request, {
          attempted: "po.edit",
          jobId,
          refusal: variance.decision.refusal,
          state: { newAmount: editedAmount, originalApprovedAmount: variance.originalAmount, previousAmount },
          subject: { id: PurchaseOrderID, type: "purchase_order" },
        });
      }

      const effects = decidePurchaseOrderEdit(
        {
          completedAt: (before.CompletedAt as Date | null) ?? null,
          contractorId: (before.ContractorID as number | null) ?? null,
          contractorName: (before.ContractorName as string | null) ?? null,
          costNotToExceed:
            before.CostNotToExceed != null ? Number(before.CostNotToExceed) : null,
          estimatedCost:
            before.EstimatedCost != null ? Number(before.EstimatedCost) : null,
          myobCreatedAt: (before.MyobCreatedAt as Date | null) ?? null,
          sentAt: (before.SentAt as Date | null) ?? null,
        },
        {
          contractorId: ContractorID,
          contractorName: ContractorName,
          costNotToExceed: CostNotToExceed,
          estimatedCost: EstimatedCost,
        },
      );

      await executeQuery(
        connection,
        `UPDATE PurchaseOrders SET ${setClause} WHERE PurchaseOrderID = @Id`,
        [
          { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
          ...(update?.params ?? []),
        ],
      );

      // P3-01: the stored PDF and default email describe the order as it was previewed. Clear them so the
      // order has to be previewed again before it can be sent.
      const stale = poPreviewStaleEffects(
        {
          contractorId: (before.ContractorID as number | null) ?? null,
          contractorName: (before.ContractorName as string | null) ?? null,
          costJustification: (before.CostJustification as string | null) ?? null,
          costNotToExceed: before.CostNotToExceed as number | null,
          emailBody: (before.EmailBody as string | null) ?? null,
          emailSubject: (before.EmailSubject as string | null) ?? null,
          estimatedCost: before.EstimatedCost as number | null,
          pdfBlobName: (before.PDFBlobName as string | null) ?? null,
          scope: (before.Scope as string | null) ?? null,
        },
        { contractorId: ContractorID, contractorName: ContractorName, costJustification: CostJustification, costNotToExceed: CostNotToExceed, emailBody: EmailBody, emailSubject: EmailSubject, estimatedCost: EstimatedCost, scope: Scope },
      );
      if (stale.clearPdf || stale.clearEmail) {
        const cleared = [
          ...(stale.clearPdf ? ["PDFBlobName = NULL"] : []),
          ...(stale.clearEmail ? ["EmailSubject = NULL", "EmailBody = NULL"] : []),
        ];
        await executeQuery(connection, `UPDATE PurchaseOrders SET ${cleared.join(", ")} WHERE PurchaseOrderID = @Id`, [
          { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
        ]);
      }

      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
         VALUES (@JobID, @CreatedBy, @Text, 'po_edited', @POID);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          {
            name: "Text",
            type: TYPES.NVarChar,
            value: `Edited PO ${poNumber}: ${effects.summary}`,
          },
          { name: "POID", type: TYPES.Int, value: PurchaseOrderID },
        ],
      );

      // Cost or payee moved while a PDF/email had already gone to the
      // contractor or MYOB had already been told about this PO: the
      // downstream record is now stale. Clear the markers, log and ledger it
      // so the user knows to re-send / re-record (J3). Once Completed the PO is
      // historical and markers stay (see decidePurchaseOrderEdit).
      if (effects.clearSentMarker || effects.clearMyobMarker) {
        const clauses: string[] = [];
        if (effects.clearSentMarker) {
          clauses.push("SentAt = NULL", "SentBy = NULL");
        }
        if (effects.clearMyobMarker) {
          clauses.push("MyobCreatedAt = NULL", "MyobCreatedBy = NULL");
        }
        await executeQuery(
          connection,
          `UPDATE PurchaseOrders SET ${clauses.join(", ")} WHERE PurchaseOrderID = @Id`,
          [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
        );
        const noteParts: string[] = [];
        if (effects.clearSentMarker) noteParts.push("re-send to contractor");
        if (effects.clearMyobMarker) noteParts.push("re-record in MYOB");
        const what = effects.contractorChanged ? "contractor" : "cost";
        await executeQuery(
          connection,
          `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
           VALUES (@JobID, @CreatedBy, @Text, 'po_markers_cleared', @POID);`,
          [
            { name: "JobID", type: TYPES.Int, value: jobId },
            { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
            {
              name: "Text",
              type: TYPES.NVarChar,
              value: `PO ${poNumber} ${what} changed — please ${noteParts.join(" and ")}.`,
            },
            { name: "POID", type: TYPES.Int, value: PurchaseOrderID },
          ],
        );

        // Only an edit that carries a cost or a payee can get here, and those
        // looked up who is editing above.
        if (!actor) throw new Error("PO markers were reset without a ledger actor");
        const cleared = { myob: effects.clearMyobMarker, sent: effects.clearSentMarker };
        const scope = await jobScope(connection, jobId);
        const edited = {
          ...before,
          ContractorID: ContractorID !== undefined ? ContractorID : before.ContractorID,
          ContractorName: ContractorName !== undefined ? ContractorName : before.ContractorName,
          CostNotToExceed: CostNotToExceed !== undefined ? CostNotToExceed : before.CostNotToExceed,
          EstimatedCost: EstimatedCost !== undefined ? EstimatedCost : before.EstimatedCost,
        };
        // An order is measured against the quote approved for its job.
        const approvedQuote = await approvedQuoteAmount(connection, jobId);
        await record(connection, {
          action: "po.markers_reset",
          actor,
          after: {
            ...purchaseOrderFacts(edited),
            ...amountChange({ approved: approvedQuote, next: edited.EstimatedCost, previous: before.EstimatedCost }),
            myobMarkerCleared: cleared.myob,
            sentMarkerCleared: cleared.sent,
          },
          before: purchaseOrderMarkers(before, cleared),
          buildingId: scope.buildingId,
          jobId: scope.jobId,
          ruleApplied: effects.contractorChanged ? "payee_changed" : "cost_changed",
          subject: { id: PurchaseOrderID, type: "purchase_order" },
        });
      }

      if (variance && (variance.decision.kind === "within_tolerance" || variance.decision.kind === "director_override")) {
        if (!actor) throw new Error("A variance was accepted without a ledger actor");
        const edited = {
          ...before,
          CostNotToExceed: CostNotToExceed !== undefined ? CostNotToExceed : before.CostNotToExceed,
          EstimatedCost: EstimatedCost !== undefined ? EstimatedCost : before.EstimatedCost,
        };
        recordedVariance = await recordVariance(connection, {
          actor,
          after: purchaseOrderFacts(edited),
          before: contractorFacts(before),
          decision: variance.decision,
          jobId,
          previousAmount,
          quoteId: variance.quoteId,
          scope: await jobScope(connection, jobId),
          subject: { id: PurchaseOrderID, type: "purchase_order" },
        });
        varianceJobId = jobId;
      }

      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
    if (actor) await noticeVariance(connection, actor, varianceJobId, recordedVariance);

    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
    );
    if (stored.length === 0) {
      return { status: 404, jsonBody: { error: "Purchase order not found" } };
    }
    return { status: 200, jsonBody: { purchaseOrder: stored[0] } };
  } catch (error: any) {
    context.error("upsertPurchaseOrder failed:", error.message);
    return errorResponse("Upsert purchase order failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/previewPurchaseOrder ───────────────────────────────────────────
// Body: { PurchaseOrderID }
// Renders the PO PDF from current PO + Job snapshot data, uploads it under
// the deterministic key po/{id}.pdf (overwriting any prior preview), stores
// the blob name on the PO row, and returns a short-lived SAS URL that the
// frontend can hand to an <iframe> for inline preview. Re-calling regenerates.

async function previewPurchaseOrder(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.sendPurchaseOrder.gate);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`previewPurchaseOrder:${identity.oid}`, PO_PDF_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const { PurchaseOrderID } = body ?? {};
    if (typeof PurchaseOrderID !== "number") {
      return { status: 400, jsonBody: { error: "PurchaseOrderID (number) required" } };
    }

    connection = await createRequestConnection(token);

    // Fetch PO + Job snapshot + contractor email in one round-trip
    const rows = await executeQuery(
      connection,
      `SELECT
         po.PurchaseOrderID, po.JobID, po.PONumber, po.Seq, po.ContractorID,
         po.ContractorName, po.Scope, po.EstimatedCost, po.CostNotToExceed,
         po.CostJustification, po.EmailSubject, po.EmailBody, po.PDFBlobName,
         po.SentAt, po.SentBy, po.CreatedAt, po.CreatedBy, po.UpdatedAt,
         j.Title AS JobTitle, j.JobCode, j.LevelName, j.TenantName,
         j.Category, j.[Type] AS JobType, j.SubType, j.Priority,
         j.ExactLocation, j.ContactName, j.ContactPhone, j.ContactEmail,
         j.PersonAffected,
         b.BuildingName,
         c.EmailAddress AS ContractorEmail
       FROM PurchaseOrders po
       INNER JOIN Jobs j ON j.JobID = po.JobID
       LEFT JOIN Buildings b ON b.BuildingID = j.BuildingID
       LEFT JOIN Contractors c ON c.ContractorID = po.ContractorID
       WHERE po.PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
    );
    if (rows.length === 0) {
      return { status: 404, jsonBody: { error: "Purchase order not found" } };
    }
    const r = rows[0];

    const pdfBuffer = await renderPurchaseOrderPDF({
      po: {
        poNumber: r.PONumber ?? null,
        contractorName: r.ContractorName ?? null,
        contractorEmail: r.ContractorEmail ?? null,
        scope: r.Scope ?? null,
        estimatedCost: r.EstimatedCost ?? null,
        costNotToExceed: r.CostNotToExceed ?? null,
        costJustification: r.CostJustification ?? null,
        createdBy: r.CreatedBy ?? null,
        createdAt: r.CreatedAt ?? null,
      },
      job: {
        jobCode: r.JobCode ?? null,
        title: r.JobTitle ?? null,
        buildingName: r.BuildingName ?? null,
        levelName: r.LevelName ?? null,
        exactLocation: r.ExactLocation ?? null,
        category: r.Category ?? null,
        type: r.JobType ?? null,
        subType: r.SubType ?? null,
        priority: r.Priority ?? null,
        contactName: r.ContactName ?? null,
        contactPhone: r.ContactPhone ?? null,
        contactEmail: r.ContactEmail ?? null,
        personAffected: r.PersonAffected ?? null,
      },
    });

    const { blobName } = await uploadPurchaseOrderPdf(PurchaseOrderID, pdfBuffer);

    // Populate default email subject + body on first preview so the UI can
    // show something sensible. User edits via upsertPurchaseOrder win
    // (COALESCE keeps whatever's already stored).
    const defaults = defaultPOEmail({
      po: {
        poNumber: r.PONumber ?? null,
        contractorName: r.ContractorName ?? null,
        scope: r.Scope ?? null,
        estimatedCost: r.EstimatedCost ?? null,
        costNotToExceed: r.CostNotToExceed ?? null,
        costJustification: r.CostJustification ?? null,
        createdBy: r.CreatedBy ?? null,
      },
      job: {
        jobCode: r.JobCode ?? null,
        title: r.JobTitle ?? null,
        buildingName: r.BuildingName ?? null,
        levelName: r.LevelName ?? null,
        exactLocation: r.ExactLocation ?? null,
        category: r.Category ?? null,
        type: r.JobType ?? null,
        subType: r.SubType ?? null,
        contactName: r.ContactName ?? null,
        contactPhone: r.ContactPhone ?? null,
        contactEmail: r.ContactEmail ?? null,
      },
    });

    await executeQuery(
      connection,
      `UPDATE PurchaseOrders
         SET PDFBlobName = @BlobName,
             EmailSubject = COALESCE(EmailSubject, @DefaultSubject),
             EmailBody    = COALESCE(EmailBody, @DefaultBody),
             UpdatedAt    = SYSUTCDATETIME()
       WHERE PurchaseOrderID = @Id`,
      [
        { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
        { name: "BlobName", type: TYPES.NVarChar, value: blobName },
        { name: "DefaultSubject", type: TYPES.NVarChar, value: defaults.subject },
        { name: "DefaultBody", type: TYPES.NVarChar, value: defaults.body },
      ],
    );

    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
    );

    const recipient = resolveRecipient(r.ContractorEmail ?? null);
    const url = generateReadSasUrl(blobName, 60 * 60 * 1000); // 1 hour
    return {
      status: 200,
      jsonBody: {
        purchaseOrder: stored[0],
        url,
        recipient: recipient.address,
        recipientOriginal: recipient.original,
        recipientOverridden: recipient.overridden,
      },
    };
  } catch (error: any) {
    context.error("previewPurchaseOrder failed:", error.message);
    return errorResponse("Preview purchase order failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/sendPurchaseOrder ──────────────────────────────────────────────
// Body: { PurchaseOrderID } — the sender (SentBy, and the CC copy) is the
// verified caller, never the body.
// Requires PDFBlobName to be set — caller must hit previewPurchaseOrder first.
// Flips SentAt/SentBy. Actual Microsoft Graph sendMail call is follow-on work
// — resolveRecipient + the generated PDF are ready for that wiring.
//
// Sending is a decision and an external send (PLAN §3.12). The mail can't be
// recalled, so the ledger actor and job scope are found before it goes; then
// SentAt/SentBy and the ledger row commit together or not at all.

interface SendPurchaseOrderBody {
  PurchaseOrderID?: number;
  /** SECA-04: the sender ticked that they checked a contractor's recently changed email address. */
  ContactChangeChecked?: boolean;
  /** R13: a PO above its approved quote goes out within the margin: { attributedToUserId, rationale, directorOverrideReason? }. */
  variance?: unknown;
  /** @deprecated ignored — identity comes from the token */
  SentBy?: string;
  /** @deprecated ignored — the CC address is the token's email */
  SentByEmail?: string;
}

function sendClaimedResponse(attemptedAt: Date | null): HttpResponseInit {
  const when = attemptedAt ? ` (attempted at ${new Date(attemptedAt).toISOString()})` : "";
  return {
    status: 409,
    jsonBody: {
      code: "po_send_in_progress",
      error: `A send is already in progress or was attempted${when}; check with the contractor before sending again.`,
    },
  };
}

async function sendPurchaseOrder(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.sendPurchaseOrder.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, {
      attempted: "po.send",
      idField: "PurchaseOrderID",
      subjectType: "purchase_order",
    });
    return denied;
  }
  // Money action (S11): allowed network, fresh sign-in, MFA. src/money-gated-routes.ts
  const gate = await requireMoneyContext(request);
  if (gate) return gate;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`sendPurchaseOrder:${identity.oid}`, PO_PDF_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as SendPurchaseOrderBody;
    const { PurchaseOrderID } = body ?? {};
    if (typeof PurchaseOrderID !== "number") {
      return { status: 400, jsonBody: { error: "PurchaseOrderID (number) required" } };
    }
    const varianceBody = readVarianceBody(body?.variance);
    if (!varianceBody.ok) return { status: 400, jsonBody: { error: varianceBody.error } };

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    const contractorRows = await executeQuery(
      connection,
      `SELECT c.EmailAddress, po.PDFBlobName, po.PONumber,
              po.EmailSubject, po.EmailBody,
              po.JobID, po.ContractorID, po.ContractorName,
              po.EstimatedCost, po.CostNotToExceed, po.SentAt, po.SendAttemptedAt,
              c.ContactChangedAt, c.ContactChangedBy, c.ContactChangedByOid, c.ContactConfirmedAt,
              CAST(CASE WHEN po.IsTest = 1 OR j.IsTest = 1 THEN 1 ELSE 0 END AS BIT) AS IsTest
         FROM PurchaseOrders po
         LEFT JOIN Contractors c ON c.ContractorID = po.ContractorID
         LEFT JOIN Jobs j ON j.JobID = po.JobID
        WHERE po.PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
    );
    if (contractorRows.length === 0) {
      return { status: 404, jsonBody: { error: "Purchase order not found" } };
    }
    if (!contractorRows[0]?.PDFBlobName) {
      return {
        status: 400,
        jsonBody: { error: "Preview the PO (generate a PDF) before sending." },
      };
    }
    // A test PO (or a PO on a test job) never reaches a contractor (D9).
    const egress = { isTest: Boolean(contractorRows[0].IsTest) };
    if (egress.isTest) return testRecordResponse();
    const recipient = resolveRecipient(contractorRows[0]?.EmailAddress);
    if (!recipient.address) {
      return { status: 400, jsonBody: { error: "Contractor has no email address." } };
    }
    // SECA-04: a contractor's email or ABN changed recently and no second person has confirmed it, so
    // the sender has to say they have checked the address before the order goes to it.
    const contact = {
      changedAt: (contractorRows[0].ContactChangedAt as Date | null | undefined) ?? null,
      changedBy: (contractorRows[0].ContactChangedBy as string | null | undefined) ?? null,
      confirmedAt: (contractorRows[0].ContactConfirmedAt as Date | null | undefined) ?? null,
    };
    const contactHeld = contactChangeHolds(contact);
    // REV-07: the person who changed the address cannot tick that they checked it.
    const changedByOid = (contractorRows[0].ContactChangedByOid as string | null | undefined) ?? null;
    if (contactHeld && body?.ContactChangeChecked === true && changedByOid !== null && changedByOid === identity.oid) {
      const message = "You changed this address, so someone else has to check it. Ask an accounts manager, the CFO or a director to confirm it before sending.";
      await recordRefusal(
        connection,
        actor,
        { id: PurchaseOrderID, type: "purchase_order" },
        { attempted: "po.send", code: "contact_check_by_editor", message },
        contractorRows[0].JobID as number,
      );
      return { status: 409, jsonBody: { code: "contact_check_by_editor", error: message } };
    }
    if (contactHeld && body?.ContactChangeChecked !== true) {
      const message = `${contactChangeSentence(contact)}. Check the address with the contractor, or ask an accounts manager, the CFO or a director to confirm it, before sending.`;
      await recordRefusal(
        connection,
        actor,
        { id: PurchaseOrderID, type: "purchase_order" },
        { attempted: "po.send", code: "contractor_contact_changed", message },
        contractorRows[0].JobID as number,
      );
      return {
        status: 409,
        jsonBody: { changedAt: contact.changedAt, changedBy: contact.changedBy, code: "contractor_contact_changed", error: message, sentence: contactChangeSentence(contact) },
      };
    }
    const pdfBlobName = contractorRows[0].PDFBlobName as string;
    const poNumber = contractorRows[0].PONumber as string | null;
    const emailSubject = (contractorRows[0].EmailSubject as string | null) ?? poNumber ?? "Purchase Order";
    const emailBody = (contractorRows[0].EmailBody as string | null) ?? "";
    const scope = await jobScope(connection, contractorRows[0].JobID as number | null | undefined);
    const previousSentAt = contractorRows[0].SentAt as Date | null | undefined;
    // An earlier send left its claim: the mail may have gone unrecorded.
    if (contractorRows[0].SendAttemptedAt) return sendClaimedResponse(contractorRows[0].SendAttemptedAt as Date);

    // J3: a PO goes out only from a job that takes money changes and rests on
    // an approved quote (contract jobs excepted), before any email leaves.
    const sendJob = await loadJobForMoney(connection, contractorRows[0].JobID as number);
    const sendRefusal = sendJob ? (jobMoneyRefusal(sendJob) ?? purchaseOrderQuoteRefusal(sendJob)) : null;
    if (sendRefusal) {
      await recordRefusal(
        connection,
        actor,
        { id: PurchaseOrderID, type: "purchase_order" },
        { attempted: "po.send", code: sendRefusal.code, message: sendRefusal.message, state: { jobStatus: sendJob?.status ?? null } },
        contractorRows[0].JobID as number,
      );
      return refusalResponse(sendRefusal);
    }

    if (await hasOpenAttributionDispute(connection, contractorRows[0].JobID as number)) {
      return { status: 409, jsonBody: { code: "attribution_disputed", error: ATTRIBUTION_DISPUTE_MESSAGE } };
    }

    // R13: a PO above its approved quote goes out only within the margin (or up
    // to an amount already accepted on it), before any email leaves.
    const sendJobId = contractorRows[0].JobID as number;
    const sendEditor = { email: identity.email, roles: await rolesForRequest(request), userId: actor.kind === "user" ? (actor.userId ?? undefined) : undefined };
    // SECA-03 / JOB-20: the sender's spending authority, the quoted contractor, and every
    // purchase order on the job taken together, before any email leaves.
    const spend = sendJob
      ? await checkPurchaseOrderSpend(connection, {
          actor: sendEditor,
          excludePurchaseOrderId: PurchaseOrderID,
          isTest: false,
          job: sendJob,
          poContractorId: (contractorRows[0].ContractorID as number | null | undefined) ?? null,
          stage: "send",
          thisAmount: poAmount(contractorRows[0]),
        })
      : null;
    if (spend?.refusal) {
      await recordRefusal(
        connection,
        actor,
        { id: PurchaseOrderID, type: "purchase_order" },
        { attempted: "po.send", code: spend.refusal.code, message: spend.refusal.message, state: { amount: poAmount(contractorRows[0]), committedAfter: spend.committedAfter } },
        sendJobId,
      );
      return refusalResponse(spend.refusal);
    }
    const variance = await checkVariance(connection, {
      accepted: { purchaseOrderId: PurchaseOrderID },
      body: varianceBody.value as VarianceBody | null,
      buildingId: sendJob?.buildingId ?? null,
      editor: sendEditor,
      jobId: sendJobId,
      newAmount: spend?.committedAfter ?? poAmount(contractorRows[0]),
      subject: "purchase_order",
    });
    if (variance.decision.kind === "refused") {
      return await refuseMoneyChange(connection, request, {
        attempted: "po.send",
        jobId: sendJobId,
        refusal: variance.decision.refusal,
        state: { amount: poAmount(contractorRows[0]), originalApprovedAmount: variance.originalAmount },
        subject: { id: PurchaseOrderID, type: "purchase_order" },
      });
    }

    // R13: the accepted rise is recorded (row and ledger, one transaction)
    // BEFORE the email leaves, so a PO above its quote never goes out without
    // one. If the send then fails, the rise stays accepted for the retry.
    let recordedVariance: RecordedVariance | null = null;
    if (variance.decision.kind === "within_tolerance" || variance.decision.kind === "director_override") {
      const accepted = variance.decision;
      await beginTransaction(connection);
      try {
        recordedVariance = await recordVariance(connection, {
          actor,
          after: purchaseOrderFacts(contractorRows[0]),
          before: contractorFacts(contractorRows[0]),
          decision: accepted,
          jobId: sendJobId,
          previousAmount: variance.originalAmount,
          quoteId: variance.quoteId,
          scope,
          subject: { id: PurchaseOrderID, type: "purchase_order" },
        });
        await commitTransaction(connection);
      } catch (err) {
        await rollbackTransaction(connection).catch(() => {});
        throw err;
      }
    }

    context.log(
      `[sendPurchaseOrder] PO#${PurchaseOrderID} → ${recipient.address}${
        recipient.overridden ? ` (overridden from ${recipient.original ?? "(none)"})` : ""
      } · pdf=${pdfBlobName}`,
    );

    // The send claim, taken before the mail leaves. It is cleared with the SentAt
    // stamp below; if that write fails after the mail went, it stays, and the
    // next send is refused until someone has checked with the contractor.
    const claimed = await executeQuery(
      connection,
      `UPDATE PurchaseOrders SET SendAttemptedAt = SYSUTCDATETIME(), SendAttemptedBy = @By
       OUTPUT inserted.PurchaseOrderID AS Id
       WHERE PurchaseOrderID = @Id AND SendAttemptedAt IS NULL`,
      [
        { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
        { name: "By", type: TYPES.NVarChar, value: identity.name },
      ],
    );
    if (claimed.length === 0) {
      const current = await executeQuery(connection, "SELECT SendAttemptedAt FROM PurchaseOrders WHERE PurchaseOrderID = @Id", [
        { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
      ]);
      return sendClaimedResponse((current[0]?.SendAttemptedAt as Date | null | undefined) ?? null);
    }

    try {
      const pdfBuffer = await downloadBlob(pdfBlobName);
      // A body-supplied CC would let any caller have the company mailbox copy an
      // arbitrary outside address.
      const ccAddresses = [identity.email];
      await graphSendMail(
        egress,
        recipient.address,
        emailSubject,
        emailBody,
        [
          {
            fileName: `${poNumber ?? `PO-${PurchaseOrderID}`}.pdf`,
            contentType: "application/pdf",
            contentBase64: pdfBuffer.toString("base64"),
          },
        ],
        ccAddresses,
      );
    } catch (err) {
      // The mail did not go: give the claim back so the retry is allowed.
      await executeQuery(
        connection,
        "UPDATE PurchaseOrders SET SendAttemptedAt = NULL, SendAttemptedBy = NULL WHERE PurchaseOrderID = @Id",
        [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
      ).catch(() => undefined);
      throw err;
    }

    await beginTransaction(connection);
    try {
      await executeQuery(
        connection,
        `UPDATE PurchaseOrders
         SET SentAt = SYSUTCDATETIME(), SentBy = @SentBy, UpdatedAt = SYSUTCDATETIME(),
             SendAttemptedAt = NULL, SendAttemptedBy = NULL
         WHERE PurchaseOrderID = @Id`,
        [
          { name: "Id", type: TYPES.Int, value: PurchaseOrderID },
          { name: "SentBy", type: TYPES.NVarChar, value: identity.name },
        ],
      );
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
         VALUES (@JobID, @CreatedBy, @Text, 'po_sent', @POID);`,
        [
          { name: "JobID", type: TYPES.Int, value: contractorRows[0].JobID as number },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          { name: "Text", type: TYPES.NVarChar, value: `Sent PO ${poNumber ?? `#${PurchaseOrderID}`} to ${recipient.address}` },
          { name: "POID", type: TYPES.Int, value: PurchaseOrderID },
        ],
      );
      await record(connection, {
        action: "po.send",
        actor,
        after: { sent: true, ...purchaseOrderFacts(contractorRows[0]), ...(contactHeld ? { contactChangeChecked: true } : {}) },
        // A re-send shows the earlier send here.
        before: { sentAt: previousSentAt ? new Date(previousSentAt).toISOString() : null, ...contractorFacts(contractorRows[0]) },
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id: PurchaseOrderID, type: "purchase_order" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      // The mail is out and unrecorded. The claim stays, so a second click is
      // refused rather than sending the PO again.
      Sentry.captureException(err, { extra: { note: "PO email sent but not recorded", purchaseOrderId: PurchaseOrderID } });
      context.error("sendPurchaseOrder: sent but not recorded:", errorMessage(err));
      return {
        status: 500,
        jsonBody: { error: "The purchase order email was sent, but recording it failed. Do not send it again; check with the contractor." },
      };
    }
    await noticeVariance(connection, actor, sendJobId, recordedVariance);
    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
    );
    return {
      status: 200,
      jsonBody: {
        purchaseOrder: stored[0],
        recipient: recipient.address,
        recipientOverridden: recipient.overridden,
      },
    };
  } catch (error: any) {
    context.error("sendPurchaseOrder failed:", error.message);
    return errorResponse("Send purchase order failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// What the ledger needs to know about a purchase order that is about to change or go.
const PO_LEDGER_COLUMNS = `JobID, PONumber, ContractorID, ContractorName, EstimatedCost, CostNotToExceed,
  PDFBlobName, SentAt, SentBy, MyobCreatedAt, MyobCreatedBy, CompletedAt, CompletedBy`;

// ── POST /api/deletePurchaseOrder ────────────────────────────────────────────
// Body: { PurchaseOrderID }
// Refuses to delete if SentAt is set — a sent PO is a real-world obligation
// and should not vanish silently. Best-effort blob cleanup on success.
//
// A deletion leaves nothing behind but its ledger row, so the row carries a
// snapshot of what was deleted, and the two commit together or not at all. The
// PDF goes only after that commit: had the ledger write failed, the PO would
// still be there and must keep its file.

const DELETE_PO_TARGET: RefusalTarget = {
  attempted: "po.delete",
  idField: "PurchaseOrderID",
  subjectType: "purchase_order",
};

async function deletePurchaseOrder(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.managePurchaseOrders.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, DELETE_PO_TARGET);
    return denied;
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { PurchaseOrderID } = body ?? {};
    if (typeof PurchaseOrderID !== "number") {
      return { status: 400, jsonBody: { error: "PurchaseOrderID (number) required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    let pdfBlobName: string | null;
    await beginTransaction(connection);
    try {
      // Locked until commit, so the snapshot is of the PO that is deleted.
      const rows = await executeQuery(
        connection,
        `SELECT ${PO_LEDGER_COLUMNS} FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK) WHERE PurchaseOrderID = @Id`,
        [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
      );
      if (rows.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Purchase order not found" } };
      }
      const po = rows[0];
      if (po.SentAt || po.CompletedAt || po.MyobCreatedAt) {
        // A refused attempt, ledgered in a transaction of its own now that this
        // one has rolled back.
        await rollbackTransaction(connection).catch(() => {});
        const sent = Boolean(po.SentAt);
        const completed = Boolean(po.CompletedAt);
        // N5: a PO already recorded in MYOB exists in the books; deleting it here would leave MYOB holding an order Floorplan has lost.
        const error = sent
          ? "Cannot delete a purchase order that has been sent."
          : completed
            ? "Cannot delete a purchase order that has been marked complete."
            : "Cannot delete a purchase order that has been recorded in MYOB. It is in the books, so it stays on the job.";
        await recordRefusal(
          connection,
          actor,
          { id: PurchaseOrderID, type: "purchase_order" },
          { attempted: "po.delete", code: sent ? "po_sent" : completed ? "po_completed" : "po_in_myob", message: error },
          po.JobID as number,
        );
        return { status: 400, jsonBody: { error } };
      }

      await executeQuery(
        connection,
        `DELETE FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
        [{ name: "Id", type: TYPES.Int, value: PurchaseOrderID }],
      );

      const scope = await jobScope(connection, po.JobID as number);
      const approvedQuote = await approvedQuoteAmount(connection, po.JobID as number);
      await record(connection, {
        action: "po.delete",
        actor,
        after: deletionAfter(purchaseOrderFacts(po), approvedQuote),
        before: purchaseOrderSnapshot(po),
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id: PurchaseOrderID, type: "purchase_order" },
      });
      await commitTransaction(connection);
      pdfBlobName = po.PDFBlobName as string | null;
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    if (pdfBlobName) {
      // Best-effort — if blob cleanup fails we don't want to resurrect the row.
      deleteBlob(pdfBlobName).catch((err) =>
        context.warn(`deletePurchaseOrder: blob cleanup failed for ${pdfBlobName}: ${err?.message}`),
      );
    }

    return { status: 200, jsonBody: { deleted: true, purchaseOrderId: PurchaseOrderID } };
  } catch (error: any) {
    context.error("deletePurchaseOrder failed:", error.message);
    return errorResponse("Delete purchase order failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

/**
 * REV-03: the spend rule at the step that commits it. On a contract job (no
 * approved quote) recording a purchase order in MYOB is the commitment, so it
 * is checked against the marker's own authority like a send. Null when the
 * job has an approved quote (the quote's approval carried the limit).
 */
async function spendCheckAtCommit(
  connection: Connection,
  request: HttpRequest,
  identity: { email: string },
  actor: LedgerActor,
  po: { ContractorID?: unknown; CostNotToExceed?: unknown; EstimatedCost?: unknown },
  jobId: number,
  excludePurchaseOrderId: number,
): Promise<{ committedAfter: number | null; refusal: MoneyRefusal | null } | null> {
  const job = await loadJobForMoney(connection, jobId);
  if (!job) return null;
  const editor = { email: identity.email, roles: await rolesForRequest(request), userId: actor.kind === "user" ? (actor.userId ?? undefined) : undefined };
  const spend = await checkPurchaseOrderSpend(connection, {
    actor: editor,
    excludePurchaseOrderId,
    isTest: await isTestJob(connection, jobId),
    job,
    poContractorId: (po.ContractorID as number | null | undefined) ?? null,
    stage: "send",
    thisAmount: poAmount(po),
  });
  return { committedAfter: spend.committedAfter, refusal: spend.refusal };
}

// ── POST /api/markPurchaseOrderMyobCreated ───────────────────────────────────
// Body: { id, jobId } — the actor is the verified caller, never the body.
// Records that this PO has been entered into MYOB. Cannot be undone once
// CompletedAt is set. The marking and its ledger row commit together or not at
// all. Floorplan makes no MYOB call here: someone has entered the PO in MYOB by
// hand and this stamps that it was done.

interface MarkPurchaseOrderMyobCreatedBody {
  id?: number;
  jobId?: number;
  /** @deprecated ignored — identity comes from the token */
  createdBy?: string;
}

const MARK_PO_MYOB_TARGET: RefusalTarget = {
  attempted: "po.myob_created",
  idField: "id",
  subjectType: "purchase_order",
};

async function markPurchaseOrderMyobCreated(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.markPurchaseOrderInMyob.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, MARK_PO_MYOB_TARGET);
    return denied;
  }
  // Money action (S11): allowed network, fresh sign-in, MFA. src/money-gated-routes.ts
  const gate = await requireMoneyContext(request);
  if (gate) return gate;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as MarkPurchaseOrderMyobCreatedBody;
    const { id, jobId } = body ?? {};
    if (typeof id !== "number") {
      return { status: 400, jsonBody: { error: "id (number) required" } };
    }
    if (typeof jobId !== "number") {
      return { status: 400, jsonBody: { error: "jobId (number) required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      // Locked until commit, so the marking recorded as replaced is the one replaced.
      const rows = await executeQuery(
        connection,
        `SELECT ${PO_LEDGER_COLUMNS} FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK) WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
        ],
      );
      if (rows.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Purchase order not found" } };
      }
      const po = rows[0];
      const poLabel = po.PONumber ?? `PO #${id}`;

      // Decision 4 (J3): admin marks in MYOB on test records only.
      const roles = await rolesForRequest(request);
      const adminBar = adminRefusal(roles, holdsAdmin(roles) && (await isTestJob(connection, jobId)));
      if (adminBar) {
        await rollbackTransaction(connection).catch(() => {});
        await recordRefusal(
          connection,
          actor,
          { id, type: "purchase_order" },
          { attempted: "po.myob_created", code: adminBar.code, message: adminBar.message },
          jobId,
        );
        return refusalResponse(adminBar);
      }

      // REV-03: recording a purchase order in MYOB is where a contract job's spend is committed.
      const markSpend = await spendCheckAtCommit(connection, request, identity, actor, po, jobId, id);
      if (markSpend?.refusal) {
        await rollbackTransaction(connection).catch(() => {});
        await recordRefusal(
          connection,
          actor,
          { id, type: "purchase_order" },
          { attempted: "po.myob_created", code: markSpend.refusal.code, message: markSpend.refusal.message, state: { amount: poAmount(po), committedAfter: markSpend.committedAfter } },
          jobId,
        );
        return refusalResponse(markSpend.refusal);
      }

      await executeQuery(
        connection,
        `UPDATE PurchaseOrders
           SET MyobCreatedAt = SYSUTCDATETIME(), MyobCreatedBy = @CreatedBy, UpdatedAt = SYSUTCDATETIME()
         WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
        ],
      );
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
         VALUES (@JobID, @CreatedBy, @Text, 'po_myob_created', @PurchaseOrderID);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          { name: "Text", type: TYPES.NVarChar, value: `Marked ${poLabel} as created in MYOB` },
          { name: "PurchaseOrderID", type: TYPES.Int, value: id },
        ],
      );
      await executeQuery(
        connection,
        "UPDATE Jobs SET LastModifiedDate = SYSUTCDATETIME() WHERE JobID = @JobID",
        [{ name: "JobID", type: TYPES.Int, value: jobId }],
      );

      const scope = await jobScope(connection, jobId);
      await record(connection, {
        action: "po.myob_created",
        actor,
        after: { myobCreated: true, ...purchaseOrderFacts(po) },
        // Marking again just re-stamps; the earlier marking shows here.
        before: { myobCreated: po.MyobCreatedAt != null, ...contractorFacts(po) },
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id, type: "purchase_order" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );
    return { status: 200, jsonBody: { purchaseOrder: stored[0] } };
  } catch (error: any) {
    context.error("markPurchaseOrderMyobCreated failed:", error.message);
    return errorResponse("Mark MYOB created failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/unmarkPurchaseOrderMyobCreated ─────────────────────────────────
// Body: { id, jobId }
// Clears the MyobCreatedAt/By fields. Refused if CompletedAt is already set —
// cannot undo MYOB entry after the PO has been completed. The unmarking and its
// ledger row commit together or not at all; the row keeps who marked the PO and
// when, because unmarking clears those.

const UNMARK_PO_MYOB_TARGET: RefusalTarget = {
  attempted: "po.unmark_myob_created",
  idField: "id",
  subjectType: "purchase_order",
};

async function unmarkPurchaseOrderMyobCreated(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.markPurchaseOrderInMyob.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, UNMARK_PO_MYOB_TARGET);
    return denied;
  }
  // Money action (S11): allowed network, fresh sign-in, MFA. src/money-gated-routes.ts
  const gate = await requireMoneyContext(request);
  if (gate) return gate;

  let connection;
  try {
    const body = (await request.json()) as any;
    const { id, jobId } = body ?? {};
    if (typeof id !== "number") {
      return { status: 400, jsonBody: { error: "id (number) required" } };
    }
    if (typeof jobId !== "number") {
      return { status: 400, jsonBody: { error: "jobId (number) required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      // Locked until commit, so the marking recorded as cleared is the one cleared.
      const rows = await executeQuery(
        connection,
        `SELECT ${PO_LEDGER_COLUMNS} FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK) WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
        ],
      );
      if (rows.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Purchase order not found" } };
      }
      const po = rows[0];
      // Decision 4 (J3 review): admin un-marks in MYOB on test records only, as it marks.
      const roles = await rolesForRequest(request);
      const adminBar = adminRefusal(roles, holdsAdmin(roles) && (await isTestJob(connection, jobId)));
      if (adminBar) {
        return await refuseMoneyChange(connection, request, {
          attempted: "po.unmark_myob_created",
          jobId,
          refusal: adminBar,
          subject: { id, type: "purchase_order" },
        });
      }
      if (po.CompletedAt) {
        // A refused attempt, ledgered in a transaction of its own now that this
        // one has rolled back.
        await rollbackTransaction(connection).catch(() => {});
        const error = "Cannot undo MYOB entry — this purchase order has already been marked complete.";
        await recordRefusal(
          connection,
          actor,
          { id, type: "purchase_order" },
          { attempted: "po.unmark_myob_created", code: "po_completed", message: error },
          po.JobID as number,
        );
        return { status: 400, jsonBody: { error } };
      }
      const poLabel = po.PONumber ?? `PO #${id}`;

      await executeQuery(
        connection,
        `UPDATE PurchaseOrders
           SET MyobCreatedAt = NULL, MyobCreatedBy = NULL, UpdatedAt = SYSUTCDATETIME()
         WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
        ],
      );
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
         VALUES (@JobID, NULL, @Text, 'po_myob_uncreated', @PurchaseOrderID);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "Text", type: TYPES.NVarChar, value: `Unmarked ${poLabel} from MYOB created` },
          { name: "PurchaseOrderID", type: TYPES.Int, value: id },
        ],
      );
      await executeQuery(
        connection,
        "UPDATE Jobs SET LastModifiedDate = SYSUTCDATETIME() WHERE JobID = @JobID",
        [{ name: "JobID", type: TYPES.Int, value: jobId }],
      );

      const scope = await jobScope(connection, jobId);
      const approvedQuote = await approvedQuoteAmount(connection, jobId);
      await record(connection, {
        action: "po.unmark_myob_created",
        actor,
        after: { myobCreated: false, ...purchaseOrderFacts(po), ...amountUnchanged(po.EstimatedCost, approvedQuote) },
        before: purchaseOrderSnapshot(po),
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id, type: "purchase_order" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );
    return { status: 200, jsonBody: { purchaseOrder: stored[0] } };
  } catch (error: any) {
    context.error("unmarkPurchaseOrderMyobCreated failed:", error.message);
    return errorResponse("Unmark MYOB created failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/markPurchaseOrderComplete ──────────────────────────────────────
// Body: { id, jobId } — the actor is the verified caller, never the body.
// Needs only that the purchase order exists (D3); recording it in MYOB is
// required before the job closes, not before the work is complete. Transitions
// the job to status='Awaiting Approval', awaitingRole='accounts'. The completion, the job
// move and the ledger row commit together or not at all.

interface MarkPurchaseOrderCompleteBody {
  id?: number;
  jobId?: number;
  /** @deprecated ignored — identity comes from the token */
  completedBy?: string;
}

const COMPLETE_PO_TARGET: RefusalTarget = {
  attempted: "po.complete",
  idField: "id",
  subjectType: "purchase_order",
};

async function markPurchaseOrderComplete(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.completePurchaseOrder.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, COMPLETE_PO_TARGET);
    return denied;
  }

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  let connection;
  try {
    const body = (await request.json()) as MarkPurchaseOrderCompleteBody;
    const { id, jobId } = body ?? {};
    if (typeof id !== "number") {
      return { status: 400, jsonBody: { error: "id (number) required" } };
    }
    if (typeof jobId !== "number") {
      return { status: 400, jsonBody: { error: "jobId (number) required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      // Locked until commit, so the row we ledger is the one we complete. D3:
      // finishing the work needs only that the purchase order exists (there is no
      // archive state on purchase orders); the MYOB marking is checked at close.
      const rows = await executeQuery(
        connection,
        `SELECT ${PO_LEDGER_COLUMNS} FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK) WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
        ],
      );
      if (rows.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Purchase order not found" } };
      }
      const po = rows[0];
      const poLabel = po.PONumber ?? `PO #${id}`;

      await executeQuery(
        connection,
        `UPDATE PurchaseOrders
           SET CompletedAt = SYSUTCDATETIME(), CompletedBy = @CompletedBy, UpdatedAt = SYSUTCDATETIME()
         WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CompletedBy", type: TYPES.NVarChar, value: identity.name },
        ],
      );

      // Fire PO-completion event (kept separate from the status_change row).
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
         VALUES (@JobID, @CreatedBy, @Text, 'po_completed', @PurchaseOrderID);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CreatedBy", type: TYPES.NVarChar, value: identity.name },
          { name: "Text", type: TYPES.NVarChar, value: `Marked ${poLabel} complete` },
          { name: "PurchaseOrderID", type: TYPES.Int, value: id },
        ],
      );

      // Advance the job through the state machine. From (Work, facilities) this
      // lands at (Awaiting Approval, accounts). The previous inline UPDATE
      // unconditionally clobbered Status to 'Awaiting Approval' regardless of
      // the prior state — that's the silent-demotion bug. The helper refuses
      // backward moves, so completing a PO can no longer undo a manual status.
      await advanceJobStatus(connection, jobId, JobEvent.WORK_COMPLETED, {
        actor: identity.name,
        purchaseOrderId: id,
        note: `${poLabel} complete — awaiting accounts approval.`,
      });

      // REV-03: completing is never blocked on spend, but a purchase order nobody checked
      // (not sent, not recorded in MYOB) that the completer could not have raised is flagged.
      let spendUnchecked = false;
      if (po.SentAt == null && po.MyobCreatedAt == null) {
        const completeSpend = await spendCheckAtCommit(connection, request, identity, actor, po, jobId, id);
        spendUnchecked = Boolean(completeSpend?.refusal);
      }

      const scope = await jobScope(connection, jobId);
      await record(connection, {
        action: "po.complete",
        actor,
        after: { completed: true, ...purchaseOrderFacts(po), ...(spendUnchecked ? { spendUnchecked: true } : {}) },
        // Completing again just re-stamps; the earlier completion shows here.
        before: { completed: po.CompletedAt != null, ...contractorFacts(po) },
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id, type: "purchase_order" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );
    return { status: 200, jsonBody: { purchaseOrder: stored[0] } };
  } catch (error: any) {
    context.error("markPurchaseOrderComplete failed:", error.message);
    return errorResponse("Mark complete failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/unmarkPurchaseOrderComplete ────────────────────────────────────
// Body: { id, jobId }
// Clears CompletedAt/By and rolls the job back to status='Work', awaitingRole='facilities'.
// The reversal, the job move and the ledger row commit together or not at all;
// the row keeps who completed the PO and when, because the reversal clears those.

const UNCOMPLETE_PO_TARGET: RefusalTarget = {
  attempted: "po.uncomplete",
  idField: "id",
  subjectType: "purchase_order",
};

async function unmarkPurchaseOrderComplete(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, ACTION_ROLES.managePurchaseOrders.gate);
  if (denied) {
    await recordRoleRefusal(request, token, denied, UNCOMPLETE_PO_TARGET);
    return denied;
  }

  let connection;
  try {
    const body = (await request.json()) as any;
    const { id, jobId } = body ?? {};
    if (typeof id !== "number") {
      return { status: 400, jsonBody: { error: "id (number) required" } };
    }
    if (typeof jobId !== "number") {
      return { status: 400, jsonBody: { error: "jobId (number) required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    await beginTransaction(connection);
    try {
      // Locked until commit, so the completion recorded as cleared is the one cleared.
      const rows = await executeQuery(
        connection,
        `SELECT ${PO_LEDGER_COLUMNS} FROM PurchaseOrders WITH (UPDLOCK, HOLDLOCK) WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
        ],
      );
      if (rows.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Purchase order not found" } };
      }
      const po = rows[0];
      const poLabel = po.PONumber ?? `PO #${id}`;

      await executeQuery(
        connection,
        `UPDATE PurchaseOrders
           SET CompletedAt = NULL, CompletedBy = NULL, UpdatedAt = SYSUTCDATETIME()
         WHERE PurchaseOrderID = @Id AND JobID = @JobID`,
        [
          { name: "Id", type: TYPES.Int, value: id },
          { name: "JobID", type: TYPES.Int, value: jobId },
        ],
      );

      // N3 (J2): undoing a completion never moves the job. Done stays done
      // (reopening is a manager's job, with a reason: reopenJob); a job
      // already with accounts stays there.
      await executeQuery(
        connection,
        `INSERT INTO JobEvents (JobID, CreatedBy, [Text], EventType, PurchaseOrderID)
         VALUES (@JobID, @CreatedBy, @Text, 'po_uncompleted', @PurchaseOrderID);`,
        [
          { name: "JobID", type: TYPES.Int, value: jobId },
          { name: "CreatedBy", type: TYPES.NVarChar, value: actor.name },
          { name: "Text", type: TYPES.NVarChar, value: `Unmarked ${poLabel} as complete` },
          { name: "PurchaseOrderID", type: TYPES.Int, value: id },
        ],
      );
      await executeQuery(
        connection,
        "UPDATE Jobs SET LastModifiedDate = SYSUTCDATETIME() WHERE JobID = @JobID",
        [{ name: "JobID", type: TYPES.Int, value: jobId }],
      );

      const scope = await jobScope(connection, jobId);
      const approvedQuote = await approvedQuoteAmount(connection, jobId);
      await record(connection, {
        action: "po.uncomplete",
        actor,
        after: { completed: false, ...purchaseOrderFacts(po), ...amountUnchanged(po.EstimatedCost, approvedQuote) },
        before: purchaseOrderSnapshot(po),
        buildingId: scope.buildingId,
        jobId: scope.jobId,
        subject: { id, type: "purchase_order" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    const stored = await executeQuery(
      connection,
      `SELECT ${PO_COLUMNS} FROM PurchaseOrders WHERE PurchaseOrderID = @Id`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );
    return { status: 200, jsonBody: { purchaseOrder: stored[0] } };
  } catch (error: any) {
    context.error("unmarkPurchaseOrderComplete failed:", error.message);
    return errorResponse("Unmark complete failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getPurchaseOrders", {
  methods: ["GET"],
  authLevel: "anonymous",
  handler: getPurchaseOrders,
});
app.http("upsertPurchaseOrder", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: upsertPurchaseOrder,
});
app.http("sendPurchaseOrder", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: sendPurchaseOrder,
});
app.http("previewPurchaseOrder", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: previewPurchaseOrder,
});
app.http("deletePurchaseOrder", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: deletePurchaseOrder,
});
app.http("markPurchaseOrderMyobCreated", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: markPurchaseOrderMyobCreated,
});
app.http("unmarkPurchaseOrderMyobCreated", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: unmarkPurchaseOrderMyobCreated,
});
app.http("markPurchaseOrderComplete", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: markPurchaseOrderComplete,
});
app.http("unmarkPurchaseOrderComplete", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: unmarkPurchaseOrderComplete,
});
