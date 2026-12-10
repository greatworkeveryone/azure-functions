// The in-app notice to a cover (policy cover.moved, the absence_cover adapter). Raised
// inside the move's transaction, so the move, its ledger row and its notice commit or
// roll back together; the email (if mail is set up) goes out after the commit, through
// the existing escalation notifier, which honours DEV_EMAIL_OVERRIDE and never throws
// for a failed send. A policy an admin has switched off means no notice, not no move.

import type { Connection } from "tedious";
import { ABSENCE_COVER_SUBJECT } from "../../escalation/adapters/absenceCover";
import { ABSENCE_SENDER_TOLD_SUBJECT } from "../../escalation/adapters/absenceSenderTold";
import { ABSENCE_TAKEN_BACK_SUBJECT } from "../../escalation/adapters/absenceTakenBack";
import { raiseWithin } from "../../escalation/engine";
import { EscalationError } from "../../escalation/errors";
import { COVER_ACTOR_NAME } from "../types";

const COVER_NOTICE_POLICY = "cover.moved";

export interface NoticeInput {
  coverActionId: number;
  deepLink: string;
  toUserId: number;
}

/** Returns a function that sends the notice's email after the caller has committed. */
export async function raiseCoverNotice(connection: Connection, input: NoticeInput): Promise<() => Promise<void>> {
  try {
    const raised = await raiseWithin(connection, {
      actor: { kind: "system", name: COVER_ACTOR_NAME },
      context: { deepLink: input.deepLink },
      coverAtSend: false,
      policyKey: COVER_NOTICE_POLICY,
      skipConditionCheck: true,
      subjectId: String(input.coverActionId),
      subjectType: ABSENCE_COVER_SUBJECT,
      userTargets: [input.toUserId],
    });
    return async () => {
      await raised.announce();
    };
  } catch (error) {
    if (error instanceof EscalationError && error.code === "policy_inactive") return async () => undefined;
    throw error;
  }
}

export interface SenderNoticeInput {
  coverActionId: number;
  deepLink: string;
  senderUserId: number;
}

/**
 * The original sender is told once, in the app, that what they sent went to a cover (notes/m2: never a silent
 * redirect). Raised inside the move's transaction; the email goes out after the commit. A switched-off policy means
 * no notice, not no move.
 */
export async function raiseSenderNotice(connection: Connection, input: SenderNoticeInput): Promise<() => Promise<void>> {
  try {
    const raised = await raiseWithin(connection, {
      actor: { kind: "system", name: COVER_ACTOR_NAME },
      context: { deepLink: input.deepLink },
      coverAtSend: false,
      policyKey: "cover.sender_told",
      skipConditionCheck: true,
      subjectId: String(input.coverActionId),
      subjectType: ABSENCE_SENDER_TOLD_SUBJECT,
      userTargets: [input.senderUserId],
    });
    return async () => {
      await raised.announce();
    };
  } catch (error) {
    if (error instanceof EscalationError && (error.code === "policy_inactive" || error.code === "unknown_policy")) return async () => undefined;
    throw error;
  }
}

export interface TakenBackNoticeInput {
  coverUserId: number;
  deepLink: string;
  /** The taken_back ledger row. */
  takenBackActionId: number;
}

/**
 * The cover is told once, in the app, that what she was covering was taken back by the person it was for (otherwise
 * the item just vanishes from her list). Raised inside the take-back's transaction; the email goes out after the
 * commit. A switched-off or not-yet-seeded policy means no notice, not no take-back.
 */
export async function raiseTakenBackNotice(connection: Connection, input: TakenBackNoticeInput): Promise<() => Promise<void>> {
  try {
    const raised = await raiseWithin(connection, {
      actor: { kind: "system", name: COVER_ACTOR_NAME },
      context: { deepLink: input.deepLink },
      coverAtSend: false,
      policyKey: "cover.taken_back",
      skipConditionCheck: true,
      subjectId: String(input.takenBackActionId),
      subjectType: ABSENCE_TAKEN_BACK_SUBJECT,
      userTargets: [input.coverUserId],
    });
    return async () => {
      await raised.announce();
    };
  } catch (error) {
    if (error instanceof EscalationError && (error.code === "policy_inactive" || error.code === "unknown_policy")) return async () => undefined;
    throw error;
  }
}
