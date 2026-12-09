import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import {
  authorizeWrite,
  badRequest,
  conflict,
  inTransaction,
  readJsonBody,
  txFail,
  txOk,
} from "../assetRegisterSupport";
import { eligibleManager, LEAVE_READ_ROLES, leaveApprovers, validRevision } from "../leavePolicy";
import { coverForSend, recordedCoverIds } from "../absenceCover/sendCover";
import { loadPeople, peopleAudit } from "../peopleWorkflow";
import { APPROVAL_POLICIES, APPROVAL_SUBJECTS } from "../escalation/approvals/policies";
import { concludeApproval } from "../escalation/approvals/raise";
import { ledgerUserActor } from "../ledger/actor";
import { closeConnection, createRequestConnection, executeQuery } from "../db";
export async function decideLeaveRequest(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const auth = await authorizeWrite(request, LEAVE_READ_ROLES);
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(request);
  if (
    !body ||
    !Number.isInteger(body.id) ||
    Number(body.id) <= 0 ||
    Number(body.id) > 2147483647 ||
    !validRevision(body.revision) ||
    !["approve", "decline", "withdraw"].includes(String(body.action)) ||
    typeof body.note !== "string" ||
    body.note.length > 500
  )
    return badRequest("Request, revision, action and note required");
  if (body.action === "decline" && !body.note.trim()) return badRequest("Give a short reason for declining");
  const note = body.note.trim();
  let connection;
  try {
    connection = await createRequestConnection(auth.token);
    const conn = connection;
    const held: { decider?: { id: number; role: string } } = {};
    const result = await inTransaction(conn, async () => {
      const data = await loadPeople(conn, true),
        self = data.staff.find((person) => person.oid === auth.caller.oid);
      const params = [{ name: "Id", type: TYPES.Int, value: body.id }];
      const row = (
        await executeQuery(
          conn,
          "SELECT UserId,Status,Revision FROM dbo.LeaveRequests WITH (UPDLOCK,HOLDLOCK) WHERE RequestId=@Id",
          params,
        )
      )[0];
      if (!row) return txFail({ status: 404, jsonBody: { error: "Request unavailable" } });
      const owner = data.staff.find((person) => person.id === row.UserId),
        own = self?.id === row.UserId;
      // The approvers the leave rules name, or the cover of one who is away right now (notes/m2, rule 1): the request
      // was sent to that cover, so the cover may decide it. Never the person who asked (rule 8): eligibleManager
      // refuses the owner, and the cover choice refuses the requester as sender.
      let mayDecide = false;
      if (self && owner && body.action !== "withdraw" && self.id !== owner.id) {
        const approvers = leaveApprovers(owner, data.staff, data.links);
        mayDecide = approvers.some((person) => person.id === self.id);
        // A request that was sent to a cover stays theirs to decide after the approver returns, until the approver
        // takes it back: the redirect recorded when it was sent is honoured, not recomputed from who is away now.
        if (!mayDecide && eligibleManager(owner, self)) {
          mayDecide = (await recordedCoverIds(conn, APPROVAL_SUBJECTS.leave, String(body.id)).catch((): number[] => [])).includes(self.id);
        }
        if (!mayDecide && eligibleManager(owner, self)) {
          const plan = await coverForSend(conn, approvers.map((person) => person.id), {
            eligible: (person) => eligibleManager(owner, { id: person.userId, name: person.name, oid: "", role: person.role }),
            senderUserId: owner.id,
            type: "leave_approval",
          });
          mayDecide = plan.redirects.some((redirect) => redirect.toUserId === self.id);
        }
      }
      if (!self || (body.action === "withdraw" ? !own : !mayDecide))
        return txFail({ status: 403, jsonBody: { error: "You cannot make this decision" } });
      if (row.Revision !== body.revision) return txFail(conflict("Request changed. Reload before deciding."));
      if (
        body.action === "withdraw" ? !["pending", "approved"].includes(row.Status) : row.Status !== "pending"
      )
        return txFail(conflict("This request is no longer available for that action"));
      const status =
        body.action === "approve" ? "approved" : body.action === "decline" ? "declined" : "withdrawn";
      await executeQuery(
        conn,
        "UPDATE dbo.LeaveRequests SET Status=@Status,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME(),DecidedBy=@Actor,DecisionNote=@Note WHERE RequestId=@Id",
        [
          ...params,
          { name: "Status", type: TYPES.NVarChar, value: status },
          { name: "Actor", type: TYPES.NVarChar, value: auth.caller.name },
          { name: "Note", type: TYPES.NVarChar, value: note },
        ],
      );
      await peopleAudit(conn, auth.caller, "leave", Number(body.id), String(body.action), row, {
        status,
        reportingRevision: data.revision,
      });
      held.decider = { id: self.id, role: self.role };
      return txOk({ saved: true, status });
    });
    if (!result.ok) return result.response;
    // The decision has committed: end the approvers' escalation with it. The requester is told by the engine
    // (the resolved notice to whoever raised it) when the policy is on, and sees the status on My leave either way.
    const by = held.decider;
    if (by) {
      await concludeApproval(conn, {
        actor: ledgerUserActor({ name: auth.caller.name, roles: [by.role], userId: by.id }),
        code: result.value.status === "approved" ? "approved" : result.value.status === "declined" ? "declined" : "withdrawn",
        log: (message) => context.warn(message),
        note: note || null,
        policyKeys: [APPROVAL_POLICIES.leave],
        subjectId: String(body.id),
        subjectType: APPROVAL_SUBJECTS.leave,
        withdrawn: body.action === "withdraw",
      });
    }
    return { status: 200, jsonBody: { saved: true } };
  } catch (error) {
    context.error("Leave decision failed", error);
    return { status: 500, jsonBody: { error: "Could not record the leave decision" } };
  } finally {
    if (connection) closeConnection(connection);
  }
}
app.http("decideLeaveRequest", { methods: ["POST"], authLevel: "anonymous", handler: decideLeaveRequest });
