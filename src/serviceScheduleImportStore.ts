// The database side of the service schedule import's history, undo and put-back (migration 210; mirrors
// keyImport/store.ts). Nothing here deletes a row: undo archives schedules through the columns
// archiveServiceSchedule uses (ArchivedAt, ArchivedBy), and put-back restores them the way it does. A
// schedule is touched only while it is exactly as the import left it (RowVersion unchanged) and nothing
// has run or raised a job for it; every other schedule is left alone and named with the reason.
// The caller owns the transaction and the actor; every change is ledgered here, in that transaction.

import { createHash } from "node:crypto";
import { TYPES, type Connection } from "tedious";
import { todayInDarwin } from "./darwinDate";
import { executeQuery, type SqlParam } from "./db";
import { record, type LedgerActor } from "./ledger";
import { fetchSchedule, scheduleRowToApi, scheduleSnapshot } from "./serviceSchedules";
import { loadScheduleNaturalKeys, scheduleNaturalKey } from "./serviceScheduleWrite";
import type { ScheduleInput } from "./serviceSchedules";

export interface Caller { id: string; name: string }

/** The note on the one run an import writes (the last service from the spreadsheet). Undo does not count it as a run. */
export const IMPORT_RUN_NOTE = "Last service, from the import";

export const sha256Of = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex");

/** SQL Server error 208 (invalid object name) naming one of the import history tables: migration 210 is not applied here. */
export function isMissingImportHistory(error: unknown): boolean {
  const e = error as { message?: unknown; number?: unknown } | null;
  return e?.number === 208 && /ServiceScheduleImport/i.test(String(e.message ?? ""));
}

export const IMPORT_HISTORY_MISSING_NOTE =
  "Import history isn't set up on this database yet, so this file was not checked against earlier imports and the import cannot be undone from the screen.";

/** The plain 503 for undo, put-back and the history list when migration 210 is missing. */
export const importHistoryUnavailable = (): { jsonBody: { code: string; error: string }; status: 503 } => ({
  jsonBody: { code: "IMPORT_HISTORY_UNAVAILABLE", error: "Import history isn't available yet: the database update for it hasn't been applied. Ask an admin to apply it." },
  status: 503,
});

const toIso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v == null ? null : toIso(v));
const importParam = (importId: number): SqlParam => ({ name: "ImportId", type: TYPES.Int, value: importId });

function inList(prefix: string, ids: readonly number[]): { list: string; params: SqlParam[] } {
  return {
    list: ids.map((_, i) => `@${prefix}${i}`).join(", "),
    params: ids.map((id, i) => ({ name: `${prefix}${i}`, type: TYPES.Int, value: id })),
  };
}

// ── Recording an import ──────────────────────────────────────────────────────

export interface PriorImport { fileName: string; importId: number; importedAt: string; importedByName: string }

/** The latest import of this exact file that still has schedules not undone, or null. An undone file may be imported again. */
export async function findLivePriorImport(connection: Connection, sha256: string): Promise<PriorImport | null> {
  const rows = await executeQuery(
    connection,
    `SELECT TOP 1 Id, FileName, ImportedAt, ImportedByName
       FROM dbo.ServiceScheduleImports
      WHERE FileSha256 = @Sha
        AND EXISTS (SELECT 1 FROM dbo.ServiceScheduleImportItems i
                      JOIN dbo.ServiceSchedules sc ON sc.ServiceScheduleId = i.ServiceScheduleId
                     WHERE i.ImportId = ServiceScheduleImports.Id AND i.UndoneAt IS NULL AND sc.ArchivedAt IS NULL)
      ORDER BY ImportedAt DESC, Id DESC`,
    [{ name: "Sha", type: TYPES.Char, value: sha256 }],
  );
  const r = rows[0];
  return r ? { fileName: String(r.FileName), importId: r.Id, importedAt: toIso(r.ImportedAt), importedByName: String(r.ImportedByName) } : null;
}

/** findLivePriorImport, or "unavailable" when the history tables are missing (and only then). */
export async function lookupPriorImport(connection: Connection, sha256: string): Promise<{ available: true; prior: PriorImport | null } | { available: false }> {
  try {
    return { available: true, prior: await findLivePriorImport(connection, sha256) };
  } catch (error) {
    if (isMissingImportHistory(error)) return { available: false };
    throw error;
  }
}

