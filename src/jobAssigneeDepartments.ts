// Which department a person belongs to, from their role, and which department a job's kind belongs to.
// One helper, mirrored by the frontend's src/constants/jobDepartments.ts: change both together.
//
//   Facilities   facilities, facilities_manager
//   Accounts     accounts, accounts_manager, cfo
//   Management   director, admin
//   Other        anyone with only the basic role
//
// Assigning a job outside its own department never changes the job's kind or department (JA decision 6): it only
// shows a quiet "Assigned outside <department>" note.

import { AppRole } from "./auth";
import { ADMIN_KIND, jobKindOf } from "./jobKinds";

export const JOB_DEPARTMENTS = ["Facilities", "Accounts", "Management", "Other"] as const;
export type JobDepartment = (typeof JOB_DEPARTMENTS)[number];

const BY_ROLE: Readonly<Record<string, JobDepartment>> = {
  [AppRole.ACCOUNTS]: "Accounts",
  [AppRole.ACCOUNTS_APPROVAL]: "Accounts",
  [AppRole.ADMIN]: "Management",
  [AppRole.CFO]: "Accounts",
  [AppRole.DIRECTOR]: "Management",
  [AppRole.FACILITIES]: "Facilities",
  [AppRole.FACILITIES_APPROVAL]: "Facilities",
};

export function departmentOfRole(role: unknown): JobDepartment {
  return typeof role === "string" ? (BY_ROLE[role.trim().toLowerCase()] ?? "Other") : "Other";
}

/** The departments a kind of job belongs to: facilities and maintenance to Facilities, Admin / Accounts to Accounts and Management. */
export function departmentsOfKind(kind: unknown): readonly JobDepartment[] {
  return jobKindOf(kind) === ADMIN_KIND ? ["Accounts", "Management"] : ["Facilities"];
}

/** The one name a job's department goes by in "Assigned outside ...". */
export function departmentLabelOfKind(kind: unknown): string {
  return departmentsOfKind(kind).join(" and ");
}

/** True when the assignee sits outside the department the job's kind belongs to. */
export function isAssignedOutside(kind: unknown, assigneeRole: unknown): boolean {
  return !departmentsOfKind(kind).includes(departmentOfRole(assigneeRole));
}
