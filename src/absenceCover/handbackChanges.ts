// What changed on the things that moved to a cover, for the person's own summary (notes/m2). Plain facts first:
// who did what and when, from the job's own history, after the move and without the cover engine's own lines. On
// top, optionally, a short note written by AI (purpose handover_summary, off unless AI_PURPOSES_ENABLED lists it).
// The plain list is always there; the note is an extra that may be missing and never blocks the list.

import { TYPES, type Connection } from "tedious";
import { readAiConfig } from "../ai/config";
import { runAi } from "../ai";
import { buildHandoverInput, HANDOVER_PURPOSE_ID, type HistoryEntry } from "../ai/handoverSummary/input";
import { executeQuery } from "../db";
import { Sentry } from "../sentry";
import type { CoverCaller } from "./access";
import type { CoverActionRow } from "./coverActionStore";
import { COVER_ACTOR_NAME } from "./types";

export interface ItemChange {
  at: string;
  by: string;
  text: string;
}

const VISIT_HOURS = 12;
const MAX_CHANGES = 10;
const MAX_SUMMARIES = 5;

/**
 * What "new" is measured from, for this visit: null when they have never looked. Opening the summary starts a visit
 * (kept for 12 hours, so a refresh does not make everything stop being new); the next visit measures from the last.
 */
export async function visitBaseline(connection: Connection, userId: number, now: Date): Promise<Date | null> {
  const rows = await executeQuery(connection, "SELECT BaselineAt, ViewedAt FROM dbo.CoverHandbackViews WHERE UserId = @UserId", [{ name: "UserId", type: TYPES.Int, value: userId }]);
  const row = rows[0];
  const stamp = { name: "Now", options: { scale: 3 }, type: TYPES.DateTime2, value: now };
  if (!row) {
    await executeQuery(connection, "INSERT dbo.CoverHandbackViews (UserId, BaselineAt, ViewedAt) VALUES (@UserId, NULL, @Now)", [{ name: "UserId", type: TYPES.Int, value: userId }, stamp]);
    return null;
  }
  const viewed = row.ViewedAt as Date;
  if (now.getTime() - viewed.getTime() < VISIT_HOURS * 3_600_000) return row.BaselineAt instanceof Date ? row.BaselineAt : null;
  await executeQuery(connection, "UPDATE dbo.CoverHandbackViews SET BaselineAt = ViewedAt, ViewedAt = @Now WHERE UserId = @UserId", [{ name: "UserId", type: TYPES.Int, value: userId }, stamp]);
  return viewed;
}

/** Job history since each move, newest last, without the system's own lines. Only jobs have a history to read. */
export async function loadJobChanges(connection: Connection, rows: readonly CoverActionRow[]): Promise<Map<number, ItemChange[]>> {
  const jobs = rows.filter((row) => row.itemType === "job");
  const out = new Map<number, ItemChange[]>();
  if (jobs.length === 0) return out;
  const ids = jobs.map((row) => Number(row.itemId)).filter((id) => Number.isInteger(id));
  const events = await executeQuery(
    connection,
    `SELECT JobID, CreatedBy, [Text], CreatedAt FROM dbo.JobEvents
      WHERE JobID IN (SELECT CAST([value] AS INT) FROM OPENJSON(@Ids)) AND CreatedBy <> @System
      ORDER BY CreatedAt ASC`,
    [
      { name: "Ids", type: TYPES.NVarChar, value: JSON.stringify(ids) },
      { name: "System", type: TYPES.NVarChar, value: COVER_ACTOR_NAME },
    ],
  );
  for (const row of jobs) {
    const mine = events
      .filter((event) => String(event.JobID) === row.itemId && (event.CreatedAt as Date).getTime() > row.createdAt.getTime())
      .map((event): ItemChange => ({ at: (event.CreatedAt as Date).toISOString(), by: String(event.CreatedBy), text: String(event.Text ?? "").slice(0, 300) }));
    out.set(row.coverActionId, mine.slice(-MAX_CHANGES));
  }
  return out;
}

const cache = new Map<string, string | null>();

/** Whether the handover note is switched on: the purpose is listed in AI_PURPOSES_ENABLED, and AI is on. */
export function handoverSummaryOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = readAiConfig(env);
  return config.enabled && config.enabledPurposes.includes(HANDOVER_PURPOSE_ID);
}

/** The note for one item, or null (switched off, failed, refused): the caller shows the plain list either way. */
export async function handoverSummaryFor(caller: CoverCaller, row: CoverActionRow, label: string, changes: readonly ItemChange[]): Promise<string | null> {
  if (changes.length === 0 || !handoverSummaryOn()) return null;
  const key = `${row.coverActionId}:${changes[changes.length - 1].at}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  let text: string | null = null;
  try {
    const history: HistoryEntry[] = changes.map((change) => ({ at: change.at.slice(0, 10), by: change.by, text: change.text }));
    const result = await runAi<string>({
      actor: { email: null, kind: "user", name: caller.name, role: caller.roles[0] ?? null, userId: caller.userId },
      input: buildHandoverInput(label, history),
      purpose: HANDOVER_PURPOSE_ID,
      recordId: row.itemId,
      recordType: row.itemType,
    });
    text = result.ok ? result.output : null;
  } catch (error) {
    Sentry.captureException(error, { extra: { context: "handover summary" } });
  }
  if (cache.size > 200) cache.clear();
  cache.set(key, text);
  return text;
}

export { MAX_SUMMARIES };
