// The version a job edit form carries: the Jobs.LastModifiedDate it was loaded with (house rule 6).
// Every job write bumps that column, so a form opened before someone else's change is stale.
import { timestampVerdict } from "./timestampVersion";

export const JOB_STALE_CODE = "JOB_STALE";
export const JOB_STALE_MESSAGE =
  "Someone else changed this job while you were editing, so your change was not saved.";

export const jobVersionVerdict = timestampVerdict;
