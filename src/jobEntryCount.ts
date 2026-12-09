import { TYPES } from "tedious";
import { executeQuery } from "./db";

// Which jobs are hand entry. Every source stamps the row differently, so the rule is positive:
//   - made by this person (CreatedById is the verified Entra oid; email, schedule and other automated jobs
//     carry no CreatedById),
//   - CreationMethod 'manual' (what the Job Board and the short form both write; inspections write
//     'inspection', emails 'email', schedules 'schedule', work requests 'wr'),
//   - and no link to an inspection, an email or a work request,
//   - real jobs only (a test job is not counted).
// Archived jobs still count, so archiving cannot reset the day.
export const HAND_ENTERED_LAST_DAY_SQL = `SELECT COUNT(*) AS HandEntered FROM dbo.Jobs
 WHERE CreatedById = @Oid AND CreatedAt >= DATEADD(HOUR, -24, SYSUTCDATETIME())
   AND CreationMethod = N'manual' AND IsTest = 0
   AND SourceInspectionId IS NULL AND SourceEmailID IS NULL AND WorkRequestID IS NULL`;

/** How many jobs this person has typed in by hand in the last 24 hours. */
export async function handEnteredJobsLastDay(connection: unknown, oid: string): Promise<number> {
  const rows = await executeQuery(connection as never, HAND_ENTERED_LAST_DAY_SQL, [{ name: "Oid", type: TYPES.NVarChar, value: oid }]);
  return Number(rows[0]?.HandEntered ?? 0);
}
