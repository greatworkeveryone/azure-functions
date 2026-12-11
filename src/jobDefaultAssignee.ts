// Every new job has an owner (package JA). resolveDefaultAssignee is the one place that decides who a job goes to
// when nobody was named; every path that inserts into dbo.Jobs calls it:
//
//   facilities    the building's allocated facilities person (resolveFacilitiesOwner: skips people on leave), then the
//                 named person set in Admin > Job defaults, then a facilities manager
//   maintenance   the named person; optionally the building's allocated person first (a choice on the setting), then a
//                 facilities manager
//   admin         the named person, then a facilities manager (resolveFacilitiesOwner's own last resort)
//
// A nobody result is not an error: the job is saved unassigned and noDefaultEvent writes the sentence that makes it
// visible. Absence of the settings table (migration 222 not yet applied) reads as "no named person".

import { TYPES, type Connection } from "tedious";
import { canViewJobs } from "./assigneeCheck";
import { coverForSend } from "./absenceCover/sendCover";
import { executeQuery } from "./db";
import { departmentLabelOfKind, isAssignedOutside } from "./jobAssigneeDepartments";
import { ADMIN_KIND, JOB_KINDS, jobKindOf, type JobKind } from "./jobKinds";
import { resolveFacilitiesOwner } from "./raisedJobs";

export type DefaultSource = "allocation" | "fallback" | "named";
export interface DefaultAssignee {
  name: string;
  source: DefaultSource;
  userId: number;
}

export interface JobDefaultSetting {
  assigneeUserId: number | null;
  kind: JobKind;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
  useBuildingAllocation: boolean;
}

/** Facilities jobs always try the building's person first; maintenance does when the setting says so; Admin / Accounts never. */
const ALLOCATION_BY_DEFAULT: Readonly<Record<JobKind, boolean>> = { admin: false, facilities: true, maintenance: false };

export const emptySetting = (kind: JobKind): JobDefaultSetting => ({ assigneeUserId: null, kind, revision: 0, updatedAt: null, updatedBy: null, useBuildingAllocation: ALLOCATION_BY_DEFAULT[kind] });

const SETTINGS_SQL = `IF OBJECT_ID(N'dbo.JobDefaultAssignees', N'U') IS NOT NULL
  SELECT Kind, AssigneeUserId, UseBuildingAllocation, Revision, UpdatedAt, UpdatedBy FROM dbo.JobDefaultAssignees`;

/** The stored setting for every kind (a kind with no row reads as its defaults, revision 0). */
export async function loadJobDefaults(connection: Connection): Promise<JobDefaultSetting[]> {
  let rows: Record<string, unknown>[] = [];
  try {
    rows = await executeQuery(connection, SETTINGS_SQL);
  } catch {
    rows = [];
  }
  return JOB_KINDS.map((kind) => {
    const row = rows.find((r) => String(r.Kind).trim() === kind);
    if (!row) return emptySetting(kind);
    return {
      assigneeUserId: row.AssigneeUserId == null ? null : Number(row.AssigneeUserId),
      kind,
      revision: Number(row.Revision ?? 0),
      updatedAt: row.UpdatedAt instanceof Date ? row.UpdatedAt.toISOString() : null,
      updatedBy: typeof row.UpdatedBy === "string" ? row.UpdatedBy : null,
      useBuildingAllocation: kind === "facilities" ? true : kind === ADMIN_KIND ? false : Boolean(row.UseBuildingAllocation),
    };
  });
}

const ACTIVE_PERSON_SQL = `SELECT DisplayName, Role FROM dbo.AppUsers WHERE UserID = @UserID AND IsActive = 1 AND EntraOid IS NOT NULL`;

export async function resolveDefaultAssignee(
  connection: Connection,
  input: { buildingId: number | null | undefined; kind: unknown; today: string },
): Promise<DefaultAssignee | null> {
  const kind = jobKindOf(input.kind) as JobKind;
  const setting = (await loadJobDefaults(connection)).find((s) => s.kind === kind) ?? emptySetting("facilities");
  const buildingId = typeof input.buildingId === "number" ? input.buildingId : null;
  if (setting.useBuildingAllocation && buildingId !== null) {
    const owner = await resolveFacilitiesOwner(connection, buildingId, input.today);
    if (owner) return { ...owner, source: "allocation" };
  }
  if (setting.assigneeUserId !== null) {
    const rows = await executeQuery(connection, ACTIVE_PERSON_SQL, [{ name: "UserID", type: TYPES.Int, value: setting.assigneeUserId }]);
    // Skipped like someone on leave when they have lost the role that lets them open jobs: the next rule applies.
    if (rows[0] && canViewJobs(rows[0].Role)) return { name: String(rows[0].DisplayName), source: "named", userId: setting.assigneeUserId };
  }
  const manager = await resolveFacilitiesOwner(connection, 0, input.today);
  return manager ? { ...manager, source: "fallback" } : null;
}

/** The default, handed on to their cover when they are away (the same rule as assigning by hand). */
export async function resolveDefaultAssigneeCovered(
  connection: Connection,
  input: { buildingId: number | null | undefined; kind: unknown; today: string },
): Promise<DefaultAssignee | null> {
  const owner = await resolveDefaultAssignee(connection, input);
  if (!owner) return null;
  const plan = await coverForSend(connection, [owner.userId], { capability: "editJobs", senderUserId: null, type: "job" });
  const redirect = plan.redirects[0];
  return redirect && redirect.toUserId !== null && redirect.toName !== null ? { name: redirect.toName, source: owner.source, userId: redirect.toUserId } : owner;
}

export const NO_DEFAULT_EVENT = "no_default_assignee";

/** The history line for a job that had to be saved with nobody on it. Runs inside the job's transaction. */
export async function recordNoDefaultAssignee(connection: Connection, jobId: number, kind: unknown, by: string): Promise<void> {
  await executeQuery(connection, `INSERT INTO dbo.JobEvents (JobID, CreatedBy, [Text], EventType) VALUES (@JobID, @CreatedBy, @Text, @EventType)`, [
    { name: "JobID", type: TYPES.Int, value: jobId },
    { name: "CreatedBy", type: TYPES.NVarChar, value: by },
    { name: "Text", type: TYPES.NVarChar, value: `No default assignee is set for ${jobKindOf(kind)} jobs` },
    { name: "EventType", type: TYPES.NVarChar, value: NO_DEFAULT_EVENT },
  ]);
}

const ROLE_SQL = `SELECT Role FROM dbo.AppUsers WHERE UserID = @UserID`;

/** The history line for a job handed to someone outside its department (a note only: the kind and department stay). */
export async function recordAssignedOutside(connection: Connection, jobId: number, kind: unknown, assigneeUserId: number, by: string): Promise<void> {
  const rows = await executeQuery(connection, ROLE_SQL, [{ name: "UserID", type: TYPES.Int, value: assigneeUserId }]);
  if (typeof rows[0]?.Role !== "string" || !isAssignedOutside(kind, rows[0].Role)) return;
  await executeQuery(connection, `INSERT INTO dbo.JobEvents (JobID, CreatedBy, [Text], EventType) VALUES (@JobID, @CreatedBy, @Text, @EventType)`, [
    { name: "JobID", type: TYPES.Int, value: jobId },
    { name: "CreatedBy", type: TYPES.NVarChar, value: by },
    { name: "Text", type: TYPES.NVarChar, value: `Assigned outside ${departmentLabelOfKind(kind)}` },
    { name: "EventType", type: TYPES.NVarChar, value: "assigned_outside" },
  ]);
}
