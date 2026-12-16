// Cover at the moment of sending (notes/m2). Anything sent, assigned or escalated to a named person who is
// away goes to their cover right then, not at the next timer run: the cover they nominated for the absence,
// else their reporting manager, else their team manager, else up the escalation ladder (resolveCover.ts, the
// same order the timer uses). There is one path and no choice: the sender is never asked whether to hold it
// for the absent person, and is always told who got it and why (`senderText`).
//
// "Away" here is leave only: approved leave covering today, or leave that has ended but whose owner has not
// yet signed in since (absence.ts StillOut). A person who has merely not opened the app is not redirected.
// Nothing moves back by itself: the redirect is written onto what was sent (its history) and stays until the
// work is finished or the returned person takes it back themselves (handback.ts).
//
// Pure planning (`planSendCover`) is separate from the read (`loadSendCover`) so it is tested without SQL. The
// read never blocks a send: when it fails the send goes ahead unredirected and the failure is reported.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "../db";
import type { Capability } from "../action-roles";
import type { DirectoryUser } from "../escalation/types";
import { Sentry } from "../sentry";
import { displayDate, displayDay } from "./absence";
import { loadAbsences, type Absences } from "./view";
import { resolveCover } from "./resolveCover";
import type { AbsentPerson, CoverContext, CoverItem, CoverSource, ItemType } from "./types";

export interface AwayNow {
  /** Last day of the recorded leave, run on through leave booked straight after it. */
  endDate: string;
  /** Still counted as away because they have not signed in since the leave ended. */
  notBackYet: boolean;
  person: AbsentPerson;
}

/** What the cover must be able to do, and who may not be it, for one send. */
export interface SendNeed {
  capability?: Capability | null;
  /** Extra rule on who may take it (a leave request: someone the leave rules accept as approver). */
  eligible?: (person: DirectoryUser) => boolean;
  label?: string;
  minRole?: string | null;
  /** Whoever is sending: never their own cover (separation of duties; a leave request's owner never approves it). */
  senderUserId: number | null;
  type?: ItemType;
}

/** One redirect, as written into the item's history and onto the sender's screen. */
export interface CoverRedirect {
  /** The absence this redirect came from, for the ledger row written at send time (not kept on the item's context). */
  absence?: { kind: AbsentPerson["kind"]; ref: string; returnDate: string | null };
  /** The cover's side, as a sentence for the history: "Covering for Fay, away until 30/10." */
  coverLine: string;
  fromName: string;
  fromUserId: number;
  notBackYet: boolean;
  /** Null when nobody could take it: it stayed with the away person. `same_level`: others at the same role level are in. */
  source: CoverSource | "same_level" | null;
  toName: string | null;
  toUserId: number | null;
  /** The last day of the recorded leave (YYYY-MM-DD). */
  until: string;
}

export interface SendCover {
  away: ReadonlyMap<number, AwayNow>;
  context: CoverContext;
  /** False when sign-ins cannot be trusted: a person counts as back from their leave end date alone. */
  signInTracking: boolean;
}

export interface SendCoverPlan {
  redirects: CoverRedirect[];
  userIds: number[];
}

const firstName = (name: string): string => name.trim().split(/\s+/)[0] || name;

/** "Fay is on leave until Mon 14 Dec. This goes to Max instead." The words the sender reads: first names, no sign-in facts. */
export function senderText(redirect: CoverRedirect, what?: string): string {
  const from = firstName(redirect.fromName);
  const state = redirect.notBackYet ? `${from} is not back from leave yet` : `${from} is on leave until ${displayDay(redirect.until)}`;
  if (redirect.toName === null) return `${state}, and nobody is free to cover, so it stays with ${from} and a manager will see it.`;
  return `${state}. ${what ?? "This"} ${what ? "went" : "goes"} to ${redirect.source === "same_level" ? redirect.toName : firstName(redirect.toName)} instead.`;
}

