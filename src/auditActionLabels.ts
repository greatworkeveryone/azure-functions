// The words the audit log screen shows for each action code, so that a search for "approved" or
// "Job reopened" finds what the person reads. MIRRORED on the frontend in
// command-centre/src/components/audit/auditLabels.ts (VERBS, ACTION_LABELS and the generic rule);
// change both together. The search below maps typed words to action codes with this table.

export const AUDIT_VERBS: Readonly<Record<string, string>> = {
  acknowledge: "acknowledged",
  approve: "approved",
  archive: "archived",
  create: "created",
  decline: "declined",
  deny: "denied",
  detach: "detached",
  raise: "raised",
  reject: "rejected",
  reopen: "reopened",
  resolve: "resolved",
  restore: "restored",
  revise: "revised",
  supersede: "superseded",
  update: "updated",
  withdraw: "withdrawn",
};

/** Whole-sentence labels for actions the generic rule would read badly. */
export const AUDIT_ACTION_LABELS: Readonly<Record<string, string>> = {
  "building.details_changed": "Building details changed",
  "contractor.coverage_changed": "Contractor coverage changed",
  "job.defects_override": "Defects period overridden",
  "job.status_recomputed": "Job status recalculated",
  "key.checked_out": "Key checked out",
  "maintenance.coverage_changed": "Maintenance coverage changed",
  "procedure.authority_changed": "Procedure authority changed",
  "service_schedule.mark_serviced": "Service marked done",
  "service_schedule.skip_due": "Service skipped",
  "tenancy.letter_copied": "Letter copied",
  "tenancy.letter_printed": "Letter printed",
};

const words = (text: string) => text.replaceAll("_", " ").trim();
const sentence = (text: string) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);

/** "quote.approve" becomes "Quote approved"; the same rule the screen uses. */
export function auditActionLabel(action: string): string {
  const explicit = AUDIT_ACTION_LABELS[action];
  if (explicit) return explicit;
  const parts = action.split("."),
    last = parts.pop() ?? "",
    verb = AUDIT_VERBS[last] ?? words(last);
  return sentence([...parts.map(words), verb].filter(Boolean).join(" "));
}

/** The label table as JSON rows for the search query, which labels every row with the same rule in SQL. */
export const auditLabelRows = () => ({
  labels: JSON.stringify(Object.entries(AUDIT_ACTION_LABELS).map(([code, label]) => ({ code, label }))),
  verbs: JSON.stringify(Object.entries(AUDIT_VERBS).map(([code, display]) => ({ code, display }))),
});
