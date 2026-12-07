import { auditActionLabel, auditLabelRows } from "./auditActionLabels";
describe("auditActionLabel", () => {
  it.each([
    ["quote.approve", "Quote approved"],
    ["job.reopen", "Job reopened"],
    ["job.status_recomputed", "Job status recalculated"],
    ["job.defects_override", "Defects period overridden"],
    ["service_schedule.mark_serviced", "Service marked done"],
    ["service_schedule.skip_due", "Service skipped"],
    ["key.checked_out", "Key checked out"],
    ["inspection.point_removed", "Inspection point removed"],
    ["purchase_order.create", "Purchase order created"],
  ])("%s reads %s", (code, label) => expect(auditActionLabel(code)).toBe(label));
  it("hands the same table to the search query", () => {
    const rows = auditLabelRows();
    expect(JSON.parse(rows.labels)).toContainEqual({ code: "job.status_recomputed", label: "Job status recalculated" });
    expect(JSON.parse(rows.verbs)).toContainEqual({ code: "approve", display: "approved" });
  });
});
