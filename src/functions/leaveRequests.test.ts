import { HttpRequest, type InvocationContext } from "@azure/functions";
import { AppRole } from "../auth";
import { executeQuery, rollbackTransaction, commitTransaction } from "../db";
import { loadPeople, peopleAudit } from "../peopleWorkflow";
import { decideLeaveRequest } from "./decideLeaveRequest";
import { getLeaveRequests } from "./getLeaveRequests";
import { createLeaveRequest } from "./createLeaveRequest";
import { saveStaffReporting } from "./saveStaffReporting";
import { concludeApproval, raiseApproval } from "../escalation/approvals/raise";
import { coverForSend, type CoverRedirect } from "../absenceCover/sendCover";
jest.mock("@azure/functions", () => ({
  ...jest.requireActual("@azure/functions"),
  app: { http: jest.fn() },
}));
let actor = "manager",
  roles: string[] = [AppRole.FACILITIES_APPROVAL];
jest.mock("../auth", () => ({
  ...jest.requireActual("../auth"),
  extractToken: () => "token",
  requireRole: async (_r: unknown, allowed: string[]) =>
    jest.requireActual("../auth").rolesPassGate(roles, allowed) ? null : { status: 403 },
  verifiedIdentityFromRequest: async () => ({ name: "Verified actor", oid: actor }),
}));
jest.mock("../escalation/approvals/raise", () => ({
  concludeApproval: jest.fn().mockResolvedValue(1),
  raiseApproval: jest.fn().mockResolvedValue(null),
}));
jest.mock("../absenceCover/sendCover", () => ({
  ...jest.requireActual("../absenceCover/sendCover"),
  coverForSend: jest.fn().mockResolvedValue({ redirects: [], userIds: [] }),
}));
jest.mock("../rateLimit", () => ({ checkRateLimit: () => ({ allowed: true }) }));
jest.mock("../peopleWorkflow", () => ({ loadPeople: jest.fn(), peopleAudit: jest.fn() }));
jest.mock("../db", () => ({
  createRequestConnection: jest.fn(async () => ({})),
  closeConnection: jest.fn(),
  executeQuery: jest.fn(),
  beginTransaction: jest.fn().mockResolvedValue(undefined),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  rollbackTransaction: jest.fn().mockResolvedValue(undefined),
}));
const query = jest.mocked(executeQuery),
  load = jest.mocked(loadPeople),
  audit = jest.mocked(peopleAudit),
  context = { error: jest.fn() } as unknown as InvocationContext;
const staff = [
  { id: 1, name: "Staff", role: "facilities", oid: "staff" },
  { id: 2, name: "Manager", role: "facilities_manager", oid: "manager" },
  { id: 3, name: "Other manager", role: "facilities_manager", oid: "other" },
  { id: 4, name: "CFO", role: "cfo", oid: "cfo" },
];
const req = (body: Record<string, unknown> = { id: 9, revision: 1, action: "approve", note: "" }) =>
  new HttpRequest({
    method: "POST",
    url: "http://localhost/api/leave",
    headers: { "Content-Type": "application/json" },
    body: { string: JSON.stringify(body) },
  });
