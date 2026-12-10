// Who is away today, and why. Pure: dates are Darwin calendar dates ("YYYY-MM-DD"),
// the clock and the holiday calendar come in as arguments.
//
//   planned     approved leave covering today, approved BEFORE its start date
//   unplanned   approved leave covering today that was approved on or after its
//               start date: sick or personal leave booked on the day or after,
//               or any leave nobody knew about in advance
//   inactive    no sign-in for ABSENCE_INACTIVITY_DAYS completed business days,
//               while not on leave. Only when access logging is on; and only for
//               someone the log has seen at least once (nobody is called away
//               because the log never saw them)
//
// Leave booked straight after leave (the next business day, or the same day)
// continues it, so the return date is after the last of the run. The return date
// is the first business day after the leave ends: weekends are skipped, and so
// are the holidays in ESCALATION_HOLIDAYS when that is set (Floorplan has no
// public-holiday calendar of its own yet).
//
// What kind of leave it is never reaches the words: they are written to the permanent
// ledger, and a person's kind of leave (a sick day) is theirs.
//
// "Approved before the start" uses the leave request's last change time as the
// approval time: an approved request is only ever changed to withdraw it.

import { addBusinessDays, isBusinessDay, previousBusinessDay, type Holidays } from "../escalation/businessTime";
import { addDaysIso } from "../darwinDate";
import type { AbsentPerson } from "./types";

/**
 * The only words about an absence that other people read: a job's history, a decision's comment,
 * an escalation's note, an email's assignment reason. First name, and the day they are back when
 * known; never the kind of absence (planned or not, which implies sick leave) and never a sign-in
 * date. The detail stays in the ledger and on the manager's Covering screen.
 */
export function neutralReason(person: { name: string; returnDate: string | null }): string {
  const first = person.name.trim().split(/\s+/)[0] || "them";
  if (person.returnDate === null) return `Covering while ${first} is unavailable`;
  return `Covering while ${first} is away until ${displayDay(person.returnDate)}`;
}

export interface LeaveFact {
  /** Darwin date the request was approved (its last change). */
  approvedOn: string;
  endDate: string;
  /** Total hours requested, as booked. */
  hours: number;
  kind: string;
  requestId: number;
  startDate: string;
  userId: number;
}

export interface StaffFact {
  name: string;
  role: string;
  userId: number;
}

