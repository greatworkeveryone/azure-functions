// POST /api/recordTenancyLetter (LO-O3, decision L1): a letter to a tenant was printed or copied from
// Write a letter. One ledger row on the tenancy, so the audit log and the tenancy's history show that
// Accounts sent a letter on a date.
//
//   { TenantId: 12, Action: "printed" | "copied", Template: "Rent review notice" }
//
// It records the template's name, who and when, never the letter's text. The screen fires it and carries
// on: a failure here never blocks the print or the copy. Same people as Write a letter (viewTenancy,
// ACTION_ROLES.recordLetter). Nothing else is written.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import { ACTION_ROLES } from "../action-roles";
import { errorResponse, extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { beginTransaction, closeConnection, commitTransaction, createRequestConnection, executeQuery } from "../db";
import * as ledger from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { ledgerRefusal, rollbackQuietly } from "../tenancyScheduleWrite";

const TEMPLATE_MAX = 200;
// Generous for a person pressing Print and Copy; a script is stopped.
const LETTER_LIMIT = { limit: 30, windowMs: 60_000 };

const ACTIONS = { copied: "tenancy.letter_copied", printed: "tenancy.letter_printed" } as const;
type LetterAction = keyof typeof ACTIONS;

function parseBody(body: unknown): { action: LetterAction; template: string; tenantId: number } | string {
  if (!body || typeof body !== "object") return "Send TenantId, Action and Template";
  const { Action, Template, TenantId } = body as Record<string, unknown>;
  if (typeof TenantId !== "number" || !Number.isInteger(TenantId) || TenantId <= 0) return "TenantId must be a positive whole number";
  if (Action !== "printed" && Action !== "copied") return 'Action must be "printed" or "copied"';
  if (typeof Template !== "string" || Template.trim() === "" || Template.length > TEMPLATE_MAX) {
    return `Template must be the template's name, at most ${TEMPLATE_MAX} characters`;
  }
  return { action: Action, template: Template.trim(), tenantId: TenantId };
}

export async function recordTenancyLetter(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const roleCheck = await requireRole(request, ACTION_ROLES.recordLetter.gate);
  if (roleCheck) return roleCheck;

  let parsed: ReturnType<typeof parseBody>;
  try {
    parsed = parseBody(await request.json());
  } catch {
    parsed = parseBody(null);
  }
  if (typeof parsed === "string") return { status: 400, jsonBody: { error: parsed } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    const identity = await verifiedIdentityFromRequest(request);
    if (!identity) return unauthorizedResponse();
    const limited = checkRateLimit(`recordLetter:${identity.oid}`, LETTER_LIMIT);
    if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

    const rows = await executeQuery(connection, "SELECT TenantId, BuildingId FROM dbo.Tenants WHERE TenantId = @TenantId", [
      { name: "TenantId", type: TYPES.Int, value: parsed.tenantId },
    ]);
    if (rows.length === 0) return { status: 404, jsonBody: { error: "That tenancy was not found" } };

    await beginTransaction(connection);
    try {
      await ledger.record(connection, {
        action: ACTIONS[parsed.action],
        actor,
        after: { template: parsed.template },
        buildingId: rows[0].BuildingId as number,
        subject: { id: parsed.tenantId, type: "tenancy" },
        tenantId: parsed.tenantId,
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackQuietly(connection);
      throw err;
    }
    return { status: 200, jsonBody: { recorded: true } };
  } catch (error: unknown) {
    const refusal = ledgerRefusal(error);
    if (refusal) return refusal;
    context.error("recordTenancyLetter failed:", error instanceof Error ? error.message : String(error));
    return errorResponse("Failed to record the letter", error);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("recordTenancyLetter", {
  authLevel: "anonymous",
  handler: recordTenancyLetter,
  methods: ["POST"],
});
