/// <reference types="jest" />
// notes/m2, rule 4: the manager is told once, two business days after the leave ended with no sign-in.
import { context, DIRECTORY } from "../__tests__/fixtures/absenceCover";
import type { StillOut } from "./absence";
import { dueForNotice, noticeRecipient, sendStillOutNotices } from "./stillOutNotice";

jest.mock("../db", () => ({ beginTransaction: jest.fn(), commitTransaction: jest.fn(), executeQuery: jest.fn(), rollbackTransaction: jest.fn() }));
jest.mock("../escalation/engine", () => ({ raiseWithin: jest.fn() }));

const db = jest.requireMock("../db") as Record<"beginTransaction" | "commitTransaction" | "executeQuery" | "rollbackTransaction", jest.Mock>;
const engine = jest.requireMock("../escalation/engine") as { raiseWithin: jest.Mock };
const conn = {} as never;

const out = (over: Partial<StillOut> = {}): StillOut => ({ endDate: "2026-10-21", lastSeenOn: null, leaveRequestId: 11, name: "Fay Facilities", quietBusinessDays: 2, role: "facilities", startDate: "2026-10-19", userId: 1, ...over });
const FACTS_OFF = { lastSeenOn: new Map<number, string>(), signInTracking: false, today: "2026-10-26" };
const facts = (seen: [number, string][]) => ({ lastSeenOn: new Map(seen), signInTracking: true, today: "2026-10-26" });
const ctx = (absentIds: number[] = [1]) => context({ absentIds: new Set(absentIds) });

beforeEach(() => {
  jest.resetAllMocks();
  db.executeQuery.mockResolvedValue([{ NoticeId: 41 }]);
  db.rollbackTransaction.mockResolvedValue(undefined);
  engine.raiseWithin.mockResolvedValue({ announce: jest.fn(async () => undefined) });
});

describe("who is due a notice", () => {
  it("is anyone two or more business days past the end of their leave with no sign-in", () => {
    expect(dueForNotice(out({ quietBusinessDays: 1 }))).toBe(false);
    expect(dueForNotice(out({ quietBusinessDays: 2 }))).toBe(true);
    expect(dueForNotice(out({ quietBusinessDays: 9 }))).toBe(true);
  });
});

describe("who is told", () => {
  it("is their reporting-line manager", () => {
    expect(noticeRecipient(out(), ctx(), [{ managerId: 8, userId: 1 }])?.userId).toBe(8);
  });

  it("is the next person up the ladder when there is no manager on record, or theirs is away", () => {
    expect(noticeRecipient(out(), ctx(), [])?.userId).toBe(2);
    expect(noticeRecipient(out(), ctx([1, 8]), [{ managerId: 8, userId: 1 }])?.userId).toBe(2);
  });

  it("goes on up when the whole level is away, and is never the person themselves or admin", () => {
    expect(noticeRecipient(out(), ctx([1, 2, 8]), [])?.userId).toBe(5);
    expect(noticeRecipient(out(), context({ absentIds: new Set([1, 2, 8, 4, 5]), directory: DIRECTORY }), [])).toBeNull();
  });
});

describe("who is told: the nearest person above who signed in this past week (notes/m2)", () => {
  const links = [{ managerId: 8, userId: 1 }];

  it("goes to the senior when the manager has been quiet and the senior is active", () => {
    expect(noticeRecipient(out(), ctx(), links, facts([[8, "2026-10-01"], [5, "2026-10-25"]]))?.userId).toBe(5);
  });

  it("goes to the manager when nobody above has signed in recently", () => {
    expect(noticeRecipient(out(), ctx(), links, facts([[8, "2026-10-01"], [5, "2026-10-02"]]))?.userId).toBe(8);
  });

  it("walks up to the nearest: the manager when active, not the director", () => {
    expect(noticeRecipient(out(), ctx(), links, facts([[8, "2026-10-26"], [4, "2026-10-26"]]))?.userId).toBe(8);
    expect(noticeRecipient(out(), ctx(), [], facts([[4, "2026-10-26"]]))?.userId).toBe(4);
  });

  it("counts exactly seven days as recent, eight as not", () => {
    expect(noticeRecipient(out(), ctx(), links, facts([[8, "2026-10-01"], [5, "2026-10-19"]]))?.userId).toBe(5);
    expect(noticeRecipient(out(), ctx(), links, facts([[8, "2026-10-01"], [5, "2026-10-18"]]))?.userId).toBe(8);
  });

  it("goes to the manager when sign-in tracking is unavailable", () => {
    expect(noticeRecipient(out(), ctx(), links, { ...facts([[5, "2026-10-26"]]), signInTracking: false })?.userId).toBe(8);
  });

  it("skips someone who is away even if they signed in", () => {
    expect(noticeRecipient(out(), ctx([1, 5]), links, facts([[8, "2026-10-01"], [5, "2026-10-26"]]))?.userId).toBe(8);
  });
});

