// Read-only facts shown beside each approval limit: who last changed it and when (from the decision ledger
// rows setApprovalLimit already writes), and how many active people hold the role (dbo.AppUsers.Role, one role
// per person). Nothing here writes, and neither feeds an approval decision: it only explains the table.

import { Connection } from "tedious";
import { executeQuery } from "./db";

export interface LimitMeta {
  lastChangedAt: string | null;
  lastChangedBy: string | null;
  /** Null when the headcount could not be read. */
  peopleCount: number | null;
}

const key = (role: string): string => role.trim().toLowerCase();
const iso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : value ? String(value) : null);

/** The newest `approval_limit.change` ledger row per role. A role never changed since the ledger began has none. */
async function lastChanges(connection: Connection): Promise<Map<string, { at: string | null; by: string }>> {
  const rows = await executeQuery(
    connection,
    `SELECT SubjectId, ActorName, OccurredAt FROM (
       SELECT SubjectId, ActorName, OccurredAt,
              ROW_NUMBER() OVER (PARTITION BY SubjectId ORDER BY LedgerId DESC) AS Newest
       FROM dbo.DecisionLedger
       WHERE Action = N'approval_limit.change' AND SubjectType = N'approval_limit'
     ) latest WHERE Newest = 1`,
  );
  return new Map(rows.map((r) => [key(String(r.SubjectId)), { at: iso(r.OccurredAt), by: String(r.ActorName) }]));
}

async function headcounts(connection: Connection): Promise<Map<string, number>> {
  const rows = await executeQuery(
    connection,
    `SELECT Role, COUNT(*) AS People FROM dbo.AppUsers WHERE IsActive = 1 AND Role IS NOT NULL GROUP BY Role`,
  );
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(key(String(r.Role)), (counts.get(key(String(r.Role))) ?? 0) + Number(r.People));
  return counts;
}

/** Meta for each role name (already trimmed and lower-cased). Either half failing leaves that half empty, never the whole read. */
export async function loadLimitMeta(connection: Connection, roleNames: readonly string[]): Promise<Map<string, LimitMeta>> {
  const [changes, counts] = await Promise.all([
    lastChanges(connection).catch(() => new Map<string, { at: string | null; by: string }>()),
    headcounts(connection).then((m) => m, () => null),
  ]);
  return new Map(
    roleNames.map((role) => [
      role,
      {
        lastChangedAt: changes.get(role)?.at ?? null,
        lastChangedBy: changes.get(role)?.by ?? null,
        peopleCount: counts === null ? null : (counts.get(role) ?? 0),
      },
    ]),
  );
}
