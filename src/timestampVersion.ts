// A write that carries the timestamp of the row it loaded (house rule 6). Used where a table already has a
// last-modified column and no rowversion: Jobs.LastModifiedDate, TenantOccupancies.UpdatedAt.

export type TimestampVerdict = "absent" | "invalid" | "match" | "stale";

/** Compares the timestamp a client sent with the row's, to the millisecond (what the client sees). */
export function timestampVerdict(sent: unknown, current: unknown): TimestampVerdict {
  if (sent === undefined || sent === null || sent === "") return "absent";
  if (typeof sent !== "string") return "invalid";
  const sentMs = Date.parse(sent);
  if (!Number.isFinite(sentMs)) return "invalid";
  const currentMs = current instanceof Date ? current.getTime() : Date.parse(String(current));
  return Number.isFinite(currentMs) && currentMs === sentMs ? "match" : "stale";
}
