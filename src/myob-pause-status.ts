// Who paused each MYOB company file, when, and whether the reason is still owed.
// Read from the ledger (myob.control_change rows on `<file>:*`), which stays
// append-only: a pause with no note is ledgered as pause_reason_owed, and the
// reason arrives later as its own pause_reason row. No column is added.

import type { Connection } from "tedious";
import { executeQuery } from "./db";

export const PAUSE_RULE = "pause";
export const PAUSE_OWED_RULE = "pause_reason_owed";
export const PAUSE_REASON_RULE = "pause_reason";
/** Its own row, written when MYOB is resumed while the pause still owed its reason. Not read by loadPauseStatuses. */
export const PAUSE_REASON_MISSED_RULE = "pause_reason_never_given";
export const PAUSE_REASON_MISSED = "MYOB was resumed before anyone said why it was paused.";
/** Stored as the reason of a pause pressed with no note, so the row stays valid. */
export const PAUSE_REASON_PENDING = "Emergency pause. The reason was asked for straight afterwards.";

export interface PauseStatus {
  pausedAt: string | null;
  pausedBy: string | null;
  reason: string | null;
  reasonBy: string | null;
  reasonOwed: boolean;
}

/** Status of each file that has a pause row; callers only read the files that are paused now. */
export async function loadPauseStatuses(connection: Connection): Promise<Map<string, PauseStatus>> {
  const rows = await executeQuery(
    connection,
    `SELECT SubjectId, RuleApplied, Reason, ActorName, OccurredAt FROM dbo.DecisionLedger
      WHERE Action = 'myob.control_change' AND SubjectType = 'myob_control'
        AND RuleApplied IN ('${PAUSE_RULE}', '${PAUSE_OWED_RULE}', '${PAUSE_REASON_RULE}', 'resume')
      ORDER BY LedgerId`,
  );
  const byFile = new Map<string, PauseStatus>();
  for (const row of rows) {
    const subject = String(row.SubjectId ?? "");
    if (!subject.endsWith(":*")) continue;
    const file = subject.slice(0, -2).toLowerCase();
    const rule = String(row.RuleApplied ?? "");
    const reason = typeof row.Reason === "string" ? row.Reason : null;
    const by = typeof row.ActorName === "string" ? row.ActorName : null;
    const at = row.OccurredAt instanceof Date ? row.OccurredAt.toISOString() : null;
    if (rule === PAUSE_RULE || rule === PAUSE_OWED_RULE) {
      const owed = rule === PAUSE_OWED_RULE;
      byFile.set(file, { pausedAt: at, pausedBy: by, reason: owed ? null : reason, reasonBy: owed ? null : by, reasonOwed: owed });
    } else if (rule === PAUSE_REASON_RULE) {
      const current = byFile.get(file);
      if (current?.reasonOwed) byFile.set(file, { ...current, reason, reasonBy: by, reasonOwed: false });
    } else {
      byFile.delete(file);
    }
  }
  return byFile;
}

export const NO_PAUSE: PauseStatus = { pausedAt: null, pausedBy: null, reason: null, reasonBy: null, reasonOwed: false };
