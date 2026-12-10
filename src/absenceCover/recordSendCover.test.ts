/// <reference types="jest" />
import { recordSendCover } from "./recordSendCover";
import type { CoverRedirect } from "./sendCover";

jest.mock("./coverActionStore", () => ({ insertCoverAction: jest.fn() }));
jest.mock("../sentry", () => ({ Sentry: { captureException: jest.fn() } }));
const store = jest.requireMock("./coverActionStore") as { insertCoverAction: jest.Mock };
const sentry = jest.requireMock("../sentry") as { Sentry: { captureException: jest.Mock } };
const conn = {} as never;

const redirect = (over: Partial<CoverRedirect> = {}): CoverRedirect => ({
  absence: { kind: "planned", ref: "leave:11", returnDate: "2026-12-14" },
  coverLine: "Covering for Johanne, away until Friday 11 December.",
  fromName: "Johanne Smith",
  fromUserId: 1,
  notBackYet: false,
  source: "delegate",
  toName: "Bea Tran",
  toUserId: 2,
  until: "2026-12-11",
  ...over,
});
const item = { id: 40, label: "Leave request waiting for a decision", type: "escalation" as const };

beforeEach(() => jest.resetAllMocks());

describe("recordSendCover", () => {
  it("writes one reassigned row per redirect, from the away person to the cover, for the real item", async () => {
    store.insertCoverAction.mockResolvedValue(1);
    expect(await recordSendCover(conn, [redirect()], item, { name: "Mallika", userId: 9 })).toBe(1);
    expect(store.insertCoverAction.mock.calls[0][1]).toMatchObject({
      absenceKind: "planned", absenceRef: "leave:11", action: "reassigned", actor: { kind: "user", userId: 9 }, actorName: "Mallika", fromUserId: 1, itemId: "40", itemType: "escalation", reasonCode: "sent_to_cover", returnDate: "2026-12-14", toUserId: 2,
    });
    expect(store.insertCoverAction.mock.calls[0][1].reasonText).toBe("Sent to Bea Tran while Johanne is on leave.");
  });

  it("writes nothing when nobody could cover, or when the people at a level took it between them", async () => {
    expect(await recordSendCover(conn, [redirect({ source: null, toName: null, toUserId: null }), redirect({ source: "same_level", toName: "A, B" })], item, { name: null, userId: null })).toBe(0);
    expect(store.insertCoverAction).not.toHaveBeenCalled();
  });

  it("is the system's row when nobody sent it, and says not back yet without a date or a sign-in fact", async () => {
    store.insertCoverAction.mockResolvedValue(1);
    await recordSendCover(conn, [redirect({ notBackYet: true })], item, { name: null, userId: null });
    const row = store.insertCoverAction.mock.calls[0][1];
    expect(row.actor).toEqual({ kind: "system" });
    expect(row.reasonText).toBe("Sent to Bea Tran because Johanne is not back from leave yet.");
  });

  it("never blocks the send: a failed write is reported and the rest carry on", async () => {
    store.insertCoverAction.mockRejectedValueOnce(new Error("constraint")).mockResolvedValueOnce(2);
    expect(await recordSendCover(conn, [redirect(), redirect({ fromUserId: 3, toUserId: 4 })], item, { name: "M", userId: 9 })).toBe(1);
    expect(sentry.Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});
