import type { InvocationContext, Timer } from "@azure/functions";
import { TYPES } from "tedious";
import { closeConnection, createServiceRequestConnection, executeQuery, type SqlParam, type SqlRow } from "./db";
import { Sentry } from "./sentry";
import { errorMessage } from "./errorMessage";
import { isIdle } from "./timerIdle";

// Timers fail loudly (DL-12). Every app.timer registration hands its handler
// to runTimer, which writes one dbo.TimerRuns row at the end of the run (migration 128), and when the
// body throws: logs, tells Sentry, writes the row as 'error' and rethrows, so
// Azure records a failed invocation. It never swallows. Recording is
// best-effort: a run that can't be recorded still runs, and still fails.
// /api/health?deep=true reads the last row per timer.

/** Every timer the app registers; a guard test keeps this and src in step. */
export const TIMER_NAMES = [
  "absenceCoverTimer",
  "accessReportTimer",
  "commsSendTimer",
  "digestTimer",
  "emailScreeningTimer",
  "schedulerTimer",
  "escalationSweepTimer",
  "leaseEventsGeneratorTimer",
  "ledgerVerifyTimer",
  "myobDailyEmailTimer",
  "myobReadbackTimer",
  "parseEmailsDailyRetry",
  "parseEmailsTimer",
  "plannerSyncTimer",
  "renewGraphSubscription",
  "syncAllWorkRequestsTimer",
  "tenancyCpiSyncTimer",
  "tenancyReviewScheduleTimer",
  "timesheetSyncTimer",
  "usagePurgeTimer",
  "usageRollupTimer",
] as const;
export type TimerName = (typeof TIMER_NAMES)[number];

export type TimerCounts = Record<string, number | string | boolean | null>;
export type TimerBody = (timer: Timer, context: InvocationContext) => Promise<TimerCounts | void>;

const ERROR_MAX = 4000;
const message = (err: unknown) => (errorMessage(err));

// A fresh connection per write, never the shared singleton (DL-28).
async function write(sql: string, params: SqlParam[], context: InvocationContext): Promise<SqlRow[] | null> {
  let connection;
  try {
    connection = await createServiceRequestConnection();
    return await executeQuery(connection, sql, params);
  } catch (err) {
    context.warn(`timerRuns: could not record the run: ${message(err)}`);
    return null;
  } finally {
    if (connection) closeConnection(connection);
  }
}

/** One INSERT at the end of the run: one connection, one row, however the run went. */
async function record(
  context: InvocationContext,
  run: { name: string; startedAt: Date },
  outcome: "error" | "ok",
  error: string | null,
  counts: TimerCounts | null,
): Promise<void> {
  await write(
    `INSERT INTO dbo.TimerRuns (Name, StartedAt, FinishedAt, Outcome, Error, Counts)
     VALUES (@Name, @StartedAt, SYSUTCDATETIME(), @Outcome, @Error, @Counts)`,
    [
      { name: "Outcome", type: TYPES.NVarChar, value: outcome },
      { name: "Error", type: TYPES.NVarChar, value: error === null ? null : error.slice(0, ERROR_MAX) },
      { name: "Counts", type: TYPES.NVarChar, value: counts === null ? null : JSON.stringify(counts).slice(0, ERROR_MAX) },
      { name: "Name", type: TYPES.NVarChar, value: run.name },
      { name: "StartedAt", type: TYPES.DateTime2, value: run.startedAt },
    ],
    context,
  );
}

/** Wraps a timer handler: `handler: runTimer("myTimer", myTimer)`. A body may
 *  return counts ({ scanned, deleted, … }); they are stored as JSON. A body that
 *  returns IDLE (switched off, nothing to look at) writes no row; a failure
 *  always writes one. */
export function runTimer(name: TimerName, body: TimerBody) {
  return async (timer: Timer, context: InvocationContext): Promise<void> => {
    const run = { name, startedAt: new Date() };

    let counts: TimerCounts | void;
    try {
      counts = await body(timer, context);
    } catch (err) {
      context.error(`${name} failed: ${message(err)}`);
      Sentry.captureException(err, { tags: { timer: name } });
      await record(context, run, "error", message(err), null);
      await Sentry.flush(2000);
      throw err;
    }
    if (isIdle(counts)) return;
    await record(context, run, "ok", null, counts ?? null);
  };
}