describe("sendStillOutNotices", () => {
  it("writes the once-only row, raises the in-app notice to the manager, commits, then announces", async () => {
    const report = await sendStillOutNotices(conn, { context: ctx(), facts: FACTS_OFF, links: [{ managerId: 8, userId: 1 }], max: 10, stillOut: [out()] });
    expect(report).toEqual({ alreadyTold: 0, noRecipient: 0, policyOff: 0, sent: 1 });
    const [sql, params] = db.executeQuery.mock.calls[0].slice(1);
    expect(sql).toContain("INSERT dbo.CoverStillOutNotices");
    expect(sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM dbo.CoverStillOutNotices WHERE UserId = @UserId AND LeaveEndDate = @LeaveEndDate)");
    expect(params.map((param: { name: string; value: unknown }) => [param.name, param.value instanceof Date ? param.value.toISOString().slice(0, 10) : param.value])).toEqual([
      ["UserId", 1], ["LeaveRequestId", 11], ["LeaveEndDate", "2026-10-21"], ["NotifiedUserId", 8],
    ]);
    expect(engine.raiseWithin).toHaveBeenCalledWith(conn, expect.objectContaining({ coverAtSend: false, policyKey: "cover.still_out", subjectId: "41", subjectType: "absence_still_out", userTargets: [8] }));
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("tells the manager once: a person already noticed for that leave end is not told again", async () => {
    db.executeQuery.mockResolvedValue([]);
    const report = await sendStillOutNotices(conn, { context: ctx(), facts: FACTS_OFF, links: [], max: 10, stillOut: [out()] });
    expect(report).toMatchObject({ alreadyTold: 1, sent: 0 });
    expect(engine.raiseWithin).not.toHaveBeenCalled();
    expect(db.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("says nothing to anyone before the second business day", async () => {
    const report = await sendStillOutNotices(conn, { context: ctx(), facts: FACTS_OFF, links: [], max: 10, stillOut: [out({ quietBusinessDays: 1 })] });
    expect(report.sent).toBe(0);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("leaves it for the next run, writing nothing, when nobody can be told", async () => {
    const report = await sendStillOutNotices(conn, { context: context({ absentIds: new Set([1, 2, 8, 4, 5]) }), facts: FACTS_OFF, links: [], max: 10, stillOut: [out()] });
    expect(report).toMatchObject({ noRecipient: 1, sent: 0 });
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("rolls the row back when the notice policy is switched off, so it is sent once the policy is on", async () => {
    const { EscalationError } = jest.requireActual("../escalation/errors");
    engine.raiseWithin.mockRejectedValue(new EscalationError("policy_inactive", "off"));
    const report = await sendStillOutNotices(conn, { context: ctx(), facts: FACTS_OFF, links: [], max: 10, stillOut: [out()] });
    expect(report).toMatchObject({ policyOff: 1, sent: 0 });
    expect(db.rollbackTransaction).toHaveBeenCalled();
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("stops at the cap for a run", async () => {
    const report = await sendStillOutNotices(conn, { context: ctx([1, 7]), facts: FACTS_OFF, links: [], max: 1, stillOut: [out(), out({ userId: 7, name: "Sam Facilities" })] });
    expect(report.sent).toBe(1);
  });
});
