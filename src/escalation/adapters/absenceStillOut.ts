// The absence_still_out adapter (notes/m2, rule 4): the one notice a manager gets when someone's leave ended
// two or more business days ago, they have not signed in since, and so their cover is still in place (policy
// cover.still_out, migration 218). The subject is the notice row (dbo.CoverStillOutNotices), which is also what
// makes it once only. It decides nothing and stays in For you until the manager resolves it.

import { TYPES } from "tedious";
import { displayDay } from "../../absenceCover/absence";
import { executeQuery } from "../../db";
import { normaliseRole, ROLES } from "../roles";
import type { EscalationAdapter } from "./registry";

export const ABSENCE_STILL_OUT_SUBJECT = "absence_still_out";

const VIEWERS: ReadonlySet<string> = new Set([ROLES.accountsManager, ROLES.cfo, ROLES.director, ROLES.facilitiesManager]);

const idOf = (subjectId: string): number | null => (/^\d{1,10}$/.test(subjectId) ? Number(subjectId) : null);

export const absenceStillOutAdapter: EscalationAdapter = {
  subjectType: ABSENCE_STILL_OUT_SUBJECT,

  deepLink: () => "/covering",

  // Attention rows are only asked while the subject exists: the notice is a fact, resolved by the manager.
  async isConditionActive(connection, ref) {
    const id = idOf(ref.subjectId);
    if (id === null) return false;
    const rows = await executeQuery(connection, "SELECT 1 AS Found FROM dbo.CoverStillOutNotices WHERE NoticeId = @Id", [{ name: "Id", type: TYPES.Int, value: id }]);
    return rows.length > 0;
  },

  async loadSummary(connection, subjectId) {
    const id = idOf(subjectId);
    if (id === null) return null;
    const rows = await executeQuery(
      connection,
      `SELECT n.UserId, u.DisplayName, CONVERT(VARCHAR(10), n.LeaveEndDate, 23) AS LeaveEndDate
         FROM dbo.CoverStillOutNotices n INNER JOIN dbo.AppUsers u ON u.UserID = n.UserId WHERE n.NoticeId = @Id`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      buildingId: null,
      context: { leaveEndDate: String(row.LeaveEndDate), userId: Number(row.UserId) },
      summary: `${String(row.DisplayName).trim().split(/\s+/)[0]} is not back yet: their leave ended ${displayDay(String(row.LeaveEndDate))} and they have not signed in since. Their cover is still receiving their work. Check they are back, or extend their leave.`.slice(0, 400),
    };
  },

  visibleTo: (viewer) => viewer.roles.some((role) => VIEWERS.has(normaliseRole(role))),
};