export async function createImportRecord(
  connection: Connection,
  args: { caller: Caller; created: number; fileName: string; rowCount: number; sha256: string; skipped: number },
): Promise<number> {
  const made = await executeQuery(
    connection,
    `INSERT INTO dbo.ServiceScheduleImports (FileName, FileSha256, [RowCount], CreatedCount, SkippedCount, ImportedById, ImportedByName)
     OUTPUT INSERTED.Id
     VALUES (@FileName, @Sha, @RowTotal, @Created, @Skipped, @ById, @ByName)`,
    [
      { name: "FileName", type: TYPES.NVarChar, value: args.fileName.slice(0, 260) },
      { name: "Sha", type: TYPES.Char, value: args.sha256 },
      { name: "RowTotal", type: TYPES.Int, value: args.rowCount },
      { name: "Created", type: TYPES.Int, value: args.created },
      { name: "Skipped", type: TYPES.Int, value: args.skipped },
      { name: "ById", type: TYPES.NVarChar, value: args.caller.id },
      { name: "ByName", type: TYPES.NVarChar, value: args.caller.name },
    ],
  );
  const id = made[0]?.Id as number | undefined;
  if (!id) throw new Error("The import record was not created");
  return id;
}

/** The evidence "untouched since import": the schedule's RowVersion as it stands now, inside the import's transaction. */
export async function addImportItem(connection: Connection, importId: number, scheduleId: number): Promise<void> {
  await executeQuery(
    connection,
    `INSERT INTO dbo.ServiceScheduleImportItems (ImportId, ServiceScheduleId, VersionAtImport)
     SELECT @ImportId, s.ServiceScheduleId, s.RowVersion FROM dbo.ServiceSchedules s WHERE s.ServiceScheduleId = @ScheduleId`,
    [importParam(importId), { name: "ScheduleId", type: TYPES.Int, value: scheduleId }],
  );
}

// ── Why a schedule is left alone ─────────────────────────────────────────────

export type LeftAloneReason = "archived" | "job_raised" | "ran" | "edited" | "changed";

export const REASON_TEXT: Record<LeftAloneReason, string> = {
  archived: "Already archived.",
  changed: "Changed while the undo was running.",
  edited: "Edited since it was imported.",
  job_raised: "A job has been raised for it.",
  ran: "A service has been recorded or skipped on it.",
};

export interface LeftAlone { buildingName: string; name: string; reason: LeftAloneReason; reasonText: string; serviceScheduleId: number }

interface EvidenceRow { archived: boolean; jobRuns: number; otherRuns: number; sameVersion: boolean }

/** Why an imported schedule must be left alone, or null when it is exactly as the import made it. The first match wins. */
export function undoBlocker(e: EvidenceRow): LeftAloneReason | null {
  if (e.archived) return "archived";
  if (e.jobRuns > 0) return "job_raised";
  if (e.otherRuns > 0) return "ran";
  if (!e.sameVersion) return "edited";
  return null;
}

/** Runs that count as "has run": every run except the one the import wrote itself. Shared by the evidence and the archive guard. */
const RUN_COUNTS = `
  (SELECT COUNT(*) FROM dbo.ServiceScheduleRuns r WHERE r.ServiceScheduleId = s.ServiceScheduleId AND r.JobId IS NOT NULL) AS JobRuns,
  (SELECT COUNT(*) FROM dbo.ServiceScheduleRuns r WHERE r.ServiceScheduleId = s.ServiceScheduleId AND r.JobId IS NULL
      AND NOT (r.Outcome = N'recorded' AND ISNULL(r.Note, N'') = @ImportRunNote)) AS OtherRuns`;
const NO_RUNS = `
  NOT EXISTS (SELECT 1 FROM dbo.ServiceScheduleRuns r WHERE r.ServiceScheduleId = s.ServiceScheduleId
      AND (r.JobId IS NOT NULL OR NOT (r.Outcome = N'recorded' AND ISNULL(r.Note, N'') = @ImportRunNote)))`;
const noteParam: SqlParam = { name: "ImportRunNote", type: TYPES.NVarChar, value: IMPORT_RUN_NOTE };

