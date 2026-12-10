/// <reference types="jest" />
import type { CoverActionRow } from "./coverActionStore";
import { handoverSummaryFor, handoverSummaryOn, loadJobChanges, visitBaseline } from "./handbackChanges";

jest.mock("../db", () => ({ executeQuery: jest.fn() }));
jest.mock("../ai", () => ({ runAi: jest.fn() }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn() } }));
const db = jest.requireMock("../db") as { executeQuery: jest.Mock };
const ai = jest.requireMock("../ai") as { runAi: jest.Mock };
const conn = {} as never;
const caller = { name: "Fay Facilities", roles: ["facilities"], userId: 1 };
const NOW = new Date("2026-10-28T02:00:00Z");
const row = { coverActionId: 100, createdAt: new Date("2026-10-27T01:00:00Z"), itemId: "12", itemLabel: "Job #12", itemType: "job" } as CoverActionRow;
const sqlOf = (index: number): string => String(db.executeQuery.mock.calls[index][1]);

beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.AI_ENABLED;
  delete process.env.AI_PURPOSES_ENABLED;
});

describe("visitBaseline", () => {
  it("is null and starts a visit the first time they look", async () => {
    db.executeQuery.mockResolvedValueOnce([]);
    expect(await visitBaseline(conn, 1, NOW)).toBeNull();
    expect(sqlOf(1)).toContain("INSERT dbo.CoverHandbackViews");
  });

  it("keeps the same baseline for the rest of a visit, so a refresh does not clear what is new", async () => {
    const baseline = new Date("2026-10-20T00:00:00Z");
    db.executeQuery.mockResolvedValueOnce([{ BaselineAt: baseline, ViewedAt: new Date("2026-10-28T00:00:00Z") }]);
    expect(await visitBaseline(conn, 1, NOW)).toBe(baseline);
    expect(db.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("measures a later visit from the last look, and moves the marks on", async () => {
    const viewed = new Date("2026-10-20T00:00:00Z");
    db.executeQuery.mockResolvedValueOnce([{ BaselineAt: null, ViewedAt: viewed }]);
    expect(await visitBaseline(conn, 1, NOW)).toBe(viewed);
    expect(sqlOf(1)).toContain("UPDATE dbo.CoverHandbackViews SET BaselineAt = ViewedAt, ViewedAt = @Now WHERE UserId = @UserId");
  });
});

describe("loadJobChanges", () => {
  it("reads the job's history after the move, without the system's own lines, and asks only for the person's own items", async () => {
    db.executeQuery.mockResolvedValueOnce([
      { CreatedAt: new Date("2026-10-26T00:00:00Z"), CreatedBy: "Fay", JobID: 12, Text: "before the move" },
      { CreatedAt: new Date("2026-10-28T00:00:00Z"), CreatedBy: "Max Manager", JobID: 12, Text: "Plumber booked" },
      { CreatedAt: new Date("2026-10-28T00:00:00Z"), CreatedBy: "Max Manager", JobID: 99, Text: "someone else's job" },
    ]);
    const result = await loadJobChanges(conn, [row, { ...row, coverActionId: 101, itemId: "13", itemType: "email" } as CoverActionRow]);
    expect(result.get(100)).toEqual([{ kind: "update" as const, at: "2026-10-28T00:00:00.000Z", by: "Max Manager", text: "Plumber booked" }]);
    expect(result.has(101)).toBe(false);
    expect(sqlOf(0)).toContain("CreatedBy <> @System");
    expect(JSON.parse(String(db.executeQuery.mock.calls[0][2][0].value))).toEqual([12]);
  });

  it("reads nothing when no job moved", async () => {
    await loadJobChanges(conn, [{ ...row, itemType: "email" } as CoverActionRow]);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });
});

describe("the AI handover note", () => {
  const changes = [{ kind: "update" as const, at: "2026-10-28T00:00:00.000Z", by: "Max", text: "Plumber booked" }];

  it("is off by default and when only AI is on: nothing is called", async () => {
    expect(handoverSummaryOn({})).toBe(false);
    expect(handoverSummaryOn({ AI_ENABLED: "true" })).toBe(false);
    expect(await handoverSummaryFor(caller, row, "Job #12", changes)).toBeNull();
    expect(ai.runAi).not.toHaveBeenCalled();
  });

  it("calls the purpose with the history as quoted data when the purpose is listed, and returns its text", async () => {
    process.env.AI_ENABLED = "true";
    process.env.AI_PURPOSES_ENABLED = "handover_summary";
    ai.runAi.mockResolvedValue({ meta: {}, ok: true, output: "The plumber was booked." });
    expect(await handoverSummaryFor(caller, { ...row, coverActionId: 201 } as CoverActionRow, "Job #12", changes)).toBe("The plumber was booked.");
    expect(ai.runAi).toHaveBeenCalledWith(expect.objectContaining({ purpose: "handover_summary", recordId: "12", input: expect.stringContaining('"Plumber booked"') }));
  });

  it("gives null, not an error, when the call is refused or throws", async () => {
    process.env.AI_ENABLED = "true";
    process.env.AI_PURPOSES_ENABLED = "handover_summary";
    ai.runAi.mockResolvedValueOnce({ meta: {}, ok: false, refusal: { code: "timeout", message: "x" } });
    expect(await handoverSummaryFor(caller, { ...row, coverActionId: 202 } as CoverActionRow, "Job #12", changes)).toBeNull();
    ai.runAi.mockRejectedValueOnce(new Error("down"));
    expect(await handoverSummaryFor(caller, { ...row, coverActionId: 203 } as CoverActionRow, "Job #12", changes)).toBeNull();
  });

  it("does nothing for an item with no history", async () => {
    process.env.AI_ENABLED = "true";
    process.env.AI_PURPOSES_ENABLED = "handover_summary";
    expect(await handoverSummaryFor(caller, row, "Job #12", [])).toBeNull();
    expect(ai.runAi).not.toHaveBeenCalled();
  });
});
