// Jobs from anyone (STAGING-NOTES U3). A job raised by someone outside facilities carries a
// 'raised_by_staff' history entry. "Needs acknowledging" is derived from it, never stored:
// the job is New, nobody has acknowledged it yet (Jobs.AcknowledgedAt, the escalation clock's own
// mark) and the entry exists. The entry is not in CLIENT_EVENT_TYPES (jobEventRules.ts), so a
// client cannot forge it.
//
// Who gets it: Floorplan has no per-building allocation table, so "the facilities person for the
// building" is the one who already looks after jobs there (most jobs on that building), then a
// facilities manager, never someone on approved leave today. Nobody left: the job stays
// unassigned, which the obligations model already shows to everyone in facilities as a team item.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "./db";
import { AppRole } from "./auth";

export const RAISED_BY_STAFF_EVENT = "raised_by_staff";
/** Facilities' question to the person who raised the job; the only note the raiser reads. */
export const INFO_REQUESTED_EVENT = "info_requested";
/** The raiser's answer, written as them. Neither type is in CLIENT_EVENT_TYPES: only their own routes write them. */
export const RAISER_REPLY_EVENT = "raiser_reply";
export const QUESTION_MAX = 1000;
export const REPLY_MAX = 2000;

/** Roles whose own job creation is left exactly as it was: facilities, and admin (IT oversight). */
const FACILITIES_SIDE: readonly string[] = [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ADMIN];

/** True when someone with these roles raises jobs the way facilities always have. */
export function isFacilitiesSide(roles: readonly string[]): boolean {
  return roles.some((role) => FACILITIES_SIDE.includes(role));
}

/** SQL fragment over a Jobs row aliased `j`: the job needs acknowledging. */
export const NEEDS_ACKNOWLEDGEMENT_SQL = `(j.Status = N'New' AND j.AcknowledgedAt IS NULL AND j.IsArchived = 0
    AND EXISTS (SELECT 1 FROM dbo.JobEvents rs WHERE rs.JobID = j.JobID AND rs.EventType = N'raised_by_staff'))`;

export interface OwnerCandidate {
  name: string;
  openJobs: number;
  role: string;
  /** Jobs this person has had on this building. */
  buildingJobs: number;
  userId: number;
}

/** Pure choice: familiar with the building first (most jobs there), else a manager with the lightest load. */
export function pickOwner(candidates: readonly OwnerCandidate[], onLeave: ReadonlySet<number>): OwnerCandidate | null {
  const here = candidates.filter((c) => !onLeave.has(c.userId));
  const familiar = here.filter((c) => c.buildingJobs > 0).sort((a, b) => b.buildingJobs - a.buildingJobs || a.openJobs - b.openJobs || a.userId - b.userId);
  if (familiar[0]) return familiar[0];
  const managers = here.filter((c) => c.role === AppRole.FACILITIES_APPROVAL).sort((a, b) => a.openJobs - b.openJobs || a.userId - b.userId);
  return managers[0] ?? null;
}

const CANDIDATES_SQL = `SELECT u.UserID, u.DisplayName, u.Role,
       (SELECT COUNT(*) FROM dbo.Jobs j WHERE j.AssignedToUserID = u.UserID AND j.IsArchived = 0 AND j.Status <> N'Done') AS OpenJobs,
       (SELECT COUNT(*) FROM dbo.Jobs j WHERE j.AssignedToUserID = u.UserID AND j.BuildingID = @BuildingID AND j.IsArchived = 0 AND j.IsTest = 0) AS BuildingJobs
  FROM dbo.AppUsers u
 WHERE u.IsActive = 1 AND u.EntraOid IS NOT NULL AND u.Role IN (N'facilities', N'facilities_manager')`;

const ON_LEAVE_SQL = `SELECT DISTINCT UserId FROM dbo.LeaveRequests WHERE Status = 'approved' AND @Today BETWEEN StartDate AND EndDate`;

/** The facilities person a new job on this building goes to, or null when nobody can take it. `today` is the Darwin date. */
export async function resolveFacilitiesOwner(connection: Connection, buildingId: number, today: string): Promise<{ name: string; userId: number } | null> {
  const rows = await executeQuery(connection, CANDIDATES_SQL, [{ name: "BuildingID", type: TYPES.Int, value: buildingId }]);
  const leave = await executeQuery(connection, ON_LEAVE_SQL, [{ name: "Today", type: TYPES.Date, value: new Date(`${today}T00:00:00Z`) }]);
  const picked = pickOwner(
    rows.map((row) => ({
      buildingJobs: Number(row.BuildingJobs ?? 0),
      name: String(row.DisplayName),
      openJobs: Number(row.OpenJobs ?? 0),
      role: String(row.Role ?? ""),
      userId: Number(row.UserID),
    })),
    new Set(leave.map((row) => Number(row.UserId))),
  );
  return picked ? { name: picked.name, userId: picked.userId } : null;
}

