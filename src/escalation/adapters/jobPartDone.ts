// The job_part_done adapter: the notice that the person a job is assigned to has finished their part (markMyPartDone).
// The subject id is the JobID. It goes to the job's owner alone (policy job.part_done, migration 228, never moves up)
// and ends on its own once the job is done or archived.

import { TYPES } from "tedious";
import { executeQuery } from "../../db";
import { PART_DONE_SUBJECT } from "../../jobPartDone";
import type { EscalationAdapter } from "./registry";

const SQL = `SELECT JobID, Title, Status, IsArchived, BuildingID FROM dbo.Jobs WHERE JobID = @Id`;

async function load(connection: Parameters<EscalationAdapter["loadSummary"]>[0], subjectId: string) {
  const id = /^\d{1,10}$/.test(subjectId) ? Number(subjectId) : Number.NaN;
  if (!Number.isInteger(id) || id <= 0) return null;
  return (await executeQuery(connection, SQL, [{ name: "Id", type: TYPES.Int, value: id }]))[0] ?? null;
}

export const jobPartDoneAdapter: EscalationAdapter = {
  subjectType: PART_DONE_SUBJECT,

  deepLink: (subjectId) => `/jobs?jobId=${encodeURIComponent(subjectId)}`,

  async isConditionActive(connection, ref) {
    const row = await load(connection, ref.subjectId);
    return row !== null && !row.IsArchived && row.Status !== "Done";
  },

  ledgerScope: (escalation) => {
    const jobId = Number(escalation.subjectId);
    return { jobId: Number.isInteger(jobId) ? jobId : null };
  },

  async loadSummary(connection, subjectId) {
    const row = await load(connection, subjectId);
    if (!row) return null;
    const title = typeof row.Title === "string" && row.Title.trim() !== "" ? row.Title.trim() : null;
    return {
      buildingId: typeof row.BuildingID === "number" ? row.BuildingID : null,
      context: { jobId: Number(row.JobID), title },
      summary: [`Job #${row.JobID}`, title].filter(Boolean).join(" · ").slice(0, 160),
    };
  },

  visibleTo: () => true,

  withdrawable: () => false,
};