beforeEach(() => {
  jest.clearAllMocks();
  actor = "manager";
  roles = [AppRole.FACILITIES_APPROVAL];
  load.mockResolvedValue({
    staff,
    links: [{ userId: 1, managerId: 2 }],
    revision: 2,
    updatedBy: "CFO",
    updatedAt: null,
  });
  query.mockResolvedValue([{ RequestId: 9, UserId: 1, Status: "pending", Revision: 1 }]);
});
it("refuses self-approval even by a CFO", async () => {
  actor = "cfo";
  roles = [AppRole.CFO];
  query.mockResolvedValue([{ RequestId: 9, UserId: 4, Status: "pending", Revision: 1 }]);
  expect((await decideLeaveRequest(req(), context)).status).toBe(403);
  expect(audit).not.toHaveBeenCalled();
});
it("refuses another manager when a named reporting manager exists", async () => {
  actor = "other";
  expect((await decideLeaveRequest(req(), context)).status).toBe(403);
  expect(audit).not.toHaveBeenCalled();
});
it("detects stale decisions without writing", async () => {
  expect(
    (await decideLeaveRequest(req({ id: 9, revision: 0, action: "approve", note: "" }), context)).status,
  ).toBe(409);
  expect(commitTransaction).not.toHaveBeenCalled();
});
it("rolls back decisions when audit fails", async () => {
  audit.mockRejectedValueOnce(new Error("audit"));
  expect((await decideLeaveRequest(req(), context)).status).toBe(500);
  expect(rollbackTransaction).toHaveBeenCalled();
  expect(commitTransaction).not.toHaveBeenCalled();
});
it("records verified actor and reporting revision with approval", async () => {
  expect((await decideLeaveRequest(req(), context)).status).toBe(200);
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    { oid: "manager", name: "Verified actor" },
    "leave",
    9,
    "approve",
    expect.anything(),
    { status: "approved", reportingRevision: 2 },
  );
});
it("filters other employees requests out of the response", async () => {
  actor = "other";
  const result = await getLeaveRequests(req(), context);
  expect(result.status).toBe(200);
  expect((result.jsonBody as any).requests).toEqual([]);
});
it("rejects malformed leave before querying", async () => {
  expect((await createLeaveRequest(req({ hours: 0 }), context)).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
it("ignores spoofed subject and blocks overlapping requests", async () => {
  actor = "staff";
  expect(
    (
      await createLeaveRequest(
        req({ userId: 999, kind: "annual_leave", startDate: "2026-12-01", endDate: "2026-12-01", hours: 8 }),
        context,
      )
    ).status,
  ).toBe(409);
  expect(query.mock.calls[0][2]).toContainEqual(expect.objectContaining({ name: "User", value: 1 }));
});
it("keeps reporting edits CFO/director/admin only", async () => {
  expect((await saveStaffReporting(req({ links: [], revision: 2 }), context)).status).toBe(403);
  expect(load).not.toHaveBeenCalled();
});
it("requires a reason for declining", async () => {
  expect(
    (await decideLeaveRequest(req({ id: 9, revision: 1, action: "decline", note: "" }), context)).status,
  ).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
it("saves valid reporting with a verified audit and rejects stale revisions", async () => {
  actor = "cfo";
  roles = [AppRole.CFO];
  expect(
    (await saveStaffReporting(req({ links: [{ userId: 1, managerId: 2 }], revision: 1 }), context)).status,
  ).toBe(409);
  expect(audit).not.toHaveBeenCalled();
  expect(
    (await saveStaffReporting(req({ links: [{ userId: 1, managerId: 2 }], revision: 2 }), context)).status,
  ).toBe(200);
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    { oid: "cfo", name: "Verified actor" },
    "reporting",
    1,
    "change",
    expect.anything(),
    { links: [{ userId: 1, managerId: 2 }], revision: 3 },
  );
});
it("saves around links to deactivated staff and records the dropped links in the audit", async () => {
  actor = "cfo";
  roles = [AppRole.CFO];
  const stale = { userId: 1, managerId: 99 };
  const response = await saveStaffReporting(
    req({ links: [{ userId: 3, managerId: 4 }, stale], revision: 2 }),
    context,
  );
  expect(response.status).toBe(200);
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    { oid: "cfo", name: "Verified actor" },
    "reporting",
    1,
    "change",
    expect.anything(),
    { links: [{ userId: 3, managerId: 4 }], revision: 3, droppedInactiveLinks: [stale] },
  );
});
it("rolls reporting back when its audit cannot be written", async () => {
  actor = "cfo";
  roles = [AppRole.CFO];
  audit.mockRejectedValueOnce(new Error("audit"));
  expect((await saveStaffReporting(req({ links: [], revision: 2 }), context)).status).toBe(500);
  expect(commitTransaction).not.toHaveBeenCalled();
  expect(rollbackTransaction).toHaveBeenCalled();
});
it("creates a request for the verified owner with the current routing revision", async () => {
  actor = "staff";
  query.mockImplementation(async (_c, sql) =>
    sql.startsWith("INSERT dbo.LeaveRequests") ? [{ RequestId: 10 }] : [],
  );
  expect(
    (
      await createLeaveRequest(
        req({ userId: 999, kind: "annual_leave", startDate: "2026-12-01", endDate: "2026-12-01", hours: 8 }),
        context,
      )
    ).status,
  ).toBe(201);
  expect(audit).toHaveBeenCalledWith(
    expect.anything(),
    { oid: "staff", name: "Verified actor" },
    "leave",
    10,
    "request",
    null,
    expect.objectContaining({ userId: 1, reportingRevision: 2 }),
  );
});
it("allows an owner to withdraw approved leave but forbids a reviewer withdrawing it", async () => {
  query.mockResolvedValue([{ RequestId: 9, UserId: 1, Status: "approved", Revision: 1 }]);
  expect(
    (await decideLeaveRequest(req({ id: 9, revision: 1, action: "withdraw", note: "" }), context)).status,
  ).toBe(403);
  actor = "staff";
  expect(
    (await decideLeaveRequest(req({ id: 9, revision: 1, action: "withdraw", note: "" }), context)).status,
  ).toBe(200);
});

it("puts a new leave request to the named approvers through the engine, and says whether anyone was told (MOD-4, LOOP-04)", async () => {
  actor = "staff";
  query.mockImplementation(async (_c, sql) => (sql.startsWith("INSERT dbo.LeaveRequests") ? [{ RequestId: 10 }] : []));
  jest.mocked(raiseApproval).mockResolvedValueOnce({ notificationState: "sent" } as never);

  const response = await createLeaveRequest(
    req({ kind: "annual_leave", startDate: "2026-12-01", endDate: "2026-12-01", hours: 8 }),
    context,
  );

  expect(raiseApproval).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ policyKey: "leave.decision", subjectId: "10", subjectType: "leave_request", userTargets: [2] }),
  );
  expect(response.jsonBody).toMatchObject({ approvers: ["Manager"], id: 10, notified: true });
});

