/// <reference types="jest" />
// Cover at the moment of sending (notes/m2): who a send goes to when the named person is away.
import { absent, context, DIRECTORY } from "../__tests__/fixtures/absenceCover";
import { eligibleManager } from "../leavePolicy";
import type { CoverDelegate } from "./types";
import { coverForSend, coverLine, noticesFromContext, planSendCover, senderText, toAwayMap, type SendCover } from "./sendCover";

jest.mock("./view", () => ({ loadAbsences: jest.fn() }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn() } }));
const view = jest.requireMock("./view") as { loadAbsences: jest.Mock };

const cover = (over: { absentIds?: number[]; delegates?: CoverDelegate[]; people?: ReturnType<typeof absent>[]; stillOut?: Parameters<typeof toAwayMap>[0]["stillOut"] } = {}): SendCover => {
  const people = over.people ?? [absent()];
  return {
    away: toAwayMap({ absent: people, stillOut: over.stillOut ?? [] }),
    context: context({ absentIds: new Set(over.absentIds ?? [...people.map((person) => person.userId), ...(over.stillOut ?? []).map((person) => person.userId)]), ...(over.delegates ? { delegates: over.delegates } : {}) }),
    signInTracking: true,
  };
};

describe("the owner's scenario: an approver who is away but back tomorrow", () => {
  it("goes to their cover at the moment of sending, and the sender is told plainly", () => {
    // Fay (1) is on leave until 30/10 and back on 02/11; Max (2), her team manager, is in.
    const plan = planSendCover(cover(), [1], { senderUserId: 3 });
    expect(plan.userIds).toEqual([2]);
    expect(plan.redirects).toHaveLength(1);
    expect(senderText(plan.redirects[0])).toBe("Fay Facilities is away until 30/10/2026. This goes to Max Manager instead.");
  });

  it("gives the cover their own line: who they cover for and until when, never the kind of leave", () => {
    const [redirect] = planSendCover(cover(), [1], { senderUserId: 3 }).redirects;
    expect(redirect.coverLine).toBe("Covering for Fay, away until 30/10.");
    expect(redirect.coverLine).not.toMatch(/sick|annual|personal|planned/i);
  });

  it("keeps the nominated cover for the absence even after the dates passed, because the leave went on", () => {
    const delegates = [{ coverDelegateId: 1, delegateUserId: 7, fromDate: "2026-10-19", leaveRequestId: 11, toDate: "2026-10-24", userId: 1 }];
    // Today is 26/10, the leave was extended to 30/10, and the nomination ran to Saturday 24/10.
    const [redirect] = planSendCover(cover({ delegates }), [1], { senderUserId: 3 }).redirects;
    expect(redirect).toMatchObject({ source: "delegate", toUserId: 7 });
  });
});

describe("leave extended after the fact (not back yet)", () => {
  const stillOut = [{ endDate: "2026-10-23", lastSeenOn: "2026-10-21", leaveRequestId: 11, name: "Fay Facilities", quietBusinessDays: 0, role: "facilities", startDate: "2026-10-19", userId: 1 }];

  it("still goes to the cover while they have not signed in since the end date", () => {
    const plan = planSendCover(cover({ people: [], stillOut }), [1], { senderUserId: 3 });
    expect(plan.userIds).toEqual([2]);
    expect(senderText(plan.redirects[0])).toBe("Fay Facilities has not signed in since their leave ended on 23/10/2026, so is counted as still away. This goes to Max Manager instead.");
    expect(plan.redirects[0].coverLine).toBe("Covering for Fay, who is not back yet.");
  });

  it("keeps the nomination that was made for the leave, so responsibility is not reshuffled", () => {
    const delegates = [{ coverDelegateId: 1, delegateUserId: 7, fromDate: "2026-10-19", leaveRequestId: 11, toDate: "2026-10-23", userId: 1 }];
    expect(planSendCover(cover({ delegates, people: [], stillOut }), [1], { senderUserId: 3 }).userIds).toEqual([7]);
  });

  it("is not a redirect once nobody is away: the person is back", () => {
    expect(planSendCover(cover({ absentIds: [], people: [], stillOut: [] }), [1], { senderUserId: 3 })).toEqual({ redirects: [], userIds: [1] });
  });
});

