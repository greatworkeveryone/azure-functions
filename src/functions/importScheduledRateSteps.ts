// POST /api/importScheduledRateSteps
// Body { TenantId, BuildingId, ScheduleVersion, steps: [step, ...] } (a pasted rent schedule).
//
// One request, one transaction: every row is checked first (validateStep, the
// single-step route's own rules, then the ratchet-exemption rule against the
// stored schedule); if any row is wrong nothing is written and the answer lists
// each bad row with its reason (400/403, rowErrors). A ScheduleVersion that is
// not the stored one is a 409 and writes nothing. Otherwise every step is
// applied in order exactly as upsertScheduledRateStep applies one, written by
// runScheduleWrite (one UPDATE, one version bump), each step ledgered and
// change-logged, all under that write's one correlation id. All or nothing.
// Gate: ACTION_ROLES.editTenancy, the same roles as upsertScheduledRateStep.

import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { AppRole, errorResponse, extractToken, oidFromToken, requireRole, unauthorizedResponse } from "../auth";
import { closeConnection, createRequestConnection } from "../db";
import { raiseWithin as raiseReviewNotice } from "../escalation/engine";
import { errorMessage } from "../errorMessage";
import { resolveLedgerActor } from "../ledger/actor";
import { manualRentReduction } from "../manualRentReduction";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { exemptionEdit } from "../ratchetExemptionEdit";
import { insertRentScheduleChangeLog } from "../rentScheduleChangeLog";
import { scheduleTermsOf } from "../scheduleTerms";
import {
  closeOpenPredecessor,
  diffSteps,
  normaliseLegacyEnds,
  parseSteps,
  type ScheduledRateStep,
  upsertStep,
  validateStep,
} from "../scheduledRateStepLogic";
import { readSignOffClearReason } from "../scheduleSignOff";
import { invalidateTenantAndBuilding } from "../tenant-register-cache";
import {
  type LedgerDraft,
  ledgerRefusal,
  parseExpectedVersion,
  runScheduleWrite,
  scheduleWriteResponse,
} from "../tenancyScheduleWrite";

/** A schedule is a handful of reviews a year for the length of a lease: 200 rows is well past any real one. */
export const MAX_IMPORT_STEPS = 200;
const IMPORT_RATE_LIMIT = { limit: 6, windowMs: 60_000 };

interface RowError {
  error: string;
  /** 1-based, as the pasted rows read. */
  row: number;
}

const isPositiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const refusalMessage = (rowErrors: RowError[]): string =>
  `${rowErrors.length} ${rowErrors.length === 1 ? "row was" : "rows were"} refused, so nothing was saved.`;
const refusedRows = (rowErrors: RowError[]): HttpResponseInit => ({
  jsonBody: { error: refusalMessage(rowErrors), rowErrors },
  status: 400,
});

