/// <reference types="jest" />
// U3: a job raised by someone outside facilities waits for one action, Acknowledge, on the facilities person it
// went to (or, while nobody has it, on every facilities person as a team item).
import { buildStepFacts } from "../jobStepFacts";
import { resolveJobStep } from "../jobStepResolver";
import { AUTHORITY, viewerOf } from "../__tests__/fixtures/obligationsWorld";
import { jobsSource } from "./sources/jobs";

jest.mock("@azure/functions", () => ({ ...jest.requireActual("@azure/functions"), app: { http: jest.fn(), timer: jest.fn() } }));

const base = {
  ApprovedQuoteID: null, AssignedTo: "Fran Officer", AssignedToUserID: 2, AwaitingRole: "facilities", BuildingName: "Tower A", CreatedAt: new Date("2026-12-01T01:00:00Z"),
  ExpectedProgressUpdate: null, IsContract: false, IsInternal: false, JobID: 31, NeedsAck: 1, Status: "New", StatusSince: new Date("2026-12-01T01:00:00Z"), Title: "Leak",
};
const rowFor = (over: Record<string, unknown> = {}) => {
  const row = { ...base, ...over };
  const { nextAction, step } = resolveJobStep(buildStepFacts(row, { invoices: [], purchaseOrders: [], quotes: [], requested: [] } as never, AUTHORITY));
  return { ...row, NextAction: nextAction, Step: step };
};
const itemsFor = (role: string, userId: number | null, over: Record<string, unknown> = {}) =>
  jobsSource.derive([rowFor(over)] as never, { ...(viewerOf(role) as object), userId } as never, {} as never);

describe("a job raised by staff and not yet acknowledged", () => {
  it("is Acknowledge, in do, for the facilities person it went to", () => {
    const [item] = itemsFor("facilities", 2);
    expect(item).toMatchObject({ canAct: true, group: "do", id: "job:31", link: "/jobs?jobId=31", verb: "Acknowledge" });
    expect(item.team).toBeUndefined();
  });

  it("is not in the list of another facilities person, or of accounts", () => {
    expect(itemsFor("facilities", 5)).toEqual([]);
    expect(itemsFor("accounts", 6)).toEqual([]);
  });

  it("while unassigned is a team item for facilities only", () => {
    const over = { AssignedTo: null, AssignedToUserID: null };
    expect(itemsFor("facilities", 5, over)[0]).toMatchObject({ group: "do", team: true, verb: "Acknowledge" });
    expect(itemsFor("facilities_manager", 8, over)[0]).toMatchObject({ team: true, verb: "Acknowledge" });
    expect(itemsFor("accounts", 6, over)).toEqual([]);
  });

  it("is the ordinary step once acknowledged: a facilities-raised job is unchanged", () => {
    const [item] = itemsFor("facilities", 2, { NeedsAck: 0 });
    expect(item.verb).not.toBe("Acknowledge");
    expect(item.verb).toBe("Request quotes");
  });
});
