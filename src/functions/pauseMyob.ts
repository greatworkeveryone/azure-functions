import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  rollbackTransaction,
} from "../db";
import { errorResponse, extractToken, forbiddenResponse, rolesForRequest, unauthorizedResponse } from "../auth";
import { LedgerValidationError } from "../ledger";
import { resolveLedgerActor } from "../ledger/actor";
import { addPauseReason, canPauseMyob, isMyobController, MyobControlsError, setPaused } from "../myob-controls-admin";
import { parsePause } from "../myob-controls-input";
import { errorMessage } from "../errorMessage";

// POST /api/pauseMyob — "Pause everything": { paused, note?, companyFileId? }.
// Pausing needs no note: it happens at once and the reason is asked for straight
// afterwards, as its own ledger row, with { reasonForPause, companyFileId? }
// (10 to 500 characters, only while paused and no reason yet, else 409). Resuming
// still needs a note and the CFO. With no file it acts on every company file. While paused,
// myobRequest refuses every call to that file, reads included. Role cfo only;
// each file changed is ledgered (myob.control_change, pause | resume). Its own
// endpoint so the button works whatever else the panel is doing.

export async function pauseMyob(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  // A failed role lookup is retried once, then answers 503 (retryable), never a bare 500. It never grants: with no roles
  // read nobody is let through, so the pause button stays refused until the lookup works.
  let roles: string[];
  try {
    const read = () => rolesForRequest(request, { throwOnKeyFetch: true });
    roles = await read().catch(read);
  } catch (error) {
    context.error("pauseMyob role lookup failed:", errorMessage(error));
    return {
      headers: { "Retry-After": "1" },
      jsonBody: { error: "We could not check your permission just now, so nothing was changed. Press Pause everything again in a moment." },
      status: 503,
    };
  }
  if (!canPauseMyob(roles)) return forbiddenResponse("Only the CFO, directors and admins can pause MYOB");
  // No money gate here on purpose: this is the emergency stop (src/money-gated-routes.ts).

  const parsed = parsePause(await request.json().catch(() => null));
  if (!parsed.ok) return { jsonBody: { error: parsed.error }, status: 400 };
  if (parsed.value.kind === "resume" && !isMyobController(roles)) return forbiddenResponse("Only the CFO can resume MYOB");

  let connection;
  try {
    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    await beginTransaction(connection);
    try {
      const input = parsed.value;
      if (input.kind === "reason") {
        const added = await addPauseReason(connection, actor, input);
        await commitTransaction(connection);
        return { jsonBody: { files: added.files, paused: true, reasonSaved: true }, status: 200 };
      }
      const result = await setPaused(connection, actor, { companyFileId: input.companyFileId, note: input.note, paused: input.kind === "pause" });
      await commitTransaction(connection);
      return {
        jsonBody: { ...(result.alreadyPaused ? { alreadyPaused: true } : {}), files: result.files, paused: input.kind === "pause" },
        status: 200,
      };
    } catch (error) {
      await rollbackTransaction(connection).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (error instanceof MyobControlsError) return { jsonBody: { error: error.message }, status: error.status };
    if (error instanceof LedgerValidationError) return { jsonBody: { error: error.message }, status: 400 };
    const message = errorMessage(error);
    context.error("pauseMyob failed:", message);
    return errorResponse("Failed to pause MYOB", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("pauseMyob", { authLevel: "anonymous", handler: pauseMyob, methods: ["POST"] });