const asEvidence = (r: any): EvidenceRow => ({
  archived: r.ArchivedAt != null,
  jobRuns: Number(r.JobRuns) || 0,
  otherRuns: Number(r.OtherRuns) || 0,
  sameVersion: r.SameVersion === 1 || r.SameVersion === true,
});

const leftAloneOf = (r: any, reason: LeftAloneReason): LeftAlone => ({
  buildingName: String(r.BuildingName), name: String(r.Name), reason, reasonText: REASON_TEXT[reason], serviceScheduleId: r.ServiceScheduleId,
});

// ── History ──────────────────────────────────────────────────────────────────

export interface ImportAction { action: "undo" | "redo"; actedAt: string; actedByName: string; leftAloneCount: number; scheduleCount: number }

export interface ServiceScheduleImportSummary {
  actions: ImportAction[];
  canRedo: boolean;
  canUndo: boolean;
  /** Schedules an undo archived that a put-back has not yet restored. */
  archivedByUndo: number;
  createdCount: number;
  fileName: string;
  id: number;
  importedAt: string;
  importedByName: string;
  redoneAt: string | null;
  redoneByName: string | null;
  rowCount: number;
  skippedCount: number;
  /** "live": never undone. "undone": some schedules archived by an undo are still archived. "restored": undone and all put back. */
  state: "live" | "restored" | "undone";
  undoneAt: string | null;
  undoneByName: string | null;
  /** What an undo would do right now, so the confirm can say so: how many it would archive, and which it would leave. */
  wouldArchive: number;
  wouldLeave: LeftAlone[];
  /** Put-back confirm: how many of the schedules a put-back would restore have a NextDue already in the past, so jobs would be raised at once. Dates are not changed. */
  wouldBeOverdueOnPutBack: number;
}

export async function listScheduleImports(connection: Connection, today: string = todayInDarwin()): Promise<ServiceScheduleImportSummary[]> {
  const rows = await executeQuery(
    connection,
    `SELECT TOP 200 Id, FileName, [RowCount] AS RowCnt, CreatedCount, SkippedCount, ImportedByName, ImportedAt,
            UndoneAt, UndoneByName, RedoneAt, RedoneByName,
            (SELECT COUNT(*) FROM dbo.ServiceScheduleImportItems i
               JOIN dbo.ServiceSchedules sc ON sc.ServiceScheduleId = i.ServiceScheduleId
              WHERE i.ImportId = ServiceScheduleImports.Id AND i.UndoneAt IS NULL AND sc.ArchivedAt IS NULL) AS LiveItems,
            (SELECT COUNT(*) FROM dbo.ServiceScheduleImportItems i WHERE i.ImportId = ServiceScheduleImports.Id AND i.UndoneAt IS NOT NULL) AS UndoneItems
     FROM dbo.ServiceScheduleImports ORDER BY ImportedAt DESC, Id DESC`,
    [],
  );
  const actionRows = await executeQuery(
    connection,
    `SELECT ImportId, Action, ScheduleCount, LeftAloneCount, ActedByName, ActedAt
     FROM dbo.ServiceScheduleImportActions ORDER BY ActedAt, Id`,
    [],
  );
  const live = await executeQuery(
    connection,
    `SELECT i.ImportId, s.ServiceScheduleId, s.Name, b.BuildingName, s.ArchivedAt,
            CASE WHEN s.RowVersion = i.VersionAtImport THEN 1 ELSE 0 END AS SameVersion, ${RUN_COUNTS}
       FROM dbo.ServiceScheduleImportItems i
       JOIN dbo.ServiceSchedules s ON s.ServiceScheduleId = i.ServiceScheduleId
       JOIN dbo.Buildings b ON b.BuildingID = s.BuildingId
      WHERE i.UndoneAt IS NULL AND i.ImportId IN (SELECT TOP 200 Id FROM dbo.ServiceScheduleImports ORDER BY ImportedAt DESC, Id DESC)
      ORDER BY i.ImportId, s.ServiceScheduleId`,
    [noteParam],
  );
  // What a put-back would bring back already due: only schedules it could restore (still as the undo left them).
  const overdueRows = await executeQuery(
    connection,
    `SELECT i.ImportId, COUNT(*) AS OverdueCount
       FROM dbo.ServiceScheduleImportItems i
       JOIN dbo.ServiceSchedules s ON s.ServiceScheduleId = i.ServiceScheduleId
      WHERE i.UndoneAt IS NOT NULL AND s.ArchivedAt IS NOT NULL AND s.RowVersion = i.UndoneVersion AND s.NextDue < @Today
      GROUP BY i.ImportId`,
    [{ name: "Today", type: TYPES.Date, value: today }],
  );
  return rows.map((r: any): ServiceScheduleImportSummary => {
    const undone = r.UndoneAt != null;
    const archivedByUndo = Number(r.UndoneItems) || 0;
    const wouldLeave: LeftAlone[] = [];
    let wouldArchive = 0;
    for (const e of live.filter((x: any) => x.ImportId === r.Id)) {
      const why = undoBlocker(asEvidence(e));
      if (why) wouldLeave.push(leftAloneOf(e, why));
      else wouldArchive++;
    }
    return {
      actions: actionRows.filter((a: any) => a.ImportId === r.Id).map((a: any): ImportAction => ({
        action: a.Action, actedAt: toIso(a.ActedAt), actedByName: a.ActedByName, leftAloneCount: a.LeftAloneCount, scheduleCount: a.ScheduleCount,
      })),
      archivedByUndo,
      canRedo: archivedByUndo > 0,
      canUndo: (Number(r.LiveItems) || 0) > 0 && wouldArchive > 0,
      createdCount: r.CreatedCount,
      fileName: r.FileName,
      id: r.Id,
      importedAt: toIso(r.ImportedAt),
      importedByName: r.ImportedByName,
      redoneAt: isoOrNull(r.RedoneAt),
      redoneByName: r.RedoneByName ?? null,
      rowCount: r.RowCnt,
      skippedCount: r.SkippedCount,
      state: !undone ? "live" : archivedByUndo > 0 ? "undone" : "restored",
      undoneAt: undone ? toIso(r.UndoneAt) : null,
      undoneByName: r.UndoneByName ?? null,
      wouldArchive,
      wouldBeOverdueOnPutBack: Number(overdueRows.find((o: any) => o.ImportId === r.Id)?.OverdueCount) || 0,
      wouldLeave,
    };
  });
}

