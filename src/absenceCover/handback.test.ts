/// <reference types="jest" />
import { DIRECTORY, absent } from "../__tests__/fixtures/absenceCover";
import type { CoverCaller } from "./access";
import type { CoverActionRow } from "./coverActionStore";
import { buildHandback, dismissHandback, takeBackItem } from "./handback";

jest.mock("../db", () => ({ executeQuery: jest.fn() }));
jest.mock("./coverActionStore", () => ({ getCoverAction: jest.fn(), insertCoverAction: jest.fn(), listRecentActions: jest.fn() }));
jest.mock("./view", () => ({ loadAbsences: jest.fn() }));
jest.mock("./moves/notice", () => ({ raiseTakenBackNotice: jest.fn() }));
jest.mock("../escalation/store", () => ({ getEscalationRow: jest.fn() }));
jest.mock("./inventory/emails", () => ({ probeEmailColumns: jest.fn() }));
jest.mock("./handbackChanges", () => ({ changeHeadline: () => null, handoverSummaryFor: jest.fn(), loadJobChanges: jest.fn(), MAX_SUMMARIES: 5, visitBaseline: jest.fn() }));
const changesMod = jest.requireMock("./handbackChanges") as Record<"handoverSummaryFor" | "loadJobChanges" | "visitBaseline", jest.Mock>;
const txLog: string[] = [];
jest.mock("../rentReview/store", () => ({
  inTransaction: async (_c: unknown, work: () => Promise<unknown>) => {
    txLog.push("begin");
    try {
      const out = await work();
      txLog.push("commit");
      return out;
    } catch (error) {
      txLog.push("rollback");
      throw error;
    }
  },
}));
jest.mock("./moves/domain", () => {
  const actual = jest.requireActual("./moves/domain");
  return { ...actual, MOVERS: { ...actual.MOVERS, job_assignee: jest.fn(), decision_makers: jest.fn() } };
});

const db = jest.requireMock("../db") as { executeQuery: jest.Mock };
const store = jest.requireMock("./coverActionStore") as Record<"getCoverAction" | "insertCoverAction" | "listRecentActions", jest.Mock>;
const absences = jest.requireMock("./view") as { loadAbsences: jest.Mock };
const emails = jest.requireMock("./inventory/emails") as { probeEmailColumns: jest.Mock };
const domain = jest.requireMock("./moves/domain") as { MOVERS: Record<string, jest.Mock> };
const notice = jest.requireMock("./moves/notice") as { raiseTakenBackNotice: jest.Mock };
const escalations = jest.requireMock("../escalation/store") as { getEscalationRow: jest.Mock };
const conn = {} as never;

const fay: CoverCaller = { name: "Fay Facilities", roles: ["facilities"], userId: 1 };
const when = new Date("2026-10-27T01:00:00Z");
const row = (over: Partial<CoverActionRow> = {}): CoverActionRow => ({
  absenceKind: "planned", absenceRef: "leave:11", action: "reassigned", actorKind: "system", actorName: "Floorplan (cover while away)", actorUserId: null, coverActionId: 100, createdAt: when,
  dryRun: false, dueAt: null, fromUserId: 1, importance: "medium", itemId: "12", itemLabel: "Job #12 · Leaking roof", itemType: "job", reasonCode: "due_before_return", reasonText: "It falls due.",
  relatedActionId: null, returnDate: "2026-11-02", runId: null, toUserId: 2, ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  absences.loadAbsences.mockResolvedValue({ absent: [], state: { directory: DIRECTORY }, stillOut: [] });
  changesMod.visitBaseline.mockResolvedValue(null);
  changesMod.loadJobChanges.mockResolvedValue(new Map());
  changesMod.handoverSummaryFor.mockResolvedValue(null);
  store.listRecentActions.mockResolvedValue([]);
  db.executeQuery.mockResolvedValue([]);
  notice.raiseTakenBackNotice.mockResolvedValue(async () => undefined);
  emails.probeEmailColumns.mockResolvedValue({ assignedToUserId: true });
});

