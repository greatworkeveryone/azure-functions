// Daily limits on jobs a person types in by hand. Mirrored on the frontend in
// command-centre/src/constants/jobEntryLimits.ts: change both together.
//
// Why: nobody's normal day needs this many hand-typed jobs. After a disaster the work is raised from an
// inspection marked "After an event", which is not counted and not limited.

/** The short "raise a job" form: jobs one person raised with it in the last 24 hours. */
export const RAISE_DAILY_CAP = 30;
/** The Job Board's create: hand-entered jobs (Job Board + short form) one person made in the last 24 hours. */
export const JOB_ENTRY_DAILY_LIMIT = 40;
/** From this many hand-entered jobs the Job Board form shows a quiet heads-up. */
export const JOB_ENTRY_HEADS_UP_AT = 30;

export const JOB_ENTRY_LIMIT_CODE = "job_entry_limit";
export const JOB_ENTRY_LIMIT_MESSAGE =
  "You have reached the limit of 40 jobs entered by hand in 24 hours. Jobs created from an inspection do not count.";
/** The short form's own refusal, with the same code so a screen can tell it from the hourly rate limit. */
export const RAISE_LIMIT_MESSAGE = "You have raised 30 jobs with this form in the last 24 hours, which is the most it allows.";