it("says nobody was told when the leave policy is switched off, so the screen never claims a send", async () => {
  actor = "staff";
  query.mockImplementation(async (_c, sql) => (sql.startsWith("INSERT dbo.LeaveRequests") ? [{ RequestId: 11 }] : []));

  const response = await createLeaveRequest(
    req({ kind: "annual_leave", startDate: "2026-12-02", endDate: "2026-12-02", hours: 8 }),
    context,
  );

  expect(response.status).toBe(201);
  expect(response.jsonBody).toMatchObject({ approvers: ["Manager"], notified: false });
});

it("ends the approvers' escalation with the decision, carrying the reason a decline gave", async () => {
  await decideLeaveRequest(req({ id: 9, revision: 1, action: "decline", note: "Short staffed that week" }), context);

  expect(concludeApproval).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ code: "declined", note: "Short staffed that week", policyKeys: ["leave.decision"], subjectId: "9", subjectType: "leave_request" }),
  );
});

// notes/m2: the owner's scenario end to end, on the leave handlers.
describe("an approver who is away, back tomorrow", () => {
  const redirect: CoverRedirect = { coverLine: "Covering for Manager, away until 10/12.", fromName: "Manager", fromUserId: 2, notBackYet: false, source: "team_manager", toName: "Other manager", toUserId: 3, until: "2026-12-10" };

  it("tells the requester plainly, in the response, who the request goes to instead", async () => {
    actor = "staff";
    query.mockImplementation(async (_c, sql) => (sql.startsWith("INSERT dbo.LeaveRequests") ? [{ RequestId: 12 }] : []));
    jest.mocked(raiseApproval).mockResolvedValueOnce({ context: { coverRedirects: [redirect] }, notificationState: "sent" } as never);

    const response = await createLeaveRequest(req({ kind: "annual_leave", startDate: "2026-12-14", endDate: "2026-12-14", hours: 8 }), context);

    expect(response.jsonBody).toMatchObject({ coverNotices: ["Manager is on leave until Thursday 10 December. This goes to Other instead.", "Other has been told."], notified: true });
    const sent = jest.mocked(raiseApproval).mock.calls[0][1];
    expect(sent.userTargets).toEqual([2]);
    // The cover must be someone the leave rules accept as approver, never the requester.
    const person = (name: string, role: string, userId: number) => ({ email: null, name, role, userId });
    expect(sent.coverEligible?.(person("Other manager", "facilities_manager", 3))).toBe(true);
    expect(sent.coverEligible?.(person("CFO", "cfo", 4))).toBe(true);
    expect(sent.coverEligible?.(person("Accounts manager", "accounts_manager", 6))).toBe(false);
    expect(sent.coverEligible?.(person("Staff", "facilities", 1))).toBe(false);
  });

  it("still tells the requester who will decide it when the chase is switched off", async () => {
    actor = "staff";
    query.mockImplementation(async (_c, sql) => (sql.startsWith("INSERT dbo.LeaveRequests") ? [{ RequestId: 13 }] : []));
    jest.mocked(coverForSend).mockResolvedValueOnce({ redirects: [redirect], userIds: [3] });

    const response = await createLeaveRequest(req({ kind: "annual_leave", startDate: "2026-12-15", endDate: "2026-12-15", hours: 8 }), context);

    expect(response.jsonBody).toMatchObject({ coverNotices: ["Manager is on leave until Thursday 10 December. This goes to Other instead.", "Other has not been emailed. Tell them it is waiting under To review."], notified: false });
    expect(jest.mocked(coverForSend).mock.calls[0][1]).toEqual([2]);
    expect(jest.mocked(coverForSend).mock.calls[0][2]).toMatchObject({ senderUserId: 1, type: "leave_approval" });
  });

  it("lets the cover decide it, and nobody else who is not a named approver", async () => {
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [redirect], userIds: [3] });
    actor = "other";
    expect((await decideLeaveRequest(req(), context)).status).toBe(200);
    // The CFO is a possible approver by the leave rules but is not this request's cover.
    jest.clearAllMocks();
    actor = "cfo";
    roles = [AppRole.CFO];
    load.mockResolvedValue({ staff, links: [{ userId: 1, managerId: 2 }], revision: 2, updatedBy: "CFO", updatedAt: null });
    query.mockResolvedValue([{ RequestId: 9, UserId: 1, Status: "pending", Revision: 1 }]);
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [redirect], userIds: [3] });
    expect((await decideLeaveRequest(req(), context)).status).toBe(403);
  });

  it("keeps the cover's right to decide after the approver is back, from the redirect recorded when it was sent", async () => {
    // Nobody is away now: recomputing would say no. The row written at send time says Other manager was the cover.
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [], userIds: [2] });
    query.mockImplementation(async (_c, sql) =>
      sql.includes("FROM dbo.Escalations") ? [{ Context: JSON.stringify({ coverRedirects: [{ fromName: "Manager", toUserId: 3 }] }), TargetUserId: 3 }] : [{ RequestId: 9, UserId: 1, Status: "pending", Revision: 1 }],
    );
    actor = "other";
    expect((await decideLeaveRequest(req(), context)).status).toBe(200);
    // Somebody who was not recorded as the cover still cannot.
    actor = "cfo";
    roles = [AppRole.CFO];
    expect((await decideLeaveRequest(req(), context)).status).toBe(403);
  });

  it("refuses the old cover once the approver has taken it back, and lets the approver decide", async () => {
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [], userIds: [2] });
    const sqls: string[] = [];
    query.mockImplementation(async (_c, sql) => {
      if (!sql.includes("FROM dbo.Escalations")) return [{ RequestId: 9, UserId: 1, Status: "pending", Revision: 1 }];
      sqls.push(sql);
      // Take-back: the row now targets the approver (2) but still carries the recorded redirect to 3.
      return [{ Context: JSON.stringify({ coverRedirects: [{ fromName: "Manager", toUserId: 3 }] }), TargetUserId: 2 }];
    });
    actor = "other";
    expect((await decideLeaveRequest(req(), context)).status).toBe(403);
    expect(sqls[0]).toContain("Status IN ('open', 'acknowledged')");
    actor = "manager";
    expect((await decideLeaveRequest(req(), context)).status).toBe(200);
  });

  it("keeps a cover on a multi-approver request, whose live row has no target, while away and after the approver returns", async () => {
    query.mockImplementation(async (_c, sql) =>
      sql.includes("FROM dbo.Escalations") ? [{ Context: JSON.stringify({ coverRedirects: [{ fromName: "Manager", toUserId: 3 }] }), TargetUserId: null }] : [{ RequestId: 9, UserId: 1, Status: "pending", Revision: 1 }],
    );
    actor = "other";
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [redirect], userIds: [3] });
    expect((await decideLeaveRequest(req(), context)).status).toBe(200);
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [], userIds: [2] });
    expect((await decideLeaveRequest(req(), context)).status).toBe(200);
  });

  it("refuses a cover who is not someone the leave rules accept, before asking who covers", async () => {
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [redirect], userIds: [1] });
    actor = "staff";
    roles = [AppRole.USER];
    expect((await decideLeaveRequest(req(), context)).status).toBe(403);
    expect(coverForSend).not.toHaveBeenCalled();
  });

  it("never lets a requester approve their own leave, whoever covers", async () => {
    jest.mocked(coverForSend).mockResolvedValue({ redirects: [{ ...redirect, toUserId: 1 }], userIds: [1] });
    actor = "staff";
    query.mockResolvedValue([{ RequestId: 9, UserId: 1, Status: "pending", Revision: 1 }]);
    expect((await decideLeaveRequest(req(), context)).status).toBe(403);
    expect(audit).not.toHaveBeenCalled();
  });
});