describe("buildHandback", () => {
  it("lists what moved from the person, and whether each is still with the cover", async () => {
    store.listRecentActions.mockResolvedValue([row(), row({ coverActionId: 101, itemId: "13" })]);
    db.executeQuery.mockResolvedValueOnce([{ Holder: 2, Id: 12 }]);
    const result = await buildHandback(conn, fay);
    expect(result.returned).toBe(true);
    expect(result.items.map((item) => [item.itemId, item.status, item.canTakeBack, item.coverName])).toEqual([
      ["12", "with_cover", true, "Max Manager"],
      ["13", "done", false, "Max Manager"],
    ]);
    expect(String(db.executeQuery.mock.calls[0][1])).toContain("Status <> N'Done' AND IsArchived = 0");
  });

  it("serves the list while they are still away too, with nothing marked new and no baseline written", async () => {
    absences.loadAbsences.mockResolvedValue({ absent: [absent()], state: { directory: DIRECTORY }, stillOut: [] });
    store.listRecentActions.mockResolvedValue([row()]);
    db.executeQuery.mockResolvedValueOnce([{ Holder: 2, Id: 12 }]);
    const result = await buildHandback(conn, fay);
    expect(result.returned).toBe(false);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ canTakeBack: true, changedSinceSeen: false, coverName: "Max Manager", isNew: false, status: "with_cover", summary: null });
    expect(changesMod.visitBaseline).not.toHaveBeenCalled();
  });

  it("only ever lists the caller's own covered items", async () => {
    store.listRecentActions.mockResolvedValue([row({ coverActionId: 1, fromUserId: 3 }), row({ coverActionId: 2 })]);
    db.executeQuery.mockResolvedValueOnce([]);
    expect((await buildHandback(conn, fay)).items.map((item) => item.coverActionId)).toEqual([2]);
  });

  describe("on return: what is new or changed since they last looked", () => {
    const change = (at: string) => ({ kind: "update" as const, at, by: "Max Manager", text: "Plumber booked" });
    const withHistory = (list: ReturnType<typeof change>[], since: Date | null) => {
      store.listRecentActions.mockResolvedValue([row()]);
      db.executeQuery.mockResolvedValueOnce([{ Holder: 2, Id: 12 }]);
      changesMod.visitBaseline.mockResolvedValue(since);
      changesMod.loadJobChanges.mockResolvedValue(new Map([[100, list]]));
    };

    it("marks everything new the first time they look, with the plain list of changes", async () => {
      withHistory([change("2026-10-28T01:00:00Z")], null);
      const [item] = (await buildHandback(conn, fay)).items;
      expect(item).toMatchObject({ changedSinceSeen: false, changes: [change("2026-10-28T01:00:00Z")], isNew: true });
    });

    it("marks an item new when it moved after the last look, and changed when it only progressed after it", async () => {
      withHistory([], new Date("2026-10-26T00:00:00Z"));
      expect((await buildHandback(conn, fay)).items[0]).toMatchObject({ changedSinceSeen: false, isNew: true });
      withHistory([change("2026-10-28T01:00:00Z")], new Date("2026-10-27T12:00:00Z"));
      expect((await buildHandback(conn, fay)).items[0]).toMatchObject({ changedSinceSeen: true, isNew: false });
      withHistory([change("2026-10-27T05:00:00Z")], new Date("2026-10-27T12:00:00Z"));
      expect((await buildHandback(conn, fay)).items[0]).toMatchObject({ changedSinceSeen: false, isNew: false });
    });

    it("adds the AI note only where there was progress, and the plain list stays when the note is off or fails", async () => {
      withHistory([change("2026-10-28T01:00:00Z")], new Date("2026-10-27T12:00:00Z"));
      changesMod.handoverSummaryFor.mockResolvedValue("The plumber was booked.");
      expect((await buildHandback(conn, fay)).items[0]).toMatchObject({ summary: "The plumber was booked." });
      withHistory([change("2026-10-28T01:00:00Z")], new Date("2026-10-27T12:00:00Z"));
      changesMod.handoverSummaryFor.mockResolvedValue(null);
      const [item] = (await buildHandback(conn, fay)).items;
      expect(item.summary).toBeNull();
      expect(item.changes).toHaveLength(1);
      withHistory([], null);
      changesMod.handoverSummaryFor.mockClear();
      await buildHandback(conn, fay);
      expect(changesMod.handoverSummaryFor).not.toHaveBeenCalled();
    });
  });

  it("is not returned while they are still away", async () => {
    absences.loadAbsences.mockResolvedValue({ absent: [absent()], state: { directory: DIRECTORY }, stillOut: [] });
    expect((await buildHandback(conn, fay)).returned).toBe(false);
  });

  it("is not returned while their leave has ended but they have not signed in since (still counted away)", async () => {
    absences.loadAbsences.mockResolvedValue({ absent: [], state: { directory: DIRECTORY }, stillOut: [{ userId: 1 }] });
    expect((await buildHandback(conn, fay)).returned).toBe(false);
  });

  it("leaves out other people's moves, dry runs, suggestions and what was taken back", async () => {
    store.listRecentActions.mockResolvedValue([
      row({ coverActionId: 1, fromUserId: 3 }),
      row({ coverActionId: 2, dryRun: true }),
      row({ action: "suggested", coverActionId: 3 }),
      row({ coverActionId: 4 }),
      row({ action: "taken_back", coverActionId: 5, relatedActionId: 4 }),
    ]);
    expect((await buildHandback(conn, fay)).items).toEqual([]);
  });

  it("says an item pushed up the ladder or only told about cannot be taken back", async () => {
    store.listRecentActions.mockResolvedValue([
      row({ action: "escalated", coverActionId: 1, itemId: "40", itemType: "escalation", toUserId: null }),
      row({ coverActionId: 2, itemId: "9", itemType: "approval" }),
    ]);
    db.executeQuery.mockResolvedValueOnce([{ Holder: null, Id: 40 }]).mockResolvedValueOnce([{ Id: 9 }]);
    const items = (await buildHandback(conn, fay)).items;
    expect(items.map((item) => [item.itemType, item.canTakeBack])).toEqual([["escalation", false], ["approval", false]]);
    expect(items[0].coverName).toBe("the next person up");
  });

  it("checks decisions and emails where they are, and an email only where the column exists", async () => {
    store.listRecentActions.mockResolvedValue([row({ coverActionId: 1, itemId: "5", itemType: "decision_request" }), row({ coverActionId: 2, itemId: "77", itemType: "email" })]);
    db.executeQuery.mockResolvedValueOnce([{ Id: 5 }]).mockResolvedValueOnce([{ Holder: 2, Id: 77 }]);
    expect((await buildHandback(conn, fay)).items.map((item) => item.status)).toEqual(["with_cover", "with_cover"]);
    emails.probeEmailColumns.mockResolvedValue({ assignedToUserId: false });
    db.executeQuery.mockReset().mockResolvedValue([]).mockResolvedValueOnce([{ Id: 5 }]);
    expect((await buildHandback(conn, fay)).items.map((item) => item.status)).toEqual(["with_cover", "done"]);
  });
});

