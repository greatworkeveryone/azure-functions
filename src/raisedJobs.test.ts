/// <reference types="jest" />
import { ACTION_ROLES } from "./action-roles";
import { rolesPassGate } from "./auth";
import { isFacilitiesSide, NEEDS_ACKNOWLEDGEMENT_SQL, pickOwner, raiserStage, raiserTimeline, type OwnerCandidate } from "./raisedJobs";

const person = (userId: number, over: Partial<OwnerCandidate> = {}): OwnerCandidate => ({ buildingJobs: 0, name: `P${userId}`, openJobs: 0, role: "facilities", userId, ...over });

describe("isFacilitiesSide", () => {
  it.each([["facilities"], ["facilities_manager"], ["admin"]])("%s raises jobs the way facilities always have", (role) => expect(isFacilitiesSide([role])).toBe(true));
  it.each([["accounts"], ["accounts_manager"], ["cfo"], ["director"], ["user"]])("%s is outside facilities", (role) => expect(isFacilitiesSide([role])).toBe(false));
  it("a person with any facilities-side role counts as facilities", () => expect(isFacilitiesSide(["user", "facilities"])).toBe(true));
});

describe("pickOwner", () => {
  it("the person who knows the building, most jobs there first", () => {
    expect(pickOwner([person(1, { buildingJobs: 2 }), person(2, { buildingJobs: 7 }), person(3, { role: "facilities_manager" })], new Set())?.userId).toBe(2);
  });
  it("falls back to a facilities manager with the lightest load when nobody knows the building", () => {
    expect(pickOwner([person(1), person(2, { openJobs: 9, role: "facilities_manager" }), person(3, { openJobs: 2, role: "facilities_manager" })], new Set())?.userId).toBe(3);
  });
  it("never picks someone on leave", () => {
    expect(pickOwner([person(1, { buildingJobs: 5 }), person(2, { role: "facilities_manager" })], new Set([1]))?.userId).toBe(2);
  });
  it("is null when nobody can take it, so the job stays a facilities team item", () => {
    expect(pickOwner([person(1)], new Set())).toBeNull();
    expect(pickOwner([], new Set())).toBeNull();
  });
});

describe("raiserStage", () => {
  it.each([
    [{ acknowledgedAt: null, status: "New" }, "waiting"],
    [{ acknowledgedAt: new Date(), status: "New" }, "acknowledged"],
    [{ acknowledgedAt: null, status: "Quote" }, "in_progress"],
    [{ acknowledgedAt: null, status: "Awaiting Approval" }, "in_progress"],
    [{ acknowledgedAt: null, status: "Work" }, "in_progress"],
    [{ acknowledgedAt: null, status: "Tenant" }, "on_hold"],
    [{ acknowledgedAt: null, status: "Done" }, "done"],
  ])("%j reads %s", (job, stage) => expect(raiserStage(job)).toBe(stage));
});

describe("raiserTimeline", () => {
  const at = (n: number) => new Date(`2026-12-0${n}T01:00:00Z`);
  it("is built from fixed sentences and never carries event text or amounts", () => {
    const steps = raiserTimeline({ at: at(1), by: "Una" }, [
      { CreatedAt: at(2), CreatedBy: "Fran", EventType: "acknowledged", NewStatus: null, Text: "Acknowledged. Quote $4,000 pending" },
      { CreatedAt: at(3), CreatedBy: "Fran", EventType: "status_change", NewStatus: "Quote", Text: "Asked three contractors" },
      { CreatedAt: at(4), CreatedBy: "Fran", EventType: "status_change", NewStatus: "Work", Text: "PO 77 raised for $4,000" },
      { CreatedAt: at(5), CreatedBy: "Fran", EventType: "status_change", NewStatus: "Done", Text: "Invoice paid" },
    ]);
    expect(steps.map((s) => s.label)).toEqual(["Raised", "Acknowledged", "Work started", "Done"]);
    expect(JSON.stringify(steps)).not.toMatch(/\$|PO 77|contractors|Invoice/);
  });
  it("shows the first acknowledgement only", () => {
    const steps = raiserTimeline({ at: at(1), by: "Una" }, [
      { CreatedAt: at(2), CreatedBy: "Fran", EventType: "acknowledged", NewStatus: null },
      { CreatedAt: at(3), CreatedBy: "Fran", EventType: "acknowledged", NewStatus: null },
    ]);
    expect(steps.filter((s) => s.label === "Acknowledged")).toHaveLength(1);
  });
});

describe("needsAcknowledgementSql", () => {
  it("is New, not acknowledged, and marked as raised by staff", () => {
    const sql = NEEDS_ACKNOWLEDGEMENT_SQL;
    expect(sql).toMatch(/j\.Status = N'New'/);
    expect(sql).toMatch(/j\.AcknowledgedAt IS NULL/);
    expect(sql).toMatch(/EventType = N'raised_by_staff'/);
  });
});

describe("the baseline role that raises jobs", () => {
  const baseline = ["user"];
  it("can raise and read its own jobs", () => {
    expect(rolesPassGate(baseline, ACTION_ROLES.raiseJob.gate)).toBe(true);
    // markMyPartDone (16 Dec) is here because any member of staff can be given a job. Its handler lets
    // only the person the job is assigned to through, and writes a note and one notice: no read of the
    // job, no status, no money. Adding a route to this list is a widening: review it as one.
    expect(ACTION_ROLES.raiseJob.routes).toEqual(["raiseJob", "getMyJobs", "getMyJob", "getMyStaffReports", "replyToJobQuestion", "markMyPartDone"]);
  });

  it("still cannot read, edit or archive any job, or touch a quote, purchase order, invoice or payment", () => {
    const money = ["viewJobs", "editJobs", "archiveAnyJob", "createQuote", "manageQuotes", "approveQuote", "createPurchaseOrder", "managePurchaseOrders", "sendPurchaseOrder", "createInvoice", "viewInvoices", "approveInvoice", "recordPayment", "viewPayments", "viewJobDecisionHistory"] as const;
    for (const capability of money) expect({ capability, passes: rolesPassGate(baseline, ACTION_ROLES[capability].gate) }).toEqual({ capability, passes: false });
  });
});