// ── Undo and put-back ────────────────────────────────────────────────────────

export type UndoResult =
  | { archived: number; leftAlone: LeftAlone[]; ok: true }
  | { code: string; error: string; ok: false; status: 404 | 409 };
export type RedoResult =
  | { leftAlone: LeftAlone[]; ok: true; restored: number }
  | { code: string; error: string; ok: false; status: 404 | 409 };

interface RollbackArgs { actor: LedgerActor; caller: Caller; importId: number; today: string }

async function recordAction(
  connection: Connection, importId: number, action: "undo" | "redo", count: number, leftAloneCount: number, caller: Caller,
): Promise<void> {
  await executeQuery(
    connection,
    `INSERT INTO dbo.ServiceScheduleImportActions (ImportId, Action, ScheduleCount, LeftAloneCount, ActedById, ActedByName)
     VALUES (@ImportId, @Action, @ScheduleCount, @LeftAlone, @ById, @ByName)`,
    [
      importParam(importId),
      { name: "Action", type: TYPES.VarChar, value: action },
      { name: "ScheduleCount", type: TYPES.Int, value: count },
      { name: "LeftAlone", type: TYPES.Int, value: leftAloneCount },
      { name: "ById", type: TYPES.NVarChar, value: caller.id },
      { name: "ByName", type: TYPES.NVarChar, value: caller.name },
    ],
  );
}

/**
 * Locks the schedules of an import (those whose item is not undone, for an undo; undone, for a put-back) in Id
 * order, as a statement of its own: the evidence is read by a LATER statement, so under READ_COMMITTED_SNAPSHOT
 * it sees everything an earlier writer committed (the reason keyImport/store.ts does the same).
 */
async function lockImportSchedules(connection: Connection, importId: number, undone: boolean): Promise<void> {
  const ITEM_STATE = undone ? "NOT NULL" : "NULL";
  await executeQuery(
    connection,
    `SELECT s.ServiceScheduleId FROM dbo.ServiceSchedules s WITH (UPDLOCK, ROWLOCK)
      WHERE s.ServiceScheduleId IN (SELECT ServiceScheduleId FROM dbo.ServiceScheduleImportItems WHERE ImportId = @ImportId AND UndoneAt IS ${ITEM_STATE})
      ORDER BY s.ServiceScheduleId`,
    [importParam(importId)],
  );
}