describe("the chain, and nobody left", () => {
  it("follows the existing chain when the cover is away too (never loops)", () => {
    const people = [absent(), absent({ name: "Max Manager", role: "facilities_manager", userId: 2 }), absent({ name: "Sam Facilities", userId: 7 })];
    const plan = planSendCover(cover({ people }), [1], { senderUserId: 3 });
    expect(plan.redirects[0].toUserId).toBe(8);
    expect(plan.userIds).toEqual([8]);
  });

  it("falls up the ladder and names who got it", () => {
    const people = [absent(), absent({ name: "Max Manager", role: "facilities_manager", userId: 2 }), absent({ name: "Mia Manager", role: "facilities_manager", userId: 8 })];
    const [redirect] = planSendCover(cover({ people }), [1], { senderUserId: 3 }).redirects;
    expect(redirect).toMatchObject({ source: "ladder", toName: "Cam Cfo" });
  });

  it("when nobody can take it, it stays with the away person and the sender is told who has it", () => {
    const people = DIRECTORY.filter((person) => person.role !== "admin").map((person) => absent({ name: person.name, role: person.role, userId: person.userId }));
    const plan = planSendCover(cover({ people }), [1], { senderUserId: 3 });
    expect(plan.userIds).toEqual([1]);
    expect(senderText(plan.redirects[0])).toBe("Fay Facilities is away until 30/10/2026, and nobody is free to cover, so it stays with Fay and a manager will see it.");
  });

  it("names a cover once even when two away people share one", () => {
    const people = [absent(), absent({ name: "Sam Facilities", userId: 7 })];
    expect(planSendCover(cover({ people }), [1, 7], { senderUserId: 3 }).userIds).toEqual([2]);
  });
});

describe("a person never approves their own request through cover", () => {
  it("never picks the sender as the cover, even when they are the next person up", () => {
    const people = [absent(), absent({ name: "Max Manager", role: "facilities_manager", userId: 2 }), absent({ name: "Mia Manager", role: "facilities_manager", userId: 8 })];
    // Cam (5, cfo) is the next up the ladder and is the one asking: the ladder goes on to the director.
    const plan = planSendCover(cover({ people }), [1], { senderUserId: 5 });
    expect(plan.redirects[0]).toMatchObject({ toName: "Dee Director" });
  });

  it("holds the leave rules: only someone eligibleManager accepts can cover an approver", () => {
    const requester = { id: 7, name: "Sam Facilities", oid: "", role: "facilities" };
    const eligible = (person: { name: string; role: string; userId: number }) => eligibleManager(requester, { id: person.userId, name: person.name, oid: "", role: person.role });
    const plan = planSendCover(cover({ people: [absent({ name: "Max Manager", role: "facilities_manager", userId: 2 })] }), [2], { eligible, senderUserId: 7, type: "leave_approval" });
    expect(plan.redirects[0].toUserId).toBe(8);
    const requesterAway = planSendCover(cover({ people: [absent({ name: "Max Manager", role: "facilities_manager", userId: 2 }), absent({ name: "Mia Manager", role: "facilities_manager", userId: 8 })] }), [2], { eligible, senderUserId: 7, type: "leave_approval" });
    expect([4, 5]).toContain(requesterAway.redirects[0].toUserId);
    expect(requesterAway.redirects[0].toUserId).not.toBe(7);
  });
});

describe("reading and plain words", () => {
  it("sends unredirected, and reports it, when who is away cannot be read", async () => {
    view.loadAbsences.mockRejectedValue(new Error("sql down"));
    expect(await coverForSend({} as never, [1, 2], { senderUserId: 3 })).toEqual({ redirects: [], userIds: [1, 2] });
  });

  it("reads once, and only looks at leave: someone who just has not opened the app is not redirected", async () => {
    view.loadAbsences.mockReset();
    view.loadAbsences.mockResolvedValue({ absent: [absent({ endDate: null, kind: "inactive", reasonCode: "no_sign_in" })], context: context(), signInTracking: true, stillOut: [] });
    expect(await coverForSend({} as never, [1], { senderUserId: 3 })).toEqual({ redirects: [], userIds: [1] });
    expect(view.loadAbsences).toHaveBeenCalledTimes(1);
  });

  it("writes the cover's line with a first name and day and month", () => {
    expect(coverLine("Fay Facilities", "2026-10-30", false)).toBe("Covering for Fay, away until 30/10.");
  });

  it("rebuilds the sender's sentences from what a row stored", () => {
    const [redirect] = planSendCover(cover(), [1], { senderUserId: 3 }).redirects;
    expect(noticesFromContext({ coverRedirects: [redirect] })).toEqual([senderText(redirect)]);
    expect(noticesFromContext(null)).toEqual([]);
    expect(noticesFromContext({ coverRedirects: [{ nonsense: true }] })).toEqual([]);
  });
});
