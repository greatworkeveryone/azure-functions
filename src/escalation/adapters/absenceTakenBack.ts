// The absence_taken_back adapter (fix/ux-lc): the in-app notice a cover gets when the person they were covering
// for takes an item back from them ("Fay took back Job #12: Leaking roof. It is no longer with you."). Policy
// cover.taken_back (migration 219); the subject is the taken_back ledger row, so it is once per take-back. It
// decides nothing and stays in For you until the cover resolves it.

import { TYPES } from "tedious";
import { executeQuery } from "../../db";
import type { EscalationAdapter } from "./registry";

export const ABSENCE_TAKEN_BACK_SUBJECT = "absence_taken_back";

const idOf = (subjectId: string): number | null => (/^\d{1,15}$/.test(subjectId) ? Number(subjectId) : null);

export const absenceTakenBackAdapter: EscalationAdapter = {
  subjectType: ABSENCE_TAKEN_BACK_SUBJECT,
  deepLink: (_subjectId, row) => (typeof row?.context?.deepLink === "string" && row.context.deepLink.startsWith("/") ? row.context.deepLink : "/"),

  async isConditionActive(connection, ref) {
    const id = idOf(ref.subjectId);
    if (id === null) return false;
    return (await executeQuery(connection, "SELECT 1 AS Found FROM dbo.CoverActions WHERE CoverActionId = @Id", [{ name: "Id", type: TYPES.BigInt, value: id }])).length > 0;
  },

  async loadSummary(connection, subjectId) {
    const id = idOf(subjectId);
    if (id === null) return null;
    const rows = await executeQuery(
      connection,
      `SELECT c.ItemType, c.ItemLabel, t.DisplayName AS TakerName
         FROM dbo.CoverActions c
         INNER JOIN dbo.AppUsers t ON t.UserID = c.ToUserId
        WHERE c.CoverActionId = @Id AND c.Action = N'taken_back'`,
      [{ name: "Id", type: TYPES.BigInt, value: id }],
    );
    const row = rows[0];
    if (!row) return null;
    const first = String(row.TakerName).trim().split(/\s+/)[0] || "They";
    return {
      buildingId: null,
      context: { coverActionId: id, itemType: String(row.ItemType) },
      summary: `${first} took back ${String(row.ItemLabel).slice(0, 200)}. It is no longer with you.`.slice(0, 400),
    };
  },

  visibleTo: () => true,
};