async function snapshotOf(connection: Connection, id: number, today: string): Promise<Record<string, unknown> | null> {
  const row = await fetchSchedule(connection, id);
  return row ? scheduleSnapshot(scheduleRowToApi(row, today)) : null;
}

/** Runs in the caller's transaction (the caller commits, or rolls back on a throw), after the import lock. */
export async function undoScheduleImport(connection: Connection, args: RollbackArgs): Promise<UndoResult & { rollback?: boolean }> {
  const { actor, caller, importId, today } = args;
  const imp = await executeQuery(
    connection,
    `SELECT UndoneAt, SYSUTCDATETIME() AS Now FROM dbo.ServiceScheduleImports WITH (UPDLOCK, ROWLOCK) WHERE Id = @ImportId`,
    [importParam(importId)],
  );
  if (imp.length === 0) return { code: "IMPORT_NOT_FOUND", error: "Import not found", ok: false, status: 404 };
  const now: SqlParam = { name: "Now", type: TYPES.DateTime2, value: imp[0].Now };

  await lockImportSchedules(connection, importId, false);
  const items = await executeQuery(
    connection,
    `SELECT s.ServiceScheduleId, s.Name, b.BuildingName, s.ArchivedAt,
            CASE WHEN s.RowVersion = i.VersionAtImport THEN 1 ELSE 0 END AS SameVersion, ${RUN_COUNTS}
       FROM dbo.ServiceScheduleImportItems i
       JOIN dbo.ServiceSchedules s ON s.ServiceScheduleId = i.ServiceScheduleId
       JOIN dbo.Buildings b ON b.BuildingID = s.BuildingId
      WHERE i.ImportId = @ImportId AND i.UndoneAt IS NULL
      ORDER BY s.ServiceScheduleId`,
    [importParam(importId), noteParam],
  );
  if (items.length === 0) {
    return { code: "ALREADY_UNDONE", error: "Every schedule of this import has already been undone.", ok: false, status: 409 };
  }
  const archivable: any[] = [];
  const leftAlone: LeftAlone[] = [];
  for (const r of items) {
    const why = undoBlocker(asEvidence(r));
    if (why) leftAlone.push(leftAloneOf(r, why));
    else archivable.push(r);
  }

  // Before-values, read before the archive changes anything.
  const before = new Map<number, Record<string, unknown> | null>();
  for (const r of archivable) before.set(r.ServiceScheduleId, await snapshotOf(connection, r.ServiceScheduleId, today));

  // The archive carries every "untouched" condition itself and reports what it really archived (OUTPUT),
  // so it cannot archive a schedule the conditions no longer hold for, whatever happened since the read.
  const archived: number[] = [];
  const ids = archivable.map((r) => r.ServiceScheduleId as number);
  for (let i = 0; i < ids.length; i += 200) {
    const { list: PLACEHOLDERS, params } = inList("K", ids.slice(i, i + 200));
    const done = await executeQuery(
      connection,
      `UPDATE s SET ArchivedAt = @Now, ArchivedBy = @ByName, UpdatedAt = @Now, UpdatedBy = @ByName
       OUTPUT inserted.ServiceScheduleId
       FROM dbo.ServiceSchedules s
       JOIN dbo.ServiceScheduleImportItems i ON i.ServiceScheduleId = s.ServiceScheduleId
       WHERE i.ImportId = @ImportId AND i.UndoneAt IS NULL AND s.ServiceScheduleId IN (${PLACEHOLDERS})
         AND s.ArchivedAt IS NULL AND s.RowVersion = i.VersionAtImport AND ${NO_RUNS}`,
      [...params, now, importParam(importId), noteParam, { name: "ByName", type: TYPES.NVarChar, value: caller.name }],
    );
    archived.push(...done.map((d: any) => d.ServiceScheduleId as number));
  }
  const got = new Set(archived);
  for (const r of archivable) if (!got.has(r.ServiceScheduleId)) leftAlone.push(leftAloneOf(r, "changed"));
  if (archived.length === 0) return { archived: 0, leftAlone, ok: true, rollback: true };

  for (let i = 0; i < archived.length; i += 200) {
    const { list: PLACEHOLDERS, params } = inList("K", archived.slice(i, i + 200));
    // The RowVersion the archive left, so a put-back restores only schedules nobody has touched since.
    await executeQuery(
      connection,
      `UPDATE i SET UndoneAt = @Now, UndoneVersion = s.RowVersion
         FROM dbo.ServiceScheduleImportItems i JOIN dbo.ServiceSchedules s ON s.ServiceScheduleId = i.ServiceScheduleId
        WHERE i.ImportId = @ImportId AND i.ServiceScheduleId IN (${PLACEHOLDERS})`,
      [...params, now, importParam(importId)],
    );
  }
  await executeQuery(
    connection,
    `UPDATE dbo.ServiceScheduleImports SET UndoneAt = @Now, UndoneById = @ById, UndoneByName = @ByName, UndoneCount = @Count WHERE Id = @ImportId`,
    [now, { name: "ById", type: TYPES.NVarChar, value: caller.id }, { name: "ByName", type: TYPES.NVarChar, value: caller.name },
      { name: "Count", type: TYPES.Int, value: archived.length }, importParam(importId)],
  );
  await ledgerEach(connection, archived, before, "service_schedule.archive", `Undo of service schedule import #${importId}`, actor, today);
  await recordAction(connection, importId, "undo", archived.length, leftAlone.length, caller);
  return { archived: archived.length, leftAlone, ok: true };
}