/** The cover's line on the item: why it is with them. Never the kind of leave and never a sign-in date. */
export function coverLine(fromName: string, until: string, notBackYet: boolean): string {
  const first = firstName(fromName);
  return notBackYet ? `Covering for ${first}.` : `Covering for ${first}, away until ${displayDay(until)}.`;
}

export function toAwayMap(absences: Pick<Absences, "absent" | "stillOut">): Map<number, AwayNow> {
  const away = new Map<number, AwayNow>();
  for (const person of absences.absent) {
    if (person.kind === "inactive" || person.endDate === null) continue;
    away.set(person.userId, { endDate: person.endDate, notBackYet: false, person });
  }
  for (const still of absences.stillOut) {
    away.set(still.userId, {
      endDate: still.endDate,
      notBackYet: true,
      person: {
        endDate: still.endDate,
        kind: "planned",
        lastSeenOn: still.lastSeenOn,
        leaveKind: null,
        leaveRequestId: still.leaveRequestId,
        name: still.name,
        quietBusinessDays: still.quietBusinessDays,
        reason: `Not back yet after leave that ended ${displayDate(still.endDate)}`,
        reasonCode: "planned_leave",
        ref: `leave:${still.leaveRequestId}`,
        returnDate: null,
        role: still.role,
        startDate: still.startDate,
        userId: still.userId,
      },
    });
  }
  return away;
}

export async function loadSendCover(connection: Connection, now: Date = new Date()): Promise<SendCover> {
  const absences = await loadAbsences(connection, { now });
  return { away: toAwayMap(absences), context: absences.context, signInTracking: absences.signInTracking };
}

function itemFor(userId: number, need: SendNeed): CoverItem {
  return {
    capability: need.capability ?? null,
    deepLink: "",
    detail: {},
    dueAt: null,
    id: "send",
    importance: "medium",
    importanceCode: "default",
    isTest: false,
    label: need.label ?? "Something sent to them",
    minRole: need.minRole ?? null,
    money: null,
    move: "none",
    onlyIf: need.eligible,
    ownerUserId: userId,
    personal: false,
    raisedByUserId: need.senderUserId,
    type: need.type ?? "decision_request",
  };
}

/** Where one named person's work goes: themselves when they are in, else their cover. Null when they are in. */
export function redirectOne(cover: SendCover, userId: number, need: SendNeed): CoverRedirect | null {
  const info = cover.away.get(userId);
  if (!info) return null;
  const resolution = resolveCover(itemFor(userId, need), info.person, cover.context);
  const absence = { kind: info.person.kind, ref: info.person.ref, returnDate: info.person.returnDate };
  const base = { absence, coverLine: coverLine(info.person.name, info.endDate, info.notBackYet), fromName: info.person.name, fromUserId: userId, notBackYet: info.notBackYet, until: info.endDate };
  return resolution.found
    ? { ...base, source: resolution.source, toName: resolution.name, toUserId: resolution.userId }
    : { ...base, source: null, toName: null, toUserId: null };
}

/** The people a send is for, with every away person swapped for their cover (once each, never looping). */
export function planSendCover(cover: SendCover, userIds: readonly number[], need: SendNeed): SendCoverPlan {
  const redirects: CoverRedirect[] = [];
  const out: number[] = [];
  for (const id of userIds) {
    const redirect = redirectOne(cover, id, need);
    if (redirect === null) {
      if (!out.includes(id)) out.push(id);
      continue;
    }
    redirects.push(redirect);
    const target = redirect.toUserId ?? id;
    if (!out.includes(target)) out.push(target);
  }
  return { redirects, userIds: out };
}

/** The read and the plan in one, for a handler with one or a few named people. A failed read sends unredirected. */
export async function coverForSend(connection: Connection, userIds: readonly number[], need: SendNeed, now?: Date): Promise<SendCoverPlan> {
  if (userIds.length === 0) return { redirects: [], userIds: [] };
  try {
    return planSendCover(await loadSendCover(connection, now), userIds, need);
  } catch (error) {
    Sentry.captureException(error, { extra: { context: "cover at send time: could not read who is away" } });
    return { redirects: [], userIds: [...userIds] };
  }
}