describe("takeBackItem", () => {
  beforeEach(() => {
    store.getCoverAction.mockResolvedValue(row());
    store.insertCoverAction.mockResolvedValue(555);
    domain.MOVERS.job_assignee.mockResolvedValue(true);
    db.executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ DisplayName: "Max Manager" }]);
  });

  it("gives the item back through the same write that moved it, and logs the take-back against the move", async () => {
    expect(await takeBackItem(conn, fay, 100)).toEqual({ coverActionId: 555 });
    expect(domain.MOVERS.job_assignee).toHaveBeenCalledWith(conn, expect.objectContaining({
      actorName: "Fay Facilities", from: { name: "Max Manager", userId: 2 }, itemId: "12", takeBack: true, to: { name: "Fay Facilities", userId: 1 },
    }));
    expect(store.insertCoverAction.mock.calls[0][1]).toMatchObject({
      absenceRef: "leave:11", action: "taken_back", actor: { kind: "user", userId: 1 }, fromUserId: 2, reasonCode: "taken_back", relatedActionId: 100, toUserId: 1,
    });
  });

  it("refuses a move that is not theirs, and a dry run", async () => {
    await expect(takeBackItem(conn, { ...fay, userId: 3 }, 100)).rejects.toMatchObject({ status: 404 });
    store.getCoverAction.mockResolvedValue(row({ dryRun: true }));
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ status: 404 });
    store.getCoverAction.mockResolvedValue(null);
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ status: 404 });
    expect(domain.MOVERS.job_assignee).not.toHaveBeenCalled();
  });

  it("explains that something pushed up its ladder, or only told, cannot be taken back", async () => {
    store.getCoverAction.mockResolvedValue(row({ action: "escalated", itemId: "40", itemType: "escalation" }));
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ code: "cannot_take_back", status: 422 });
    store.getCoverAction.mockResolvedValue(row({ itemType: "approval" }));
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ code: "cannot_take_back", status: 422 });
    expect(store.insertCoverAction).not.toHaveBeenCalled();
  });

  it.each([["job", "user"], ["decision_request", "user"], ["email", "user"]])("refuses a take-back of a %s when the person's role no longer holds what the work needs (%s)", async (itemType, role) => {
    store.getCoverAction.mockResolvedValue(row({ itemType: itemType as never }));
    await expect(takeBackItem(conn, { ...fay, roles: [role] }, 100)).rejects.toMatchObject({ code: "cannot_take_back", status: 422 });
    expect(store.insertCoverAction).not.toHaveBeenCalled();
  });

  it("lets a person take back work their role still holds, and checks every role they have", async () => {
    expect(await takeBackItem(conn, { ...fay, roles: ["user", "facilities"] }, 100)).toEqual({ coverActionId: 555 });
  });

  it("lets a job the ladder gave to someone higher up be taken back: it changed hands, it was not pushed up in place", async () => {
    store.getCoverAction.mockResolvedValue(row({ action: "escalated" }));
    expect(await takeBackItem(conn, fay, 100)).toEqual({ coverActionId: 555 });
    expect(domain.MOVERS.job_assignee).toHaveBeenCalled();
  });

  it("offers the take-back button for it in the handback, and not for an escalation pushed up its own ladder", async () => {
    store.listRecentActions.mockResolvedValue([row({ action: "escalated", coverActionId: 1 }), row({ action: "escalated", coverActionId: 2, itemId: "40", itemType: "escalation", toUserId: null })]);
    db.executeQuery.mockReset().mockResolvedValue([]).mockResolvedValueOnce([{ Holder: 2, Id: 12 }]).mockResolvedValueOnce([{ Holder: null, Id: 40 }]);
    const items = (await buildHandback(conn, fay)).items;
    expect(items.map((item) => [item.itemType, item.canTakeBack])).toEqual([["job", true], ["escalation", false]]);
  });

  it("is a conflict when it was already taken back", async () => {
    db.executeQuery.mockReset().mockResolvedValue([]).mockResolvedValueOnce([{ Found: 1 }]);
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ code: "changed", message: "You have already taken this back.", status: 409 });
  });

  it("is a conflict, writing no row, when it is no longer with the cover", async () => {
    txLog.length = 0;
    domain.MOVERS.job_assignee.mockResolvedValue(false);
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ status: 409 });
    expect(store.insertCoverAction).not.toHaveBeenCalled();
    expect(txLog).toEqual(["begin", "rollback"]);
  });
});