async function ledgerEach(
  connection: Connection, ids: readonly number[], before: Map<number, Record<string, unknown> | null>,
  action: "service_schedule.archive" | "service_schedule.restore", reason: string, actor: LedgerActor, today: string,
): Promise<void> {
  const correlationId = (await import("node:crypto")).randomUUID();
  for (const id of ids) {
    const row = await fetchSchedule(connection, id);
    if (!row) throw new Error(`Service schedule ${id} vanished during the import rollback`);
    const after = scheduleRowToApi(row, today);
    await record(connection, {
      action, actor, after: scheduleSnapshot(after), before: before.get(id) ?? undefined, buildingId: after.buildingId,
      correlationId, reason, subject: { id, type: "service_schedule" },
    });
  }
}

/** Puts back what an undo archived, only where nobody has touched the schedule since and no live twin now exists. */
export async function redoScheduleImport(connection: Connection, args: RollbackArgs): Promise<RedoResult & { rollback?: boolean }> {
  const { actor, caller, importId, today } = args;
  const imp = await executeQuery(
    connection,
    `SELECT UndoneAt, RedoneAt, SYSUTCDATETIME() AS Now FROM dbo.ServiceScheduleImports WITH (UPDLOCK, ROWLOCK) WHERE Id = @ImportId`,
    [importParam(importId)],
  );
  if (imp.length === 0) return { code: "IMPORT_NOT_FOUND", error: "Import not found", ok: false, status: 404 };
  if (imp[0].UndoneAt == null) {
    return { code: "NOT_UNDONE", error: "This import has not been undone, so there is nothing to put back.", ok: false, status: 409 };
  }
  const now: SqlParam = { name: "Now", type: TYPES.DateTime2, value: imp[0].Now };

  await lockImportSchedules(connection, importId, true);
  const items = await executeQuery(
    connection,
    `SELECT s.ServiceScheduleId, s.Name, b.BuildingName, s.ArchivedAt, s.BuildingId, s.AssetId, s.LocationId, s.Scope, s.ContractorId,
            s.IntervalCount, s.IntervalUnit, s.AnchorDate,
            CASE WHEN s.RowVersion = i.UndoneVersion THEN 1 ELSE 0 END AS SameVersion
       FROM dbo.ServiceScheduleImportItems i
       JOIN dbo.ServiceSchedules s ON s.ServiceScheduleId = i.ServiceScheduleId
       JOIN dbo.Buildings b ON b.BuildingID = s.BuildingId
      WHERE i.ImportId = @ImportId AND i.UndoneAt IS NOT NULL
      ORDER BY s.ServiceScheduleId`,
    [importParam(importId)],
  );
  if (items.length === 0) {
    return { code: "ALREADY_RESTORED", error: "Every schedule this import's undo archived has already been put back.", ok: false, status: 409 };
  }
  const taken = await loadScheduleNaturalKeys(connection);
  const restorable: any[] = [];
  const leftAlone: LeftAlone[] = [];
  const note = (r: any, reasonText: string): LeftAlone => ({ ...leftAloneOf(r, "changed"), reasonText });
  for (const r of items) {
    const key = scheduleNaturalKey({
      anchorDate: r.AnchorDate instanceof Date ? r.AnchorDate.toISOString() : String(r.AnchorDate),
      assetId: r.AssetId ?? null, buildingId: Number(r.BuildingId), contractorId: r.ContractorId ?? null,
      intervalCount: Number(r.IntervalCount), intervalUnit: r.IntervalUnit as ScheduleInput["intervalUnit"],
      locationId: r.LocationId ?? null, name: String(r.Name), scope: r.Scope ?? null,
    });
    if (r.ArchivedAt == null) leftAlone.push(note(r, "Already restored."));
    else if (!(r.SameVersion === 1 || r.SameVersion === true)) leftAlone.push(note(r, "Changed since the undo."));
    else if (taken.has(key)) leftAlone.push(note(r, "A live schedule with the same details already exists."));
    else restorable.push(r);
  }

  const before = new Map<number, Record<string, unknown> | null>();
  for (const r of restorable) before.set(r.ServiceScheduleId, await snapshotOf(connection, r.ServiceScheduleId, today));
  const restored: number[] = [];
  const ids = restorable.map((r) => r.ServiceScheduleId as number);
  for (let i = 0; i < ids.length; i += 200) {
    const { list: PLACEHOLDERS, params } = inList("K", ids.slice(i, i + 200));
    const done = await executeQuery(
      connection,
      `UPDATE s SET ArchivedAt = NULL, ArchivedBy = NULL, UpdatedAt = @Now, UpdatedBy = @ByName
       OUTPUT inserted.ServiceScheduleId
       FROM dbo.ServiceSchedules s
       JOIN dbo.ServiceScheduleImportItems i ON i.ServiceScheduleId = s.ServiceScheduleId
       WHERE i.ImportId = @ImportId AND i.UndoneAt IS NOT NULL AND s.ServiceScheduleId IN (${PLACEHOLDERS})
         AND s.ArchivedAt IS NOT NULL AND s.RowVersion = i.UndoneVersion`,
      [...params, now, importParam(importId), { name: "ByName", type: TYPES.NVarChar, value: caller.name }],
    );
    restored.push(...done.map((d: any) => d.ServiceScheduleId as number));
  }
  const got = new Set(restored);
  for (const r of restorable) if (!got.has(r.ServiceScheduleId)) leftAlone.push(note(r, "Changed while the put-back was running."));
  if (restored.length === 0) return { leftAlone, ok: true, restored: 0, rollback: true };

  for (let i = 0; i < restored.length; i += 200) {
    const { list: PLACEHOLDERS, params } = inList("K", restored.slice(i, i + 200));
    // Restored schedules are exactly as the import made them again: re-record the version an undo compares against.
    await executeQuery(
      connection,
      `UPDATE i SET UndoneAt = NULL, UndoneVersion = NULL, VersionAtImport = s.RowVersion
         FROM dbo.ServiceScheduleImportItems i JOIN dbo.ServiceSchedules s ON s.ServiceScheduleId = i.ServiceScheduleId
        WHERE i.ImportId = @ImportId AND i.ServiceScheduleId IN (${PLACEHOLDERS})`,
      [...params, importParam(importId)],
    );
  }
  await executeQuery(
    connection,
    `UPDATE dbo.ServiceScheduleImports SET RedoneAt = @Now, RedoneById = @ById, RedoneByName = @ByName WHERE Id = @ImportId`,
    [now, { name: "ById", type: TYPES.NVarChar, value: caller.id }, { name: "ByName", type: TYPES.NVarChar, value: caller.name }, importParam(importId)],
  );
  await ledgerEach(connection, restored, before, "service_schedule.restore", `Put back of service schedule import #${importId}`, actor, today);
  await recordAction(connection, importId, "redo", restored.length, leftAlone.length, caller);
  return { leftAlone, ok: true, restored: restored.length };
}
