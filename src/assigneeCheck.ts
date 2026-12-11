import { TYPES, type Connection } from "tedious";
import { ACTION_ROLES, rolesFor } from "./action-roles";
import { executeQuery } from "./db";

export interface AssigneeRefusal {
  code: "assignee_cannot_view_jobs" | "assignee_not_active";
  error: string;
}

const ASSIGNEE_SQL = `SELECT DisplayName, Role FROM dbo.AppUsers WHERE UserID = @UserID AND IsActive = 1 AND EntraOid IS NOT NULL`;

/** Roles that can open jobs (the viewJobs capability). A basic-role person cannot, so a job given to them is lost. */
const JOB_VIEW_ROLES: readonly string[] = rolesFor(ACTION_ROLES.viewJobs);

export function canViewJobs(role: unknown): boolean {
  return typeof role === "string" && JOB_VIEW_ROLES.includes(role.trim().toLowerCase());
}

/** A job is handed only to someone active who has signed in at least once (EntraOid set): an invitee
 *  could never see it. The frontend's useAppUsers hides the same people; this is the check that holds.
 *  They must also hold a role that can open jobs, or the job would be lost to them. */
export async function assigneeRefusal(connection: Connection, userId: number): Promise<AssigneeRefusal | null> {
  const rows = await executeQuery(connection, ASSIGNEE_SQL, [{ name: "UserID", type: TYPES.Int, value: userId }]);
  if (rows.length === 0) {
    return {
      code: "assignee_not_active",
      error: "That person can't be assigned a job: they haven't signed in to Floorplan yet, or their account is off.",
    };
  }
  if (!canViewJobs(rows[0].Role)) {
    const name = typeof rows[0].DisplayName === "string" && rows[0].DisplayName ? rows[0].DisplayName : "That person";
    return { code: "assignee_cannot_view_jobs", error: `${name} can't see jobs in Floorplan, so they can't be assigned one.` };
  }
  return null;
}
