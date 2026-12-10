// The absence_sender_told adapter (notes/m2): the in-app notice the original sender gets when the cover timer moved
// something they sent to a cover because the person it was for is away ("Dee is away until 02/11/2026. Your decision
// request went to Max instead."). Policy cover.sender_told (migration 218); the subject is the move's ledger row, so
// it is once per move. It decides nothing and stays in For you until the sender resolves it.

import { TYPES } from "tedious";
import { displayDay } from "../../absenceCover/absence";
import { executeQuery } from "../../db";
import type { EscalationAdapter } from "./registry";

export const ABSENCE_SENDER_TOLD_SUBJECT = "absence_sender_told";

const idOf = (subjectId: string): number | null => (/^\d{1,15}$/.test(subjectId) ? Number(subjectId) : null);
const firstName = (name: string): string => name.trim().split(/\s+/)[0] || name;

export const absenceSenderToldAdapter: EscalationAdapter = {
  subjectType: ABSENCE_SENDER_TOLD_SUBJECT,
  deepLink: (_subjectId, row) => (typeof row?.context?.deepLink === "string" && row.context.deepLink.startsWith("/") ? row.context.deepLink : "/covering"),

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
      `SELECT c.ItemType, c.ItemLabel, CONVERT(VARCHAR(10), c.ReturnDate, 23) AS ReturnDate, f.DisplayName AS FromName, t.DisplayName AS ToName
         FROM dbo.CoverActions c
         INNER JOIN dbo.AppUsers f ON f.UserID = c.FromUserId
         LEFT JOIN dbo.AppUsers t ON t.UserID = c.ToUserId
        WHERE c.CoverActionId = @Id AND c.Action IN (N'reassigned', N'escalated')`,
      [{ name: "Id", type: TYPES.BigInt, value: id }],
    );
    const row = rows[0];
    if (!row) return null;
    const when = typeof row.ReturnDate === "string" ? ` until ${displayDay(row.ReturnDate)}` : "";
    const who = row.ToName ? firstName(String(row.ToName)) : "the next person up";
    return {
      buildingId: null,
      context: { coverActionId: id, itemType: String(row.ItemType) },
      summary: `${firstName(String(row.FromName))} is on leave${when}. Your ${String(row.ItemLabel).slice(0, 200)} went to ${who} instead.`.slice(0, 400),
    };
  },

  visibleTo: () => true,
};
