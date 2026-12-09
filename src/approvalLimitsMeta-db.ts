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
  /** Display names of the active people holding the role, sorted; names only. Empty when they could not be read. */
  people: string[];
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

/** Active people per role: the headcount and their names (nothing else about them). */
async function holders(connection: Connection): Promise<Map<string, string[]>> {
  const rows = await executeQuery(
    connection,
    `SELECT Role, DisplayName FROM dbo.AppUsers WHERE IsActive = 1 AND Role IS NOT NULL ORDER BY DisplayName`,
  );
  const byRole = new Map<string, string[]>();
  for (const r of rows) {
    const role = key(String(r.Role));
    byRole.set(role, [...(byRole.get(role) ?? []), String(r.DisplayName ?? "").trim() || "Unnamed"]);
  }
  return byRole;
}

/** Meta for each role name (already trimmed and lower-cased). Either half failing leaves that half empty, never the whole read. */
export async function loadLimitMeta(connection: Connection, roleNames: readonly string[]): Promise<Map<string, LimitMeta>> {
  const [changes, people] = await Promise.all([
    lastChanges(connection).catch(() => new Map<string, { at: string | null; by: string }>()),
    holders(connection).then((m) => m, () => null),
  ]);
  return new Map(
    roleNames.map((role) => [
      role,
      {
        lastChangedAt: changes.get(role)?.at ?? null,
        lastChangedBy: changes.get(role)?.by ?? null,
        people: people?.get(role) ?? [],
        peopleCount: people === null ? null : (people.get(role)?.length ?? 0),
      },
    ]),
  );
}
