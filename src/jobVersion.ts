// The version a job edit form carries: the Jobs.LastModifiedDate it was loaded with (house rule 6).
// Every job write bumps that column, so a form opened before someone else's change is stale.

export const JOB_STALE_CODE = "JOB_STALE";
export const JOB_STALE_MESSAGE =
  "Someone else changed this job while you were editing, so your change was not saved.";

export type JobVersionVerdict = "absent" | "invalid" | "match" | "stale";

/** Compares the version a client sent with the row's LastModifiedDate, to the millisecond (what the client sees). */
export function jobVersionVerdict(sent: unknown, current: unknown): JobVersionVerdict {
  if (sent === undefined || sent === null || sent === "") return "absent";
  if (typeof sent !== "string") return "invalid";
  const sentMs = Date.parse(sent);
  if (!Number.isFinite(sentMs)) return "invalid";
  const currentMs = current instanceof Date ? current.getTime() : Date.parse(String(current));
  return Number.isFinite(currentMs) && currentMs === sentMs ? "match" : "stale";
}