/** DD/MM/YYYY, as the screens write dates. */
export function displayDate(iso: string): string {
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Monday 14 December": the one way a day is written in words other people read (the same as the screens' formatDay). */
export function displayDay(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${DAY_NAMES[weekday]} ${day} ${MONTH_NAMES[month - 1]}`;
}

/** The first business day after `endDate`. */
export function returnDateAfter(endDate: string, holidays: Holidays): string {
  return addBusinessDays(endDate, 1, holidays);
}

/** Business days strictly between the day last seen and today: the days that finished with no sign-in. */
export function quietBusinessDays(lastSeenOn: string, today: string, holidays: Holidays): number {
  let count = 0;
  for (let day = addDaysIso(lastSeenOn, 1); day < today; day = addDaysIso(day, 1)) {
    if (isBusinessDay(day, holidays)) count += 1;
  }
  return count;
}

/** The leave covering today, run on through leave that follows it straight away. */
/** Single-day leave under this many hours (a dentist's hour) leaves the person in: not an absence. */
const PART_DAY_HOURS = 4;
const isPartDay = (leave: LeaveFact): boolean => leave.startDate === leave.endDate && leave.hours < PART_DAY_HOURS;

function leaveRun(person: LeaveFact[], today: string, holidays: Holidays): { covering: LeaveFact; end: string } | null {
  const covering = person
    .filter((leave) => leave.startDate <= today && today <= leave.endDate)
    .sort((a, b) => b.endDate.localeCompare(a.endDate) || b.requestId - a.requestId)[0];
  if (!covering) return null;
  let end = covering.endDate;
  for (;;) {
    const back = returnDateAfter(end, holidays);
    const next = person
      .filter((leave) => leave.startDate <= back && leave.endDate > end)
      .sort((a, b) => b.endDate.localeCompare(a.endDate))[0];
    if (!next) return { covering, end };
    end = next.endDate;
  }
}

function onLeave(staff: StaffFact, run: { covering: LeaveFact; end: string }, holidays: Holidays): AbsentPerson {
  const { covering } = run;
  const planned = covering.approvedOn < covering.startDate;
  return {
    endDate: run.end,
    kind: planned ? "planned" : "unplanned",
    lastSeenOn: null,
    leaveKind: covering.kind,
    leaveRequestId: covering.requestId,
    name: staff.name,
    quietBusinessDays: null,
    reason: planned ? `On leave until ${displayDate(run.end)}` : `Away on leave that was not planned, until ${displayDate(run.end)}`,
    reasonCode: planned ? "planned_leave" : "unplanned_leave",
    ref: `leave:${covering.requestId}`,
    returnDate: returnDateAfter(run.end, holidays),
    role: staff.role,
    startDate: covering.startDate,
    userId: staff.userId,
  };
}

/**
 * Someone whose recorded leave has ended but who is not yet counted as back. Back means BOTH: today is past
 * the end of the recorded leave AND they have signed in since that end date. Leave is often extended and the
 * paperwork follows later, and signing in during leave (a quick look) is not a return, so until both hold
 * their cover keeps receiving their new work. Only judged while the sign-in log can be trusted (see
 * `inactivityReason`); when it cannot, "back" falls back to the leave end date alone.
 */
export interface StillOut {
  endDate: string;
  lastSeenOn: string | null;
  leaveRequestId: number;
  name: string;
  /** Business days that have finished since the leave ended with no sign-in. */
  quietBusinessDays: number;
  role: string;
  startDate: string;
  userId: number;
}

/** How far back an ended leave is looked at for "not back yet". */
export const STILL_OUT_LOOKBACK_DAYS = 45;

/** The one place that says whether a person has returned from ended leave. Pure. */
export function hasReturned(endDate: string, lastSeenOn: string | undefined): boolean {
  return lastSeenOn !== undefined && lastSeenOn > endDate;
}

export interface DetectInput {
  /** Darwin date of the newest access-log event of anyone: how we tell the log is still being written. Null when there is none. */
  accessLogNewestOn: string | null;
  accessLoggingOn: boolean;
  holidays: Holidays;
  inactivityDays: number;
  /** Darwin date each person was last seen, by user id. */
  lastSeenOn: ReadonlyMap<number, string>;
  leaves: readonly LeaveFact[];
  staff: readonly StaffFact[];
  today: string;
}

export interface Detection {
  absent: AbsentPerson[];
  /** False when access logging is off or its log looks stale: no one can be called inactive. */
  inactivityAvailable: boolean;
  /** Why inactivity is unavailable: switched off, or no sign-in by anyone since before the last business day. */
  inactivityReason: "off" | "stale" | null;
  /** Not on leave and not seen at all in the trusted log's window: not away, but not to be chosen as a cover. */
  dormantIds: number[];
  /** Whether sign-ins can say someone is back. False: a person is back once their leave end date has passed (the fallback). */
  signInTracking: boolean;
  /** Leave ended, not signed in since: still counted as away for new work, never moved by the timer. */
  stillOut: StillOut[];
}

/**
 * The log is trusted only while somebody, anybody, has signed in since the last business day. If
 * logging was off for a while, or writes fail quietly, every sign-in looks old at once and the whole
 * office would look inactive.
 */
function inactivityReason(input: DetectInput): Detection["inactivityReason"] {
  if (!input.accessLoggingOn) return "off";
  const lastBusinessDay = previousBusinessDay(addDaysIso(input.today, -1), input.holidays);
  return input.accessLogNewestOn === null || input.accessLogNewestOn < lastBusinessDay ? "stale" : null;
}

export function detectAbsences(input: DetectInput): Detection {
  const absent: AbsentPerson[] = [];
  const reason = inactivityReason(input);
  const dormantIds: number[] = [];
  const stillOut: StillOut[] = [];
  for (const staff of input.staff) {
    const mine = input.leaves.filter((leave) => leave.userId === staff.userId && !isPartDay(leave));
    const run = leaveRun(mine, input.today, input.holidays);
    if (run) {
      absent.push(onLeave(staff, run, input.holidays));
      continue;
    }
    const lastSeen = input.lastSeenOn.get(staff.userId);
    if (reason !== null) continue;
    const ended = mine
      .filter((leave) => leave.endDate < input.today)
      .sort((a, b) => b.endDate.localeCompare(a.endDate) || b.requestId - a.requestId)[0];
    if (ended && !hasReturned(ended.endDate, lastSeen)) {
      stillOut.push({
        endDate: ended.endDate,
        lastSeenOn: lastSeen ?? null,
        leaveRequestId: ended.requestId,
        name: staff.name,
        quietBusinessDays: quietBusinessDays(ended.endDate, input.today, input.holidays),
        role: staff.role,
        startDate: ended.startDate,
        userId: staff.userId,
      });
      continue;
    }
    if (lastSeen === undefined) {
      dormantIds.push(staff.userId);
      continue;
    }
    const quiet = quietBusinessDays(lastSeen, input.today, input.holidays);
    if (quiet < input.inactivityDays) continue;
    absent.push({
      endDate: null,
      kind: "inactive",
      lastSeenOn: lastSeen,
      leaveKind: null,
      leaveRequestId: null,
      name: staff.name,
      quietBusinessDays: quiet,
      reason: `Has not signed in since ${displayDate(lastSeen)} (${quiet} business days)`,
      reasonCode: "no_sign_in",
      ref: `inactive:${lastSeen}`,
      returnDate: null,
      role: staff.role,
      startDate: null,
      userId: staff.userId,
    });
  }
  return { absent: absent.sort((a, b) => a.name.localeCompare(b.name) || a.userId - b.userId), dormantIds, inactivityAvailable: reason === null, inactivityReason: reason, signInTracking: reason === null, stillOut: stillOut.sort((a, b) => a.name.localeCompare(b.name) || a.userId - b.userId) };
}
