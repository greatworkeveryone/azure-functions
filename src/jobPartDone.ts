// "My part is done": the person a job is assigned to tells the job's owner (the person who raised it) that their
// part is finished. It changes no status and no money; it writes one history event and one notice. Pure rules here;
// the route is functions/markMyPartDone.ts and the notice is escalation/adapters/jobPartDone.ts.

export const PART_DONE_EVENT = "part_done";
export const PART_DONE_POLICY = "job.part_done";
export const PART_DONE_SUBJECT = "job_part_done";
export const PART_DONE_NOTE_MAX = 500;
/** A second press inside this window writes and notifies nothing more. */
export const PART_DONE_WINDOW_MINUTES = 10;
export const OWNER_PHRASE = "the person who raised this job";

export interface PartDoneJob {
  assignedToUserId: number | null;
  isArchived: boolean;
  status: string | null;
}

export type PartDoneVerdict = { ok: true } | { code: "not_assignee"; ok: false; status: 403 } | { code: "job_closed"; ok: false; status: 409 };

/** Who may press it, and on which jobs. 403 is checked first so a stranger learns nothing about the job's state. */
export function partDoneVerdict(job: PartDoneJob, callerUserId: number | null): PartDoneVerdict {
  if (callerUserId === null || job.assignedToUserId === null || job.assignedToUserId !== callerUserId) return { code: "not_assignee", ok: false, status: 403 };
  if (job.isArchived || job.status === "Done") return { code: "job_closed", ok: false, status: 409 };
  return { ok: true };
}

export const partDoneEventText = (note: string | null): string => `Said their part of this job is done${note ? `: ${note}` : ""}`;

/** The optional note: trimmed, empty is none, over the cap is an error (null for "invalid"). */
export function cleanPartDoneNote(value: unknown): { note: string | null; ok: true } | { ok: false } {
  if (value === undefined || value === null) return { note: null, ok: true };
  if (typeof value !== "string") return { ok: false };
  const note = value.trim();
  return note.length > PART_DONE_NOTE_MAX ? { ok: false } : { note: note === "" ? null : note, ok: true };
}
