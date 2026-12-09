// Which database errors during an op batch mean "this op is bad" and which mean "the database is not
// ready or not reachable right now" (P1-03). The first are returned as per-op rejections; the client
// archives those ops. The second must fail the whole batch so the client keeps its queue and retries.
// A backend deployed before a migration (a missing column or table) is the case that matters most: a
// per-op refusal there would make the client archive every op of every batch for good.

/** SQL Server error numbers that are schema or environment faults, not faults in the op. */
const BATCH_LEVEL_SQL_ERRORS = new Set<number>([
  207, // invalid column name
  208, // invalid object name
  2812, // could not find stored procedure
  4060, // cannot open database
  1204, // lock resources exhausted
  1205, // deadlock victim
  1222, // lock request timeout
  8645, // memory grant timeout
  10928, 10929, // resource limit
  18456, // login failed
  40197, 40501, 40613, 49918, 49919, 49920, // Azure SQL transient
]);

const BATCH_LEVEL_CODES = new Set<string>(["ETIMEOUT", "ESOCKET", "ECONNRESET", "ECONNCLOSED", "ELOGIN", "ECANCEL", "EREQUEST_TIMEOUT"]);

/** True when the error is a schema or transient fault: the batch must fail so the client retries later. */
export function isBatchLevelError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { number, code } = err as { number?: unknown; code?: unknown };
  if (typeof number === "number" && BATCH_LEVEL_SQL_ERRORS.has(number)) return true;
  return typeof code === "string" && BATCH_LEVEL_CODES.has(code);
}

/** InspectionOperationLog.OpId is NVARCHAR(40) (migration 034). */
export const MAX_OP_ID_LENGTH = 40;

export const OP_ID_TOO_LONG_REASON = `Operation id is longer than ${MAX_OP_ID_LENGTH} characters`;
