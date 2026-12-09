// Rule 4 (notes/m2): when someone's leave ended two or more business days ago and they have not signed in
// since, the nearest person above them who has signed in this past week (else their manager) is told once that cover is still in place and why.
// Once means once: migration 218's unique index on (person, leave end date) is the memory, so a re-run, a
// retry or a second timer instance writes nothing and sends nothing. Nothing moves: this only tells a person.
//
// Part of the cover timer, so it runs only in live mode (ABSENCE_COVER_ENABLED), never in the dry run. It does
// not exist while sign-in tracking is unavailable (nothing is "still out" then). A person nobody can be told
// about is left for the next run (no row is written), and a switched-off policy (cover.still_out) rolls the row
// back so the notice is sent once the policy is on.

import { TYPES, type Connection } from "tedious";
import { beginTransaction, commitTransaction, executeQuery, rollbackTransaction } from "../db";
import { raiseWithin } from "../escalation/engine";
import { EscalationError } from "../escalation/errors";
import { ABSENCE_STILL_OUT_SUBJECT } from "../escalation/adapters/absenceStillOut";
import { managerRoleFor, normaliseRole, ROLES } from "../escalation/roles";
import type { DirectoryUser } from "../escalation/types";
import type { StillOut } from "./absence";
import { adminRefusal } from "../moneyRules";
import { addDaysIso } from "../darwinDate";
import { COVER_ACTOR_NAME, type CoverContext, type ReportingLink } from "./types";

/** Business days that have finished since the leave ended, with no sign-in, before the manager is told. */
export const STILL_OUT_NOTICE_BUSINESS_DAYS = 2;
export const STILL_OUT_POLICY = "cover.still_out";

export interface StillOutNoticeReport {
  alreadyTold: number;
  noRecipient: number;
  policyOff: number;
  sent: number;
}

export const dueForNotice = (person: Pick<StillOut, "quietBusinessDays">): boolean => person.quietBusinessDays >= STILL_OUT_NOTICE_BUSINESS_DAYS;

/** "Signed in recently" for the notice: within this many days. */
export const NOTICE_RECENT_SIGN_IN_DAYS = 7;

export interface RecipientFacts {
  /** False when sign-ins cannot be trusted: the direct manager is told, as nothing can say who is around. */
  signInTracking: boolean;
  lastSeenOn: ReadonlyMap<number, string>;
  today: string;
}

/**
 * Who is told: the nearest person ABOVE them in the ladder (reporting-line manager first, then the roles up the
 * escalation ladder) who has signed in within NOTICE_RECENT_SIGN_IN_DAYS, walking up until one is found. Only when
 * nobody above has signed in recently, or sign-ins cannot be trusted, the direct manager (else the nearest person
 * who is in). Never the person themselves, never someone away, never admin.
 */
export function noticeRecipient(
  person: Pick<StillOut, "role" | "userId">,
  context: Pick<CoverContext, "absentIds" | "directory">,
  links: readonly ReportingLink[],
  facts: RecipientFacts = { lastSeenOn: new Map(), signInTracking: false, today: "" },
): DirectoryUser | null {
  const usable = (user: DirectoryUser | undefined): user is DirectoryUser =>
    user !== undefined && user.userId !== person.userId && !context.absentIds.has(user.userId) && !adminRefusal([user.role], false);
  const linked = links.find((link) => link.userId === person.userId);
  const manager = linked ? context.directory.find((user) => user.userId === linked.managerId) : undefined;
  const above: DirectoryUser[] = manager ? [manager] : [];
  let role = normaliseRole(person.role);
  for (let step = 0; step < 6 && role !== ROLES.director; step += 1) {
    role = managerRoleFor(role);
    above.push(...context.directory.filter((user) => normaliseRole(user.role) === role).sort((a, b) => a.userId - b.userId));
  }
  above.push(...context.directory.filter((user) => normaliseRole(user.role) === ROLES.director).sort((a, b) => a.userId - b.userId));
  const candidates = above.filter((user, index) => usable(user) && above.findIndex((other) => other.userId === user.userId) === index);
  if (facts.signInTracking) {
    const since = addDaysIso(facts.today, -NOTICE_RECENT_SIGN_IN_DAYS);
    const recent = candidates.find((user) => (facts.lastSeenOn.get(user.userId) ?? "") >= since && facts.lastSeenOn.has(user.userId));
    if (recent) return recent;
  }
  return (usable(manager) ? manager : undefined) ?? candidates[0] ?? null;
}

const ONCE_SQL = `INSERT dbo.CoverStillOutNotices (UserId, LeaveRequestId, LeaveEndDate, NotifiedUserId)
  OUTPUT INSERTED.NoticeId
  SELECT @UserId, @LeaveRequestId, @LeaveEndDate, @NotifiedUserId
   WHERE NOT EXISTS (SELECT 1 FROM dbo.CoverStillOutNotices WHERE UserId = @UserId AND LeaveEndDate = @LeaveEndDate)`;

export async function sendStillOutNotices(
  connection: Connection,
  input: { context: CoverContext; facts: RecipientFacts; links: readonly ReportingLink[]; max: number; stillOut: readonly StillOut[] },
): Promise<StillOutNoticeReport> {
  const report: StillOutNoticeReport = { alreadyTold: 0, noRecipient: 0, policyOff: 0, sent: 0 };
  for (const person of input.stillOut.filter(dueForNotice)) {
    if (report.sent >= input.max) break;
    const recipient = noticeRecipient(person, input.context, input.links, input.facts);
    if (!recipient) {
      report.noRecipient += 1;
      continue;
    }
    await beginTransaction(connection);
    try {
      const inserted = await executeQuery(connection, ONCE_SQL, [
        { name: "UserId", type: TYPES.Int, value: person.userId },
        { name: "LeaveRequestId", type: TYPES.Int, value: person.leaveRequestId },
        { name: "LeaveEndDate", type: TYPES.Date, value: new Date(`${person.endDate}T00:00:00Z`) },
        { name: "NotifiedUserId", type: TYPES.Int, value: recipient.userId },
      ]);
      if (inserted.length === 0) {
        await rollbackTransaction(connection);
        report.alreadyTold += 1;
        continue;
      }
      const raised = await raiseWithin(connection, {
        actor: { kind: "system", name: COVER_ACTOR_NAME },
        context: { deepLink: "/covering" },
        coverAtSend: false,
        policyKey: STILL_OUT_POLICY,
        skipConditionCheck: true,
        subjectId: String(inserted[0].NoticeId),
        subjectType: ABSENCE_STILL_OUT_SUBJECT,
        userTargets: [recipient.userId],
      });
      await commitTransaction(connection);
      report.sent += 1;
      await raised.announce().catch(() => undefined);
    } catch (error) {
      await rollbackTransaction(connection).catch(() => undefined);
      if (error instanceof EscalationError && (error.code === "policy_inactive" || error.code === "unknown_policy")) {
        report.policyOff += 1;
        continue;
      }
      throw error;
    }
  }
  return report;
}
