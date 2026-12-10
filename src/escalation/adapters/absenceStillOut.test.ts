/// <reference types="jest" />
import { absenceStillOutAdapter, ABSENCE_STILL_OUT_SUBJECT } from "./absenceStillOut";

jest.mock("../../db", () => ({ executeQuery: jest.fn() }));
const db = jest.requireMock("../../db") as { executeQuery: jest.Mock };
const conn = {} as never;

describe("the absence_still_out adapter", () => {
  beforeEach(() => db.executeQuery.mockReset());

  it("names the subject and links to the covering screen", () => {
    expect(absenceStillOutAdapter.subjectType).toBe(ABSENCE_STILL_OUT_SUBJECT);
    expect(absenceStillOutAdapter.deepLink("4")).toBe("/covering");
  });

  it("describes the notice in plain words, with the day the leave ended and no sign-in date", async () => {
    db.executeQuery.mockResolvedValue([{ DisplayName: "Fay Facilities", LeaveEndDate: "2026-10-23", UserId: 1 }]);
    const summary = await absenceStillOutAdapter.loadSummary(conn, "41");
    expect(summary?.summary).toBe("Fay is not back yet: their leave ended Friday 23 October and they have not signed in since. Their cover is still receiving their work. Check they are back, or extend their leave.");
    expect(summary?.context).toEqual({ leaveEndDate: "2026-10-23", userId: 1 });
  });

  it("has no summary for a notice that is not there or an id that is not a number", async () => {
    db.executeQuery.mockResolvedValue([]);
    expect(await absenceStillOutAdapter.loadSummary(conn, "41")).toBeNull();
    expect(await absenceStillOutAdapter.loadSummary(conn, "x")).toBeNull();
  });

  it("is for managers, directors and the cfo, not for facilities or accounts staff", () => {
    const viewer = (role: string) => ({ roles: [role], userId: 1 }) as never;
    expect(absenceStillOutAdapter.visibleTo(viewer("facilities_manager"), {} as never)).toBe(true);
    expect(absenceStillOutAdapter.visibleTo(viewer("director"), {} as never)).toBe(true);
    expect(absenceStillOutAdapter.visibleTo(viewer("facilities"), {} as never)).toBe(false);
  });
});
