// A job closed in Floorplan must not stay open in myBuildings while both run side by side.
// Called AFTER the job's Done status is committed, never inside its transaction, and it never
// throws: a failure is recorded on the job for staff to close by hand. No retry, no queue.
// Reopening a job does not reopen the work request.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "./db";
import { isStaging } from "./config/stagingGuard";
import { insertJobEvent } from "./jobDecisions/decisionsStore";
import { bulkStatusUpdate, fetchWorkRequestById, MyBuildingsStagingWriteError } from "./mybuildings-client";
import { upsertWorkRequest } from "./functions/workRequests";
import { assertMayLeave, readIsTest, TestDataEgressError } from "./test-data";

export const MB_WR_STATUS = { CANCELLED: 5, CLOSED: 4, IN_PROGRESS: 2, NEW: 1, ON_HOLD: 3 } as const;

export const CLOSE_SUCCESS_TEXT = "Work request closed in myBuildings.";
export const CLOSE_FAILURE_TEXT = "The work request could not be closed in myBuildings. Close it there.";
export const CLOSE_UNCONFIRMED_TEXT = "The work request could not be confirmed as closed in myBuildings; check it in myBuildings.";
export const CLOSE_EVENT_TYPE = "mybuildings_close";

export type CloseOnDoneOutcome = { result: "closed" } | { result: "failed" } | { reason: string; result: "skipped" };

interface Logger {
  error: (...args: unknown[]) => void;
  log: (...args: unknown[]) => void;
}

// The person closing the job waits on this call, so a slow myBuildings is treated as a failure.
// The request may still land there; the nightly sync then corrects the mirror.
export const CLOSE_TIMEOUT_MS = 10_000;

class CloseTimeoutError extends Error {
  constructor() {
    super("myBuildings close timed out");
    this.name = "CloseTimeoutError";
  }
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CloseTimeoutError()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const skipped = (log: Logger, jobId: number, reason: string): CloseOnDoneOutcome => {
  log.log(`mybuildings close-on-done: job ${jobId} skipped (${reason})`);
  return { reason, result: "skipped" };
};

export async function closeWorkRequestForDoneJob(
  connection: Connection,
  jobId: number,
  log: Logger,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CloseOnDoneOutcome> {
  try {
    if (env.MYBUILDINGS_CLOSE_ON_DONE !== "true") return skipped(log, jobId, "switch_off");
    if (isStaging(env)) return skipped(log, jobId, "staging");

    const [job] = await executeQuery(
      connection,
      "SELECT WorkRequestID, Status, IsArchived FROM Jobs WHERE JobID = @JobID",
      [{ name: "JobID", type: TYPES.Int, value: jobId }],
    );
    if (!job || job.WorkRequestID == null) return skipped(log, jobId, "no_work_request");
    if (job.IsArchived || job.Status !== "Done") return skipped(log, jobId, "job_not_done");
    const workRequestId = job.WorkRequestID as number;

    try {
      assertMayLeave("mybuildings", { isTest: await readIsTest(connection, "job", jobId) });
    } catch (err) {
      if (err instanceof TestDataEgressError) return skipped(log, jobId, "test_record");
      throw err;
    }

    const [wr] = await executeQuery(
      connection,
      "SELECT StatusID FROM WorkRequests WHERE WorkRequestID = @WorkRequestID",
      [{ name: "WorkRequestID", type: TYPES.Int, value: workRequestId }],
    );
    if (!wr) return skipped(log, jobId, "work_request_not_mirrored");
    if (wr.StatusID === MB_WR_STATUS.CLOSED || wr.StatusID === MB_WR_STATUS.CANCELLED) return skipped(log, jobId, "already_closed");

    // Jobs.WorkRequestID is indexed but not unique: closing the request while a sibling job is still open would be wrong.
    const [others] = await executeQuery(
      connection,
      `SELECT COUNT(*) AS Open FROM Jobs
        WHERE WorkRequestID = @WorkRequestID AND JobID <> @JobID AND IsArchived = 0 AND Status <> 'Done'`,
      [
        { name: "WorkRequestID", type: TYPES.Int, value: workRequestId },
        { name: "JobID", type: TYPES.Int, value: jobId },
      ],
    );
    if (Number(others?.Open ?? 0) > 0) return skipped(log, jobId, "other_job_open");

    let outcome: "success" | "failed" | "unknown" = "unknown";
    let fresh: Awaited<ReturnType<typeof fetchWorkRequestById>> = null;
    try {
      // No TotalCost: myBuildings rejects null.
      const answer = await within(
        CLOSE_TIMEOUT_MS,
        bulkStatusUpdate([{ Comment: `Closed in Floorplan. Job ${jobId}.`, NewStatusID: MB_WR_STATUS.CLOSED, WorkRequestID: workRequestId }]),
      );
      const said = answer?.outcome;
      outcome = said === "success" ? "success" : said === "failed" ? "failed" : "unknown";
    } catch (err) {
      if (err instanceof MyBuildingsStagingWriteError) return skipped(log, jobId, "staging");
      log.error(`mybuildings close-on-done: job ${jobId} write did not complete: ${err instanceof Error ? err.name : "error"}`);
    }

    // Anything not clearly a success (timeout, error, empty or unreadable 200): the request may still
    // have been closed, so read it back and record what is true.
    if (outcome === "unknown") {
      try {
        fresh = await within(CLOSE_TIMEOUT_MS, fetchWorkRequestById(workRequestId));
        if (fresh?.StatusID === MB_WR_STATUS.CLOSED) outcome = "success";
        else if (fresh && fresh.StatusID != null) outcome = "failed";
      } catch (err) {
        log.error(`mybuildings close-on-done: job ${jobId} read-back failed: ${err instanceof Error ? err.name : "error"}`);
      }
      if (outcome === "unknown") {
        await recordEvent(connection, jobId, CLOSE_UNCONFIRMED_TEXT, log);
        return { result: "failed" };
      }
    }

    if (outcome === "failed") {
      log.error(`mybuildings close-on-done: job ${jobId} was not closed in myBuildings`);
      await recordEvent(connection, jobId, CLOSE_FAILURE_TEXT, log);
      return { result: "failed" };
    }

    try {
      const updated = fresh ?? (await within(CLOSE_TIMEOUT_MS, fetchWorkRequestById(workRequestId)));
      if (updated) await upsertWorkRequest(connection, updated);
    } catch (err) {
      log.error(`mybuildings close-on-done: job ${jobId} closed but mirror refresh failed: ${err instanceof Error ? err.name : "error"}`);
    }
    await recordEvent(connection, jobId, CLOSE_SUCCESS_TEXT, log);
    return { result: "closed" };
  } catch (err) {
    log.error(`mybuildings close-on-done: job ${jobId} failed: ${err instanceof Error ? err.name : "error"}`);
    return { result: "failed" };
  }
}

async function recordEvent(connection: Connection, jobId: number, text: string, log: Logger): Promise<void> {
  try {
    await insertJobEvent(connection, { createdBy: "System", eventType: CLOSE_EVENT_TYPE, jobId, text });
  } catch (err) {
    log.error(`mybuildings close-on-done: job ${jobId} event not written: ${err instanceof Error ? err.name : "error"}`);
  }
}