/** The history entry that marks a job as raised by someone outside facilities, written in the job's own transaction. */
export async function insertRaisedEvent(connection: Connection, input: { assigneeName: string | null; jobId: number; raisedBy: string }): Promise<void> {
  const text = input.assigneeName
    ? `Raised by ${input.raisedBy}. Waiting for ${input.assigneeName} to acknowledge it.`
    : `Raised by ${input.raisedBy}. Waiting for facilities to acknowledge it.`;
  await executeQuery(
    connection,
    `INSERT INTO dbo.JobEvents (JobID, CreatedBy, [Text], EventType) VALUES (@JobID, @CreatedBy, @Text, @EventType)`,
    [
      { name: "JobID", type: TYPES.Int, value: input.jobId },
      { name: "CreatedBy", type: TYPES.NVarChar, value: input.raisedBy },
      { name: "Text", type: TYPES.NVarChar, value: text },
      { name: "EventType", type: TYPES.NVarChar, value: RAISED_BY_STAFF_EVENT },
    ],
  );
}

// ── What the person who raised a job may see ────────────────────────────────

export type RaiserStage = "acknowledged" | "done" | "more_info" | "on_hold" | "in_progress" | "waiting";

export const RAISER_STAGE_LABEL: Readonly<Record<RaiserStage, string>> = {
  acknowledged: "Acknowledged",
  done: "Done",
  more_info: "More information needed",
  in_progress: "In progress",
  on_hold: "On hold",
  waiting: "Waiting for facilities to acknowledge",
};

/** Progress in the raiser's words. Money steps (quote, approval, purchase order) all read as "In progress". */
export function raiserStage(job: { acknowledgedAt: unknown; needsInfo?: unknown; status: unknown }): RaiserStage {
  if (job.status === "Done") return "done";
  if (job.needsInfo) return "more_info";
  if (job.status === "Tenant") return "on_hold";
  if (job.status === "Quote" || job.status === "Awaiting Approval" || job.status === "Work") return "in_progress";
  return job.acknowledgedAt ? "acknowledged" : "waiting";
}

export interface RaiserStep {
  at: string;
  by: string | null;
  label: string;
}

const iso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : typeof value === "string" ? value : null);

/**
 * The raiser's timeline, from fixed sentences. No event text is passed through: facilities' notes and
 * anything with an amount in it stay on the job. `events` are rows of (EventType, NewStatus, CreatedAt, CreatedBy).
 */
export function raiserTimeline(created: { at: unknown; by: unknown }, events: ReadonlyArray<Record<string, unknown>>): RaiserStep[] {
  const steps: RaiserStep[] = [{ at: iso(created.at) ?? "", by: (created.by as string | null) ?? null, label: "Raised" }];
  let acknowledged = false;
  let started = false;
  for (const event of events) {
    const at = iso(event.CreatedAt);
    if (!at) continue;
    const by = (event.CreatedBy as string | null) ?? null;
    if (event.EventType === "acknowledged" && !acknowledged) {
      acknowledged = true;
      steps.push({ at, by, label: "Acknowledged" });
    } else if (event.NewStatus === "Done") {
      steps.push({ at, by, label: "Done" });
    } else if (event.NewStatus === "Tenant") {
      steps.push({ at, by, label: "Put on hold" });
    } else if ((event.NewStatus === "Quote" || event.NewStatus === "Awaiting Approval" || event.NewStatus === "Work") && !started) {
      started = true;
      steps.push({ at, by, label: "Work started" });
    }
  }
  return steps;
}

/** SQL fragment over a Jobs row aliased `j`: a question to the raiser is newer than their last reply. */
export const NEEDS_INFO_SQL = `CASE WHEN EXISTS (SELECT 1 FROM dbo.JobEvents q WHERE q.JobID = j.JobID AND q.EventType = N'info_requested'
    AND q.JobEventID > ISNULL((SELECT MAX(r.JobEventID) FROM dbo.JobEvents r WHERE r.JobID = j.JobID AND r.EventType = N'raiser_reply'), 0)) THEN 1 ELSE 0 END`;

export interface RaiserNote {
  at: string;
  by: string | null;
  from: "facilities" | "you";
  id: number;
  text: string;
}

/** The questions and replies, oldest first. Only the two note types are ever selected, so no other note can reach here. */
export function raiserNotes(events: ReadonlyArray<Record<string, unknown>>): RaiserNote[] {
  return events.flatMap((event) => {
    const at = iso(event.CreatedAt);
    const type = event.EventType;
    if (!at || (type !== INFO_REQUESTED_EVENT && type !== RAISER_REPLY_EVENT)) return [];
    return [{ at, by: (event.CreatedBy as string | null) ?? null, from: type === RAISER_REPLY_EVENT ? "you" : "facilities", id: Number(event.JobEventID), text: String(event.Text ?? "") }];
  });
}
