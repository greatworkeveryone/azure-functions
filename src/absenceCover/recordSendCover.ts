// The ledger half of cover at send time. coverForSend / coverizeTarget swap an away person for their cover as
// something is sent; this writes one CoverActions row per swap (action "reassigned", from the away person to the
// cover, the real item), so the person on leave sees it under "Covered while you're away", their manager sees it
// under Covering, and it can be taken back. It is the same ledger and the same take-back as the timer's moves.
//
// It is called inside the send's own transaction where the send has one, and it never blocks the send: a failed
// write is reported to Sentry and the send goes ahead (the same rule as coverForSend: the cover is a courtesy to
// the person on leave, not a gate on the work). Nothing is written when nobody could cover (the item stayed with
// the away person), when the people at a role level took it between them (no one person to take it back from),
// or when there is no item yet to point at.

import type { Connection } from "tedious";
import { Sentry } from "../sentry";
import { insertCoverAction } from "./coverActionStore";
import type { CoverRedirect } from "./sendCover";
import { COVER_ACTOR_NAME, type ItemType } from "./types";

export interface SentItem {
  dueAt?: Date | null;
  id: number | string;
  label: string;
  type: ItemType;
}

/** Who sent it: a person, or null for the system (the sweep moving a ladder up). */
export interface SentBy {
  name: string | null;
  userId: number | null;
}

const firstName = (name: string): string => name.trim().split(/\s+/)[0] || name;

export const isRecordable = (redirect: CoverRedirect): boolean => redirect.toUserId !== null && redirect.source !== null && redirect.source !== "same_level";

/** Returns how many rows were written. Never throws. */
export async function recordSendCover(connection: Connection, redirects: readonly CoverRedirect[], item: SentItem, by: SentBy): Promise<number> {
  let written = 0;
  for (const redirect of redirects.filter(isRecordable)) {
    try {
      const absence = redirect.absence ?? { kind: "planned" as const, ref: `leave:send-${redirect.fromUserId}`, returnDate: null };
      const away = firstName(redirect.fromName);
      await insertCoverAction(connection, {
        absenceKind: absence.kind,
        absenceRef: absence.ref,
        action: "reassigned",
        actor: by.userId === null && by.name === null ? { kind: "system" } : { kind: "user", userId: by.userId },
        actorName: by.name ?? COVER_ACTOR_NAME,
        dueAt: item.dueAt ?? null,
        fromUserId: redirect.fromUserId,
        importance: "medium",
        itemId: String(item.id),
        itemLabel: item.label,
        itemType: item.type,
        reasonCode: "sent_to_cover",
        reasonText: redirect.notBackYet ? `Sent to ${redirect.toName} because ${away} is not back from leave yet.` : `Sent to ${redirect.toName} while ${away} is on leave.`,
        returnDate: absence.returnDate,
        runId: null,
        toUserId: redirect.toUserId,
      });
      written += 1;
    } catch (error) {
      Sentry.captureException(error, { extra: { context: "cover at send time: could not write the ledger row", itemId: String(item.id), itemType: item.type } });
    }
  }
  return written;
}