export async function importScheduledRateSteps(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const roleCheck = await requireRole(request, ACTION_ROLES.editTenancy.gate);
  if (roleCheck) return roleCheck;

  const callerId = oidFromToken(token) ?? "unknown";
  const limited = checkRateLimit(`stepImport:${callerId}`, IMPORT_RATE_LIMIT);
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  let connection;
  try {
    const raw: unknown = await request.json();
    if (!isRecord(raw)) return { jsonBody: { error: "body must be an object" }, status: 400 };
    if (!isPositiveInt(raw.TenantId)) return { jsonBody: { error: "TenantId must be a positive integer" }, status: 400 };
    if (!isPositiveInt(raw.BuildingId)) return { jsonBody: { error: "BuildingId must be a positive integer" }, status: 400 };
    const expectedVersion = parseExpectedVersion(raw.ScheduleVersion);
    if (expectedVersion === undefined) return { jsonBody: { error: "ScheduleVersion is required" }, status: 400 };
    if (expectedVersion === null) return { jsonBody: { error: "ScheduleVersion must be a non-negative integer" }, status: 400 };
    if (!Array.isArray(raw.steps) || raw.steps.length === 0) return { jsonBody: { error: "steps must list at least one step" }, status: 400 };
    if (raw.steps.length > MAX_IMPORT_STEPS) {
      return { jsonBody: { error: `A paste can add or change at most ${MAX_IMPORT_STEPS} steps at once; this has ${raw.steps.length}.` }, status: 400 };
    }
    const TenantId = raw.TenantId;
    const BuildingId = raw.BuildingId;

    const parsed: ScheduledRateStep[] = [];
    const rowErrors: RowError[] = [];
    const seen = new Set<string>();
    raw.steps.forEach((candidate, index) => {
      const checked = validateStep(candidate);
      if (!checked.ok) return void rowErrors.push({ error: checked.error, row: index + 1 });
      if (seen.has(checked.step.id)) return void rowErrors.push({ error: "This step repeats an earlier row's id.", row: index + 1 });
      seen.add(checked.step.id);
      parsed.push(checked.step);
    });
    if (rowErrors.length > 0) return refusedRows(rowErrors);

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    const isDirector = actor.kind === "user" && actor.role === AppRole.DIRECTOR;

    let changeCount = 0;
    const refused: { rows: RowError[] | null } = { rows: null };
    const outcome = await runScheduleWrite(
      connection,
      { actor, buildingId: BuildingId, expectedVersion, signOffClearReason: readSignOffClearReason(raw), tenantId: TenantId, updatedById: callerId },
      (locked) => {
        const stored = parseSteps(locked.ScheduledRateSteps as string | null);
        const fallback = Number(locked.RentPerAnnum) || 0;
        const terms = scheduleTermsOf(locked);
        const refusals: RowError[] = [];
        let refusedStatus = 400;
        let denied: LedgerDraft | undefined;
        const ledgerEntries: LedgerDraft[] = [];
        const changes: Parameters<typeof insertRentScheduleChangeLog>[1][] = [];
        const reductions: { after: number; before: number; id: string }[] = [];
        let current = stored;

        parsed.forEach((step, index) => {
          const oldStep = current.find((s) => s.id === step.id) ?? null;
          // The single-step route's ratchet rule: a paste never adds, changes or removes an exemption.
          const exemption = exemptionEdit(oldStep, step, null, isDirector);
          if (exemption.kind !== "keep") {
            const message = exemption.kind === "refuse" ? exemption.message : "A paste cannot remove a ratchet override.";
            refusals.push({ error: message, row: index + 1 });
            if (exemption.kind === "refuse" && exemption.status === 403) {
              refusedStatus = 403;
              denied ??= {
                action: "denied",
                before: { attempted: "schedule.manual_edit", ratchetExempt: oldStep?.ratchetExempt ?? null },
                reason: message,
                ruleApplied: exemption.rule,
                subject: { id: step.id, type: "rate_step" },
              };
            }
            return;
          }
          const { closed, steps: withClosed } = closeOpenPredecessor(current, exemption.step);
          const next = normaliseLegacyEnds(upsertStep(withClosed, exemption.step));
          const saved = next.find((s) => s.id === step.id) ?? exemption.step;
          const reduction = manualRentReduction(current, next, step.id, fallback, terms);
          if (reduction) reductions.push({ ...reduction, id: step.id });
          ledgerEntries.push({ action: "schedule.manual_edit", after: saved, before: oldStep, subject: { id: step.id, type: "rate_step" } });
          changes.push({
            buildingId: BuildingId, changeKind: oldStep ? "updated" : "added", changedById: callerId, changedByName: actor.name,
            diff: oldStep ? diffSteps(oldStep, saved) : null, stepId: step.id, stepSnapshot: saved, tenantId: TenantId,
          });
          if (closed) {
            ledgerEntries.push({ action: "schedule.manual_edit", after: closed.after, before: closed.before, subject: { id: closed.after.id, type: "rate_step" } });
            changes.push({
              buildingId: BuildingId, changeKind: "updated", changedById: callerId, changedByName: actor.name,
              diff: diffSteps(closed.before, closed.after), stepId: closed.after.id, stepSnapshot: closed.after, tenantId: TenantId,
            });
          }
          current = next;
        });

        if (refusals.length > 0) {
          refused.rows = refusals;
          return { ...(denied ? { denied } : {}), error: refusalMessage(refusals), kind: "reject" as const, status: refusedStatus };
        }
        changeCount = parsed.length;
        return {
          afterUpdate: async (conn) => {
            for (const change of changes) await insertRentScheduleChangeLog(conn, change);
            for (const r of reductions) {
              await raiseReviewNotice(conn, {
                actor, policyKey: "tenancy.manual_rent_reduction", subjectType: "review_notice",
                subjectId: `tenancy:${TenantId}@${Number(locked.ScheduleVersion) + 1}:${r.id}`,
                summary: `${actor.name} entered lower rent for tenancy #${TenantId}: $${r.before.toFixed(2)} to $${r.after.toFixed(2)} a year`,
                note: "Manual rent reduction saved by a pasted schedule. Review the schedule and decide whether to retain or amend it.", skipConditionCheck: true,
              });
            }
          },
          column: "ScheduledRateSteps" as const,
          kind: "write" as const,
          ledgerEntries,
          result: current,
          value: current,
        };
      },
    );
    if (outcome.kind === "ok") invalidateTenantAndBuilding(TenantId, BuildingId);
    if (outcome.kind === "rejected" && refused.rows) {
      return { jsonBody: { error: outcome.error, rowErrors: refused.rows }, status: outcome.status };
    }
    return scheduleWriteResponse(outcome, (steps) => ({ changed: changeCount, steps }));
  } catch (error: unknown) {
    const refusal = ledgerRefusal(error);
    if (refusal) return refusal;
    context.error("importScheduledRateSteps failed:", errorMessage(error));
    return errorResponse("Failed to import the rent schedule; nothing was saved", errorMessage(error));
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("importScheduledRateSteps", { authLevel: "anonymous", handler: importScheduledRateSteps, methods: ["POST"] });
