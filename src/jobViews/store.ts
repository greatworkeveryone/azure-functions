// The "Seen by" log (dbo.JobViews, migration 205). The person is found by the verified
// token's object id, never by anything the client sends. Append-only: this module only
// reads and inserts.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "../db";

/** The same person opening the same job again inside this window is not recorded twice. */
export const VIEW_WINDOW_MINUTES = 30;

export type MarkResult = { status: "recorded" | "already_recorded" | "job_not_found" | "no_user" };
export type JobView = { userId: number; name: string; viewedAt: string; isYou: boolean };

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

export async function markViewed(connection: Connection, oid: string, jobId: number): Promise<MarkResult> {
  const rows = await executeQuery(
    connection,
    `DECLARE @UserID INT = (SELECT UserID FROM dbo.AppUsers WHERE EntraOid = @Oid AND IsActive = 1);
     DECLARE @JobFound BIT = CASE WHEN EXISTS (SELECT 1 FROM dbo.Jobs WHERE JobID = @JobID) THEN 1 ELSE 0 END;
     DECLARE @Recorded BIT = 0;
     IF @UserID IS NOT NULL AND @JobFound = 1
        AND NOT EXISTS (
          SELECT 1 FROM dbo.JobViews
          WHERE JobID = @JobID AND UserID = @UserID AND ViewedAt > DATEADD(MINUTE, -${VIEW_WINDOW_MINUTES}, SYSUTCDATETIME()))
     BEGIN
       INSERT INTO dbo.JobViews (JobID, UserID) VALUES (@JobID, @UserID);
       SET @Recorded = 1;
     END
     SELECT @UserID AS UserID, @JobFound AS JobFound, @Recorded AS Recorded;`,
    [
      { name: "Oid", type: TYPES.NVarChar, value: oid },
      { name: "JobID", type: TYPES.Int, value: jobId },
    ],
  );
  const row = rows[0];
  if (!row || row.UserID === null || row.UserID === undefined) return { status: "no_user" };
  if (!row.JobFound) return { status: "job_not_found" };
  return { status: row.Recorded ? "recorded" : "already_recorded" };
}

/** The latest view per person for the job, newest first. */
export async function readViews(connection: Connection, oid: string, jobId: number): Promise<JobView[]> {
  const rows = await executeQuery(
    connection,
    `SELECT v.UserID, u.DisplayName, MAX(v.ViewedAt) AS ViewedAt,
            CAST(MAX(CASE WHEN u.EntraOid = @Oid THEN 1 ELSE 0 END) AS BIT) AS IsYou
     FROM dbo.JobViews v
     JOIN dbo.AppUsers u ON u.UserID = v.UserID
     WHERE v.JobID = @JobID
     GROUP BY v.UserID, u.DisplayName
     ORDER BY MAX(v.ViewedAt) DESC, v.UserID`,
    [
      { name: "Oid", type: TYPES.NVarChar, value: oid },
      { name: "JobID", type: TYPES.Int, value: jobId },
    ],
  );
  return rows.map((r) => ({ userId: Number(r.UserID), name: String(r.DisplayName ?? ""), viewedAt: iso(r.ViewedAt), isYou: Boolean(r.IsYou) }));
}
