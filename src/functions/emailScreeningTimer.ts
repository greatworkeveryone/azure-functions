import { app, InvocationContext, Timer } from "@azure/functions";
import { closeConnection, createServiceRequestConnection } from "../db";
import { runScreeningBatch } from "../emailScreening/run";
import { errorMessage } from "../errorMessage";
import { Sentry } from "../sentry";
import { runTimer, type TimerCounts } from "../timerRuns";

// ── Timer trigger: every 2 minutes ───────────────────────────────────────────
// Inbound email screening (U4; src/emailScreening/, docs/security/email-screening.md). Looks at recent mail that
// has no completed screening and appends one result row per email: plain-code checks first, then a tone read
// through the AI gateway if that purpose is switched on. It does nothing, and touches only the feature-flag
// table, unless the `emailScreening` flag is enabled for some role (Admin → Features). It never changes,
// hides, sends, forwards or answers an email and opens no link. It does not read mail from Graph, so it runs
// on staging too. A batch is at most 10 emails and stops at 4 minutes.

const BUDGET_MS = 240_000;

export async function emailScreeningTimer(_timer: Timer, context: InvocationContext): Promise<TimerCounts | void> {
  let connection;
  try {
    connection = await createServiceRequestConnection();
    const summary = await runScreeningBatch(connection, { log: (message) => context.log(message), until: Date.now() + BUDGET_MS });
    if (summary === null) {
      context.log("emailScreeningTimer: the emailScreening flag is off; nothing to do.");
      return;
    }
    return { failed: summary.failed, screened: summary.screened, toneUnavailable: summary.toneUnavailable };
  } catch (error: unknown) {
    context.error("emailScreeningTimer failed:", errorMessage(error));
    Sentry.captureException(error, { extra: { context: "emailScreeningTimer" } });
    throw error;
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.timer("emailScreeningTimer", {
  handler: runTimer("emailScreeningTimer", emailScreeningTimer),
  schedule: "0 */2 * * * *",
});