describe("takeBackItem: send-time rows and the cover", () => {
  beforeEach(() => {
    store.getCoverAction.mockResolvedValue(row({ itemId: "40", itemType: "escalation" }));
    store.insertCoverAction.mockResolvedValue(555);
    domain.MOVERS.escalation_retarget = jest.fn().mockResolvedValue(true);
    db.executeQuery.mockReset().mockResolvedValue([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ DisplayName: "Max Manager" }]);
  });

  it("tells the cover, in the app, that it is no longer hers", async () => {
    escalations.getEscalationRow.mockResolvedValue({ raisedByUserId: 9, subjectId: "5", subjectType: "job" });
    await takeBackItem(conn, fay, 100);
    expect(notice.raiseTakenBackNotice).toHaveBeenCalledWith(conn, expect.objectContaining({ coverUserId: 2, takenBackActionId: 555 }));
  });

  it("never gives a leave request back to the person who asked for it", async () => {
    escalations.getEscalationRow.mockResolvedValue({ raisedByUserId: 1, subjectId: "5", subjectType: "leave_request" });
    db.executeQuery.mockReset().mockResolvedValueOnce([{ UserId: 1 }]);
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ code: "cannot_take_back", status: 422 });
    expect(domain.MOVERS.escalation_retarget).not.toHaveBeenCalled();
    expect(store.insertCoverAction).not.toHaveBeenCalled();
  });

  it("never gives back something the caller raised themselves", async () => {
    escalations.getEscalationRow.mockResolvedValue({ raisedByUserId: 1, subjectId: "5", subjectType: "job" });
    await expect(takeBackItem(conn, fay, 100)).rejects.toMatchObject({ code: "cannot_take_back", status: 422 });
  });
});

describe("buildHandback: who the caller is covering", () => {
  it("names the people whose work is still with the caller, with how many and until when", async () => {
    store.listRecentActions.mockResolvedValue([row({ coverActionId: 7, fromUserId: 2, itemId: "12", toUserId: 1 }), row({ coverActionId: 8, fromUserId: 2, itemId: "13", toUserId: 1 })]);
    db.executeQuery.mockResolvedValueOnce([{ Holder: 1, Id: 12 }]);
    const result = await buildHandback(conn, fay);
    expect(result.covering).toEqual([{ count: 1, name: "Max Manager", until: "2026-11-02" }]);
    expect(result.items).toEqual([]);
  });
});

describe("dismissHandback", () => {
  it("stamps the person's own row, and adds the row when they have none yet", async () => {
    db.executeQuery.mockReset().mockResolvedValueOnce([{ UserId: 1 }]);
    await dismissHandback(conn, fay, new Date("2026-12-10T00:00:00Z"));
    expect(db.executeQuery).toHaveBeenCalledTimes(1);
    db.executeQuery.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await dismissHandback(conn, fay);
    expect(String(db.executeQuery.mock.calls[1][1])).toContain("INSERT dbo.CoverHandbackViews");
  });

  it("hides what was there when they pressed Got it, and shows what moved or changed after", async () => {
    store.listRecentActions.mockResolvedValue([row({ coverActionId: 1 }), row({ coverActionId: 2, createdAt: new Date("2026-10-29T00:00:00Z") })]);
    db.executeQuery.mockImplementation(async (_c: unknown, sql: string) => (/DismissedAt FROM/.test(sql) ? [{ DismissedAt: new Date("2026-10-28T00:00:00Z") }] : []));
    expect((await buildHandback(conn, fay)).items.map((item) => item.coverActionId)).toEqual([2]);
  });
});