/** The sender's sentences, one per redirect. */
export const senderNotices = (redirects: readonly CoverRedirect[]): string[] => redirects.map((redirect) => senderText(redirect));

/**
 * The line after the sender's sentences that says whether the cover knows: "Bea has been told." or, when nobody could be
 * emailed, "Bea has not been emailed. Tell them it is waiting under To review." Null when nothing went to a cover.
 */
export function coverToldLine(redirects: readonly Pick<CoverRedirect, "source" | "toName">[], notified: boolean): string | null {
  const names = [...new Set(redirects.filter((redirect) => redirect.toName !== null && redirect.source !== "same_level").map((redirect) => firstName(redirect.toName as string)))];
  if (names.length === 0) return null;
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return notified ? `${who} ${names.length === 1 ? "has" : "have"} been told.` : `${who} ${names.length === 1 ? "has" : "have"} not been emailed. Tell them it is waiting under To review.`;
}

/** The redirects a row stored in its context, in the shape coverToldLine reads. */
export function storedRedirects(context: Record<string, unknown> | null | undefined): Pick<CoverRedirect, "source" | "toName">[] {
  const list = context?.coverRedirects;
  if (!Array.isArray(list)) return [];
  return list.map((entry) => ({ source: ((entry as Partial<CoverRedirect> | null)?.source ?? null) as CoverRedirect["source"], toName: typeof (entry as Partial<CoverRedirect> | null)?.toName === "string" ? ((entry as CoverRedirect).toName) : null }));
}

/** The sender's sentences from a row's stored redirects (context.coverRedirects). */
export function noticesFromContext(context: Record<string, unknown> | null | undefined): string[] {
  const list = context?.coverRedirects;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const item = entry as Partial<CoverRedirect> | null;
    if (!item || typeof item.fromName !== "string" || typeof item.until !== "string") return [];
    return [senderText({ coverLine: "", fromName: item.fromName, fromUserId: Number(item.fromUserId), notBackYet: item.notBackYet === true, source: item.source ?? null, toName: typeof item.toName === "string" ? item.toName : null, toUserId: typeof item.toUserId === "number" ? item.toUserId : null, until: item.until })];
  });
}

/**
 * The people a thing was sent to as a cover, as recorded on its live escalation rows (open or acknowledged) that still
 * target them. They keep the right to act on it after the away person returns, until the returned person takes it back
 * (notes/m2, rule 5): a take-back moves the row's target, so the old cover drops out here.
 */
export async function recordedCoverIds(connection: Connection, subjectType: string, subjectId: string): Promise<number[]> {
  const rows = await executeQuery(connection, "SELECT Context, TargetUserId FROM dbo.Escalations WHERE SubjectType = @SubjectType AND SubjectId = @SubjectId AND Status IN ('open', 'acknowledged')", [
    { name: "SubjectType", type: TYPES.NVarChar, value: subjectType },
    { name: "SubjectId", type: TYPES.NVarChar, value: subjectId },
  ]);
  const ids = new Set<number>();
  for (const row of rows) {
    let context: unknown = null;
    try {
      context = typeof row.Context === "string" ? JSON.parse(row.Context) : null;
    } catch {
      continue;
    }
    for (const redirect of Array.isArray((context as { coverRedirects?: unknown } | null)?.coverRedirects) ? ((context as { coverRedirects: { toUserId?: unknown }[] }).coverRedirects) : []) {
      // Only while the row is live and still aimed at that cover (a NULL target, as on multi-approver leave rows, counts as still aimed): a take-back moves TargetUserId and leaves the recorded redirect.
      if (typeof redirect?.toUserId === "number" && (row.TargetUserId == null || Number(row.TargetUserId) === redirect.toUserId)) ids.add(redirect.toUserId);
    }
  }
  return [...ids];
}
