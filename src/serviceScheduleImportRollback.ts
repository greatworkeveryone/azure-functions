// The shared body of undoServiceScheduleImport and redoServiceScheduleImport (each handler runs the role gate
// itself, then hands over the authorised caller): importId check,
// rate limit, one transaction (behind the import lock) that changes the schedules, ledgers each change and
// writes the actions log, and the answer. A rollback that changes nothing writes nothing (the transaction
// is rolled back and the answer still says who was left alone and why).

import type { HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import type { Connection } from "tedious";
import { errorResponse, unauthorizedResponse } from "./auth";
import { badRequest, errorMessage, inTransaction, readJsonBody, txFail, txOk, type TxResult, type WriteAuthResult } from "./assetRegisterSupport";
import { todayInDarwin } from "./darwinDate";
import { closeConnection, createRequestConnection } from "./db";
import { resolveLedgerActor } from "./ledger/actor";
import { checkRateLimit } from "./rateLimit";
import { tooManyRequests } from "./rateLimitResponse";
import { importHistoryUnavailable, isMissingImportHistory, redoScheduleImport, undoScheduleImport } from "./serviceScheduleImportStore";
import { lockServiceScheduleImport } from "./serviceScheduleWrite";

export async function runImportRollback(
  request: HttpRequest, context: InvocationContext, mode: "redo" | "undo", auth: Extract<WriteAuthResult, { ok: true }>,
): Promise<HttpResponseInit> {
  const limited = checkRateLimit(`serviceScheduleImport${mode}:${auth.caller.oid}`, { limit: 10, windowMs: 60_000 });
  if (!limited.allowed) return tooManyRequests(limited.retryAfterMs);

  const body = await readJsonBody(request);
  const importId = body?.importId;
  if (typeof importId !== "number" || !Number.isInteger(importId) || importId < 1 || importId > 2147483647) {
    return badRequest("importId must be a positive whole number");
  }

  let connection: Connection | undefined;
  try {
    connection = await createRequestConnection(auth.token);
    const conn = connection;
    const caller = { id: auth.caller.oid, name: auth.caller.name };
    const outcome = await inTransaction(conn, async (): Promise<TxResult<HttpResponseInit>> => {
      const actor = await resolveLedgerActor(request, conn);
      if (!actor) return txFail(unauthorizedResponse());
      await lockServiceScheduleImport(conn);
      const args = { actor, caller, importId, today: todayInDarwin() };
      if (mode === "undo") {
        const result = await undoScheduleImport(conn, args);
        if (!result.ok) return txFail({ jsonBody: { code: result.code, error: result.error }, status: result.status });
        const answer = { jsonBody: { archived: result.archived, leftAlone: result.leftAlone, ok: true }, status: 200 };
        return result.rollback ? txFail(answer) : txOk(answer);
      }
      const result = await redoScheduleImport(conn, args);
      if (!result.ok) return txFail({ jsonBody: { code: result.code, error: result.error }, status: result.status });
      const answer = { jsonBody: { leftAlone: result.leftAlone, ok: true, restored: result.restored }, status: 200 };
      return result.rollback ? txFail(answer) : txOk(answer);
    });
    return outcome.ok ? outcome.value : outcome.response;
  } catch (error) {
    if (isMissingImportHistory(error)) {
      context.warn(`${mode}ServiceScheduleImport: the import history tables (migration 210) are missing`);
      return importHistoryUnavailable();
    }
    context.error(`${mode}ServiceScheduleImport failed:`, errorMessage(error));
    return errorResponse(mode === "undo" ? "Failed to undo the import" : "Failed to put the import back", error);
  } finally {
    if (connection) closeConnection(connection);
  }
}
