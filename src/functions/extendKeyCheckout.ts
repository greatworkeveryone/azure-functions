import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { TYPES, type Connection } from "tedious";
import { errorResponse, extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  executeQuery,
} from "../db";
import { errorMessage } from "../errorMessage";
import { parseIsoDateTime } from "../iso-datetime";
import { EXTEND_KEY_CHECKOUT_ROLES } from "../keyRoles";
import { rollbackQuietly } from "../tenancyScheduleWrite";

const MAX_REASON = 500;

// ── POST /api/extendKeyCheckout ───────────────────────────────────────────────
// Body { batchId, expectedReturnAt, reason? }. Moves the due date of a handover
// (dbo.KeyCheckoutBatches) later; every key of the handover that is still out moves
// with it. Refused when no key of the handover is still out (409), when the new date
// is not in the future (400), is more than a year away (400) or is not later than the current due date (409: someone
// else may have extended it first; the message says what it is now).
//
// One transaction, after locking the handover's keys in Id order (as checkinKeys does)
// and then the batch: the extension row is inserted first, then the batch's
// ExpectedReturnAt is set. The date being replaced lives on in the extension row and
// nothing ever updates or deletes those rows. A refusal writes nothing.
// The due date drives no external task: keyPlannerSync only reacts to a key reported
// lost, so there is no Planner task to move.

const refusal = (status: number, error: string, code: string): HttpResponseInit => ({ status, jsonBody: { error, code } });

export async function extendKeyCheckout(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, EXTEND_KEY_CHECKOUT_ROLES);
  if (denied) return denied;

  interface Body { batchId?: unknown; expectedReturnAt?: unknown; reason?: unknown }
  let body: Body | null;
  try {
    body = (await request.json()) as Body | null;
  } catch {
    body = null;
  }
  const batchId = body?.batchId;
  if (typeof batchId !== "number" || !Number.isInteger(batchId) || batchId < 1 || batchId > 2147483647) {
    return { status: 400, jsonBody: { error: "batchId must be a positive whole number" } };
  }
  const newDue = parseIsoDateTime(body?.expectedReturnAt);
  if (!newDue) {
    return { status: 400, jsonBody: { error: "expectedReturnAt must be an ISO 8601 date or date-time" } };
  }
  let reason: string | null = null;
  if (body?.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== "string") return { status: 400, jsonBody: { error: "reason must be text" } };
    reason = body.reason.trim() || null;
    if (reason && reason.length > MAX_REASON) {
      return { status: 400, jsonBody: { error: `reason can be at most ${MAX_REASON} characters` } };
    }
  }

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();

  let connection: Connection | undefined;
  try {
    connection = await createRequestConnection(token);
    const conn = connection;
    await beginTransaction(conn);
    try {
      const response = await extend(conn, batchId, newDue, reason, identity);
      if (response.status === 200) await commitTransaction(conn);
      else await rollbackQuietly(conn);
      return response;
    } catch (error) {
      await rollbackQuietly(conn);
      throw error;
    }
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("extendKeyCheckout failed:", message);
    return errorResponse("Failed to extend the due date", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

async function extend(
  conn: Connection,
  batchId: number,
  newDue: Date,
  reason: string | null,
  who: { oid: string; name: string },
): Promise<HttpResponseInit> {
  const batchParam = { name: "BatchId", type: TYPES.Int, value: batchId };

  // Lock the handover's keys first, in Id order, like every other write to keys and their checkouts.
  const owners = await executeQuery(
    conn,
    `SELECT DISTINCT KeyId FROM dbo.KeyCheckouts WHERE BatchId = @BatchId ORDER BY KeyId`,
    [batchParam],
  );
  for (const owner of owners) {
    await executeQuery(conn, `SELECT Id FROM dbo.Keys WITH (UPDLOCK, ROWLOCK) WHERE Id = @KeyId`, [
      { name: "KeyId", type: TYPES.Int, value: owner.KeyId },
    ]);
  }

  const batches = await executeQuery(
    conn,
    `SELECT ExpectedReturnAt, SYSUTCDATETIME() AS Now
     FROM dbo.KeyCheckoutBatches WITH (UPDLOCK, ROWLOCK) WHERE Id = @BatchId`,
    [batchParam],
  );
  if (batches.length === 0) return refusal(404, "Handover not found", "BATCH_NOT_FOUND");
  const current = batches[0].ExpectedReturnAt as Date;
  const now = batches[0].Now as Date;

  const out = await executeQuery(
    conn,
    `SELECT k.Id, k.KeyNumber FROM dbo.KeyCheckouts kco
     JOIN dbo.Keys k ON k.Id = kco.KeyId
     WHERE kco.BatchId = @BatchId AND kco.CheckedInAt IS NULL
     ORDER BY k.KeyNumber`,
    [batchParam],
  );
  if (out.length === 0) {
    return refusal(409, "Every key in this handover has been checked in, so there is no due date to extend.", "NO_KEY_OUT");
  }
  if (newDue.getTime() <= now.getTime()) {
    return refusal(400, "The new due date must be in the future.", "DATE_NOT_FUTURE");
  }
  const latest = new Date(now.getTime());
  latest.setUTCFullYear(latest.getUTCFullYear() + 1);
  if (newDue.getTime() > latest.getTime()) {
    return refusal(400, `The new due date can be at most one year from today (${latest.toISOString().slice(0, 10)}).`, "DATE_TOO_FAR");
  }
  if (newDue.getTime() <= current.getTime()) {
    return refusal(
      409,
      `The due date is already ${current.toISOString().slice(0, 10)}; the new date must be later than that. Someone may have extended it just now.`,
      "DATE_NOT_LATER",
    );
  }

  await executeQuery(
    conn,
    `INSERT INTO dbo.KeyCheckoutExtensions
       (BatchId, PreviousExpectedReturnAt, NewExpectedReturnAt, Reason, ExtendedById, ExtendedByName)
     VALUES (@BatchId, @Previous, @New, @Reason, @ById, @ByName)`,
    [
      batchParam,
      { name: "Previous", type: TYPES.DateTime2, value: current },
      { name: "New", type: TYPES.DateTime2, value: newDue },
      { name: "Reason", type: TYPES.NVarChar, value: reason },
      { name: "ById", type: TYPES.NVarChar, value: who.oid },
      { name: "ByName", type: TYPES.NVarChar, value: who.name },
    ],
  );
  await executeQuery(conn, `UPDATE dbo.KeyCheckoutBatches SET ExpectedReturnAt = @New WHERE Id = @BatchId`, [
    batchParam,
    { name: "New", type: TYPES.DateTime2, value: newDue },
  ]);

  return {
    status: 200,
    jsonBody: {
      batchId,
      expectedReturnAt: newDue,
      previousExpectedReturnAt: current,
      keys: out.map((r) => ({ id: r.Id, keyNumber: r.KeyNumber })),
    },
  };
}

app.http("extendKeyCheckout", { authLevel: "anonymous", handler: extendKeyCheckout, methods: ["POST"] });
