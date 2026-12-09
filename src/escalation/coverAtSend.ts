// Cover at the moment an escalation is written (notes/m2, rule 1): the people it goes to are checked against
// who is away right now (absenceCover/sendCover.ts), and an away person is replaced by their cover before the
// row is inserted and before anybody is emailed, not at the next timer run. Used by `raise` (a named approver,
// a named decision-maker, a level's people) and by `escalateFurther`, which the sweep also calls, so a ladder
// that moves up on a timer lands on someone who is in too.
//
// The redirects are kept on the row (context.coverRedirects: both names, the day, the line the cover reads)
// and in the ledger row, and the sender gets them back (the response, the preview). A named away person who
// has no cover at all keeps the row (the existing fallback), and the redirect says so.

import { loadSendCover, planSendCover, redirectOne, type CoverRedirect, type SendCover, type SendNeed } from "../absenceCover/sendCover";
import { Sentry } from "../sentry";
import type { Connection } from "tedious";
import { normaliseRole } from "./roles";
import type { ResolvedTarget } from "./ladder";
import type { DirectoryUser } from "./types";

export interface CoverizedTarget {
  /** People at a role level who are away and so left out of who is told. */
  awayUserIds: number[];
  redirects: CoverRedirect[];
  target: ResolvedTarget;
}

/** Null when nobody is away, or the read failed (the send goes ahead unredirected and the failure is reported). */
export async function loadCoverQuietly(connection: Connection, now: Date): Promise<SendCover | null> {
  try {
    const cover = await loadSendCover(connection, now);
    return cover.away.size === 0 ? null : cover;
  } catch (error) {
    Sentry.captureException(error, { extra: { context: "cover at send time: could not read who is away" } });
    return null;
  }
}

/** The named people of a send, with away ones replaced by their cover. */
export function coverNamed(cover: SendCover | null, userIds: readonly number[], need: SendNeed): { redirects: CoverRedirect[]; userIds: number[] } {
  return cover ? planSendCover(cover, userIds, need) : { redirects: [], userIds: [...userIds] };
}

const byUserId = (users: readonly DirectoryUser[], id: number): DirectoryUser | undefined => users.find((user) => user.userId === id);

/** Applies cover to the resolved target: one picked person, or a level's people. */
export function coverizeTarget(cover: SendCover | null, target: ResolvedTarget, need: SendNeed): CoverizedTarget {
  const unchanged: CoverizedTarget = { awayUserIds: [], redirects: [], target };
  if (!cover) return unchanged;
  const roleNeed: SendNeed = { ...need, minRole: need.minRole ?? target.role };

  if (target.targetUserId !== null) {
    const redirect = redirectOne(cover, target.targetUserId, need);
    if (!redirect) return unchanged;
    const person = redirect.toUserId === null ? undefined : byUserId(cover.context.directory, redirect.toUserId);
    if (!person) return { ...unchanged, redirects: [redirect] };
    return { awayUserIds: [], redirects: [redirect], target: { ...target, role: normaliseRole(person.role) || target.role, targetUserId: person.userId, users: [person] } };
  }

  const away = target.users.filter((user) => cover.away.has(user.userId));
  if (away.length === 0) return unchanged;
  const inside = target.users.filter((user) => !cover.away.has(user.userId));
  if (inside.length > 0) {
    // Others at the level are in: they take it. The away ones are left out of who is told, and the sender is told so.
    const names = inside.slice(0, 3).map((user) => user.name).join(", ") + (inside.length > 3 ? ` +${inside.length - 3} more` : "");
    const redirects = away.map((user): CoverRedirect => {
      const info = cover.away.get(user.userId)!;
      const base = redirectOne(cover, user.userId, roleNeed)!;
      return { ...base, source: "same_level", toName: names, toUserId: inside[0].userId, coverLine: base.coverLine, notBackYet: info.notBackYet };
    });
    return { awayUserIds: away.map((user) => user.userId), redirects, target: { ...target, users: inside } };
  }
  // Everyone at the level is away: each one's own cover, the first of them named.
  const redirects = away.map((user) => redirectOne(cover, user.userId, roleNeed)!);
  const covers = [...new Set(redirects.flatMap((redirect) => (redirect.toUserId === null ? [] : [redirect.toUserId])))]
    .map((id) => byUserId(cover.context.directory, id))
    .filter((user): user is DirectoryUser => user !== undefined);
  if (covers.length === 0) return { ...unchanged, redirects };
  return { awayUserIds: [], redirects, target: { ...target, role: normaliseRole(covers[0].role) || target.role, targetUserId: covers[0].userId, users: covers } };
}

/** What a row's context carries: read back by the cover's screen and the history. */
export function redirectContext(redirects: readonly CoverRedirect[], awayUserIds: readonly number[]): Record<string, unknown> {
  return {
    ...(redirects.length > 0 ? { coverRedirects: redirects.map(({ coverLine, fromName, fromUserId, notBackYet, source, toName, toUserId, until }) => ({ coverLine, fromName, fromUserId, notBackYet, source, toName, toUserId, until })) } : {}),
    ...(awayUserIds.length > 0 ? { awayUserIds: [...awayUserIds] } : {}),
  };
}
