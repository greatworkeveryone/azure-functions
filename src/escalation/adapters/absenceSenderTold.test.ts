/// <reference types="jest" />
import { absenceSenderToldAdapter } from "./absenceSenderTold";

jest.mock("../../db", () => ({ executeQuery: jest.fn() }));
const db = jest.requireMock("../../db") as { executeQuery: jest.Mock };
const conn = {} as never;

describe("the absence_sender_told adapter", () => {
  beforeEach(() => db.executeQuery.mockReset());

  it("says who is away, until when, what of the sender's went where", async () => {
    db.executeQuery.mockResolvedValue([{ FromName: "Dee Director", ItemLabel: "Decision: pay the invoice?", ItemType: "decision_request", ReturnDate: "2026-11-02", ToName: "Max Manager" }]);
    const summary = await absenceSenderToldAdapter.loadSummary(conn, "901");
    expect(summary?.summary).toBe("Dee Director is away until 02/11/2026. Your Decision: pay the invoice? went to Max Manager instead.");
  });

  it("names the next person up when the move was pushed up a ladder, and has nothing for a missing row", async () => {
    db.executeQuery.mockResolvedValueOnce([{ FromName: "Dee", ItemLabel: "x", ItemType: "escalation", ReturnDate: null, ToName: null }]);
    expect((await absenceSenderToldAdapter.loadSummary(conn, "901"))?.summary).toBe("Dee is away. Your x went to the next person up instead.");
    db.executeQuery.mockResolvedValueOnce([]);
    expect(await absenceSenderToldAdapter.loadSummary(conn, "901")).toBeNull();
    expect(await absenceSenderToldAdapter.loadSummary(conn, "x")).toBeNull();
  });

  it("is true while the ledger row exists", async () => {
    db.executeQuery.mockResolvedValue([{ Found: 1 }]);
    expect(await absenceSenderToldAdapter.isConditionActive(conn, { policyKey: "cover.sender_told", subjectId: "901", subjectType: "absence_sender_told" }, new Date())).toBe(true);
  });
});
