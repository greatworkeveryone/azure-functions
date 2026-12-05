// The database side of the key import: lookups for the preview and the import, the import itself,
// the history, undo and redo. Nothing here deletes a row: undo archives keys through the columns
// deleteKey uses (IsDeleted, DeletedAt, DeletedById, DeletedByName), and redo restores them the way
// restoreKey does. The preview functions only SELECT.

import { TYPES, type Connection } from "tedious";
import { beginTransaction, commitTransaction, executeQuery, type SqlParam } from "../db";
import { isUniqueViolation } from "../sqlErrors";
import { rollbackQuietly } from "../tenancyScheduleWrite";
import {
  analyseKeyRows, rowsToCreate,
  type ExistingKey, type KeyLookups, type KeyRowResult, type RawKeyRow,
} from "./analyse";

export interface Caller { id: string; name: string }

/** Names and numbers the rows need checking against: buildings, tenancies, and the keys already in those buildings. */
export async function loadImportContext(
  connection: Connection,
  rows: readonly RawKeyRow[],
): Promise<{ lookups: KeyLookups; existing: ExistingKey[] }> {
  // The Keys FK references Buildings.BuildingID (not Id), so read that column.
  const buildings = await executeQuery(connection, `SELECT BuildingID, BuildingName FROM dbo.Buildings`, []);
  const buildingMap = new Map<string, number>(buildings.map((b: any) => [String(b.BuildingName).toLowerCase().trim(), b.BuildingID as number]));
  const tenancies = await executeQuery(connection, `SELECT TenantId AS Id, LegalName AS Name FROM dbo.Tenants`, []);
  const tenancyMap = new Map<string, number>(tenancies.map((t: any) => [String(t.Name).toLowerCase().trim(), t.Id as number]));

  const wanted = new Set<number>();
  for (const r of rows) {
    const id = buildingMap.get((r.cells["Building"] ?? "").trim().toLowerCase());
    if (id) wanted.add(id);
  }
  const existing: ExistingKey[] = [];
  const ids = [...wanted];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { list: PLACEHOLDERS, params } = inList("B", chunk);
    const found = await executeQuery(connection, `SELECT Id, BuildingId, KeyNumber, IsDeleted FROM dbo.Keys WHERE BuildingId IN (${PLACEHOLDERS})`, params);
    for (const k of found) {
      existing.push({ id: k.Id, buildingId: k.BuildingId, keyNumber: String(k.KeyNumber), archived: k.IsDeleted === true || k.IsDeleted === 1 });
    }
  }
  return { lookups: { buildings: buildingMap, tenancies: tenancyMap }, existing };
}

function inList(prefix: string, ids: readonly number[]): { list: string; params: SqlParam[] } {
  return {
    list: ids.map((_, i) => `@${prefix}${i}`).join(", "),
    params: ids.map((id, i) => ({ name: `${prefix}${i}`, type: TYPES.Int, value: id })),
  };
}

/** The same loading and analysing for the preview and the import. */
export async function analyseFile(connection: Connection, rows: readonly RawKeyRow[]): Promise<KeyRowResult[]> {
  const { lookups, existing } = await loadImportContext(connection, rows);
  return analyseKeyRows(rows, lookups, existing);
}

export interface PriorImport { importId: number; importedAt: string; importedByName: string; undone: boolean }

export async function findPriorImport(connection: Connection, sha256: string): Promise<PriorImport | null> {
  const rows = await executeQuery(
    connection,
    `SELECT TOP 1 Id, ImportedAt, ImportedByName,
            (SELECT COUNT(*) FROM dbo.KeyImportItems i WHERE i.ImportId = KeyImports.Id AND i.UndoneAt IS NOT NULL) AS UndoneItems
     FROM dbo.KeyImports WHERE FileSha256 = @Sha ORDER BY ImportedAt DESC, Id DESC`,
    [{ name: "Sha", type: TYPES.Char, value: sha256 }],
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    importId: r.Id,
    importedAt: toIso(r.ImportedAt),
    importedByName: r.ImportedByName,
    undone: Number(r.UndoneItems) > 0,
  };
}

const toIso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

export interface KeyImportOutcome {
  importId: number | null;
  created: number;
  duplicatesSkipped: { keyNumber: string; buildingName: string }[];
  errors: { row: number; reason: string }[];
  /** Rows left out because they look like a key already there and were not ticked, or repeat an earlier row. */
  skippedRows: { row: number; reason: "similar" | "repeated" | "exists" }[];
}

/**
 * Creates the keys of a file in ONE transaction together with the dbo.KeyImports row and the
 * KeyImportItems evidence rows: a failure midway rolls all of it back and leaves nothing half-recorded.
 * A row that fails validation, or loses a race to the unique rule, is a result for that row, not a
 * failure of the import. When there is nothing to create, nothing is written at all.
 */
export async function runKeyImport(
  connection: Connection,
  args: { fileName: string; sha256: string; results: readonly KeyRowResult[]; includeRows: ReadonlySet<number>; caller: Caller },
): Promise<KeyImportOutcome> {
  const { results, caller } = args;
  const toCreate = rowsToCreate(results, args.includeRows);
  const outcome: KeyImportOutcome = { importId: null, created: 0, duplicatesSkipped: [], errors: [], skippedRows: [] };
  for (const r of results) {
    if (r.status === "invalid") outcome.errors.push({ row: r.row, reason: r.reason ?? "Invalid row" });
    else if (r.status === "exists") outcome.duplicatesSkipped.push({ keyNumber: r.keyNumber, buildingName: r.buildingName });
    else if (r.status === "repeated" || (r.status === "similar" && !args.includeRows.has(r.row))) {
      outcome.skippedRows.push({ row: r.row, reason: r.status === "repeated" ? "repeated" : "similar" });
    }
  }
  if (toCreate.length === 0) return outcome;

  await beginTransaction(connection);
  try {
    const made = await executeQuery(
      connection,
      `INSERT INTO dbo.KeyImports (FileName, FileSha256, [RowCount], ImportedById, ImportedByName)
       OUTPUT INSERTED.Id
       VALUES (@FileName, @Sha, @RowTotal, @ById, @ByName)`,
      [
        { name: "FileName", type: TYPES.NVarChar, value: args.fileName },
        { name: "Sha", type: TYPES.Char, value: args.sha256 },
        { name: "RowTotal", type: TYPES.Int, value: results.length },
        { name: "ById", type: TYPES.NVarChar, value: caller.id },
        { name: "ByName", type: TYPES.NVarChar, value: caller.name },
      ],
    );
    const importId = made[0]?.Id as number;
    if (!importId) throw new Error("The import record was not created");

    for (const r of toCreate) {
      const c = r.create!;
      try {
        const inserted = await executeQuery(
          connection,
          `INSERT INTO dbo.Keys
             (BuildingId, TenancyId, Level, KeyNumber, ItemType, SubType,
              Registration, Description, StorageLocation,
              CreatedById, CreatedByName, ImportId)
           OUTPUT INSERTED.Id
           VALUES
             (@BuildingId, @TenancyId, @Level, @KeyNumber, @ItemType, @SubType,
              @Registration, @Description, @StorageLocation,
              @CreatedById, @CreatedByName, @ImportId)`,
          [
            { name: "BuildingId",      type: TYPES.Int,      value: c.buildingId },
            { name: "TenancyId",       type: TYPES.Int,      value: c.tenancyId },
            { name: "Level",           type: TYPES.NVarChar, value: c.level },
            { name: "KeyNumber",       type: TYPES.NVarChar, value: c.keyNumber },
            { name: "ItemType",        type: TYPES.NVarChar, value: c.itemType },
            { name: "SubType",         type: TYPES.NVarChar, value: c.subType },
            { name: "Registration",    type: TYPES.NVarChar, value: c.registration },
            { name: "Description",     type: TYPES.NVarChar, value: c.description },
            { name: "StorageLocation", type: TYPES.NVarChar, value: c.storageLocation },
            { name: "CreatedById",     type: TYPES.NVarChar, value: caller.id },
            { name: "CreatedByName",   type: TYPES.NVarChar, value: caller.name },
            { name: "ImportId",        type: TYPES.Int,      value: importId },
          ],
        );
        if (inserted.length === 0) throw new Error("The key was not created");
        outcome.created++;
      } catch (err: unknown) {
        // Only a lost race to the unique rule is a result for the row (it ends just that statement).
        // Anything else may have ended the whole transaction (a deadlock victim is rolled back by the
        // server), so it fails the import as a whole instead of carrying on outside the transaction.
        if (!isUniqueViolation(err)) throw err;
        outcome.duplicatesSkipped.push({ keyNumber: c.keyNumber, buildingName: c.buildingName });
      }
    }

    if (outcome.created === 0) {
      await rollbackQuietly(connection); // every row lost a race or failed: leave no empty import behind
      return outcome;
    }

    // The evidence "untouched since import": each new key's Version as it stands now, in this
    // transaction, before anyone else can have written to it.
    await executeQuery(
      connection,
      `INSERT INTO dbo.KeyImportItems (ImportId, KeyId, VersionAtImport)
       SELECT k.ImportId, k.Id, k.Version FROM dbo.Keys k WHERE k.ImportId = @ImportId`,
      [{ name: "ImportId", type: TYPES.Int, value: importId }],
    );
    const skipped = outcome.duplicatesSkipped.length + outcome.skippedRows.length;
    await executeQuery(
      connection,
      `UPDATE dbo.KeyImports SET CreatedCount = @Created, SkippedCount = @Skipped, ErrorCount = @Errors WHERE Id = @ImportId`,
      [
        { name: "Created", type: TYPES.Int, value: outcome.created },
        { name: "Skipped", type: TYPES.Int, value: skipped },
        { name: "Errors", type: TYPES.Int, value: outcome.errors.length },
        { name: "ImportId", type: TYPES.Int, value: importId },
      ],
    );
    await commitTransaction(connection);
    outcome.importId = importId;
    return outcome;
  } catch (error) {
    await rollbackQuietly(connection);
    throw error;
  }
}

// ── History ──────────────────────────────────────────────────────────────────

export interface KeyImportAction { action: "undo" | "redo"; keyCount: number; leftAloneCount: number; actedByName: string; actedAt: string }

export interface KeyImportSummary {
  /** Every undo and put-back that changed a key, oldest first. */
  actions: KeyImportAction[];
  id: number; fileName: string; rowCount: number; createdCount: number; skippedCount: number; errorCount: number;
  importedByName: string; importedAt: string;
  undoneAt: string | null; undoneByName: string | null; undoneCount: number | null;
  redoneAt: string | null; redoneByName: string | null;
  /**
   * "live": never undone. "undone": some keys archived by an undo are still archived. "restored": it was
   * undone and none of its keys are waiting to be put back. undoneAt/redoneAt (and who and the count) are
   * the LATEST undo and the LATEST put-back; every one is also written to the function log.
   */
  state: "live" | "undone" | "restored";
  /** Keys an undo archived that a put-back has not yet restored. */
  archivedByUndo: number;
  /** True while any key of the import has not been archived by an undo, so an undo may still find something to archive. */
  canUndo: boolean;
  canRedo: boolean;
}

export async function listKeyImports(connection: Connection): Promise<KeyImportSummary[]> {
  // The state comes from the keys' own records, so it stays right after any number of undos and
  // put-backs: UndoneItems are keys an undo archived that no put-back has restored; LiveItems are
  // the rest (never undone, or put back), which an undo may archive again if they are untouched.
  const rows = await executeQuery(
    connection,
    `SELECT TOP 200 Id, FileName, [RowCount] AS RowCnt, CreatedCount, SkippedCount, ErrorCount, ImportedByName, ImportedAt,
            UndoneAt, UndoneByName, UndoneCount, RedoneAt, RedoneByName,
            (SELECT COUNT(*) FROM dbo.KeyImportItems i WHERE i.ImportId = KeyImports.Id AND i.UndoneAt IS NULL) AS LiveItems,
            (SELECT COUNT(*) FROM dbo.KeyImportItems i WHERE i.ImportId = KeyImports.Id AND i.UndoneAt IS NOT NULL) AS UndoneItems
     FROM dbo.KeyImports ORDER BY ImportedAt DESC, Id DESC`,
    [],
  );
  const actionRows = await executeQuery(
    connection,
    `SELECT ImportId, Action, KeyCount, LeftAloneCount, ActedByName, ActedAt
     FROM dbo.KeyImportActions ORDER BY ActedAt, Id`,
    [],
  );
  const actionsOf = (importId: number): KeyImportAction[] =>
    actionRows.filter((a: any) => a.ImportId === importId).map((a: any) => ({
      action: a.Action, keyCount: a.KeyCount, leftAloneCount: a.LeftAloneCount, actedByName: a.ActedByName, actedAt: toIso(a.ActedAt),
    }));
  return rows.map((r: any): KeyImportSummary => {
    const undone = r.UndoneAt != null;
    const redone = r.RedoneAt != null;
    const archivedByUndo = Number(r.UndoneItems) || 0;
    return {
      id: r.Id, fileName: r.FileName, rowCount: r.RowCnt, createdCount: r.CreatedCount, skippedCount: r.SkippedCount, errorCount: r.ErrorCount,
      importedByName: r.ImportedByName, importedAt: toIso(r.ImportedAt),
      undoneAt: undone ? toIso(r.UndoneAt) : null, undoneByName: r.UndoneByName ?? null, undoneCount: r.UndoneCount ?? null,
      redoneAt: redone ? toIso(r.RedoneAt) : null, redoneByName: r.RedoneByName ?? null,
      state: !undone ? "live" : archivedByUndo > 0 ? "undone" : "restored",
      archivedByUndo,
      actions: actionsOf(r.Id),
      canUndo: (Number(r.LiveItems) || 0) > 0,
      canRedo: archivedByUndo > 0,
    };
  });
}

// ── Undo and redo ────────────────────────────────────────────────────────────

export type LeftAloneReason = "checked_out" | "lost" | "edited" | "archived" | "changed";
export interface LeftAlone { keyId: number; keyNumber: string; buildingName: string; reason: LeftAloneReason; reasonText: string }

const REASON_TEXT: Record<LeftAloneReason, string> = {
  archived: "Already archived.",
  lost: "Reported lost.",
  checked_out: "Has been checked out.",
  edited: "Edited since it was imported.",
  changed: "Changed while the undo was running.",
};

interface ItemRow { keyId: number; keyNumber: string; buildingName: string; archived: boolean; status: string; sameVersion: boolean; checkouts: number }

/** Why an imported key must be left alone, or null when it is exactly as the import made it. The first matching reason wins. */
export function undoBlocker(k: Pick<ItemRow, "archived" | "status" | "sameVersion" | "checkouts">): LeftAloneReason | null {
  if (k.archived) return "archived";
  if (k.status === "lost") return "lost";
  if (k.checkouts > 0) return "checked_out";
  if (!k.sameVersion) return "edited";
  return null;
}


export type UndoResult =
  | { ok: true; archived: number; leftAlone: LeftAlone[] }
  | { ok: false; status: 404 | 409; code: string; error: string };

const importParam = (importId: number): SqlParam => ({ name: "ImportId", type: TYPES.Int, value: importId });
const isTrue = (v: unknown): boolean => v === true || v === 1;

/** The durable record of one undo or put-back, in the same transaction as the change (migration 208). */
async function recordAction(
  connection: Connection, importId: number, action: "undo" | "redo", keyCount: number, leftAloneCount: number, caller: Caller,
): Promise<void> {
  await executeQuery(
    connection,
    `INSERT INTO dbo.KeyImportActions (ImportId, Action, KeyCount, LeftAloneCount, ActedById, ActedByName)
     VALUES (@ImportId, @Action, @KeyCount, @LeftAlone, @ById, @ByName)`,
    [
      importParam(importId),
      { name: "Action", type: TYPES.VarChar, value: action },
      { name: "KeyCount", type: TYPES.Int, value: keyCount },
      { name: "LeftAlone", type: TYPES.Int, value: leftAloneCount },
      { name: "ById", type: TYPES.NVarChar, value: caller.id },
      { name: "ByName", type: TYPES.NVarChar, value: caller.name },
    ],
  );
}

/**
 * Locks the keys of an import (those whose item is still "live" for an undo, or "archived by undo" for a
 * put-back) in Id order. This is deliberately a statement of its own, and the evidence is read by a LATER
 * statement. Azure SQL runs READ_COMMITTED_SNAPSHOT: a statement reads unlocked tables as of the moment it
 * STARTS, so a checkout that commits while the statement waits for a lock would be missed if the lock and
 * the checkout count were one statement. Waiting for the lock first means the next statement starts after
 * every earlier writer has committed. checkoutKeys does the same.
 */
async function lockImportKeys(connection: Connection, importId: number, archivedByUndo: boolean): Promise<void> {
  const ITEM_STATE = archivedByUndo ? "NOT NULL" : "NULL";
  await executeQuery(
    connection,
    `SELECT k.Id FROM dbo.Keys k WITH (UPDLOCK, ROWLOCK)
     WHERE k.Id IN (SELECT KeyId FROM dbo.KeyImportItems WHERE ImportId = @ImportId AND UndoneAt IS ${ITEM_STATE})
     ORDER BY k.Id`,
    [importParam(importId)],
  );
}

/**
 * Undo archives the keys the import made that are exactly as the import left them. It may be run again:
 * keys it left alone (and keys put back by redo) are candidates every time. An undo that archives nothing
 * writes nothing and returns who was left alone and why.
 */
export async function undoImport(connection: Connection, importId: number, caller: Caller): Promise<UndoResult> {
  await beginTransaction(connection);
  try {
    const imp = await executeQuery(
      connection,
      `SELECT UndoneAt, SYSUTCDATETIME() AS Now FROM dbo.KeyImports WITH (UPDLOCK, ROWLOCK) WHERE Id = @ImportId`,
      [importParam(importId)],
    );
    if (imp.length === 0) {
      await rollbackQuietly(connection);
      return { ok: false, status: 404, code: "IMPORT_NOT_FOUND", error: "Import not found" };
    }
    const now = { name: "Now", type: TYPES.DateTime2, value: imp[0].Now };

    await lockImportKeys(connection, importId, false);
    const items = await executeQuery(
      connection,
      `SELECT k.Id AS KeyId, k.KeyNumber, b.BuildingName, k.IsDeleted, k.Status,
              CASE WHEN k.Version = i.VersionAtImport THEN 1 ELSE 0 END AS SameVersion,
              (SELECT COUNT(*) FROM dbo.KeyCheckouts kc WHERE kc.KeyId = k.Id) AS Checkouts
       FROM dbo.KeyImportItems i
       JOIN dbo.Keys k ON k.Id = i.KeyId
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       WHERE i.ImportId = @ImportId AND i.UndoneAt IS NULL
       ORDER BY k.Id`,
      [importParam(importId)],
    );
    if (items.length === 0) {
      await rollbackQuietly(connection);
      return { ok: false, status: 409, code: "ALREADY_UNDONE", error: "Every key of this import has already been undone." };
    }
    const archivable: number[] = [];
    const leftAlone: LeftAlone[] = [];
    const named = new Map<number, { keyNumber: string; buildingName: string }>();
    for (const r of items) {
      const row: ItemRow = {
        keyId: r.KeyId, keyNumber: String(r.KeyNumber), buildingName: String(r.BuildingName),
        archived: isTrue(r.IsDeleted), status: r.Status,
        sameVersion: r.SameVersion === 1 || r.SameVersion === true, checkouts: Number(r.Checkouts) || 0,
      };
      named.set(row.keyId, row);
      const why = undoBlocker(row);
      if (why) leftAlone.push({ keyId: row.keyId, keyNumber: row.keyNumber, buildingName: row.buildingName, reason: why, reasonText: REASON_TEXT[why] });
      else archivable.push(row.keyId);
    }

    // The archive itself carries every "untouched" condition and reports what it really archived
    // (OUTPUT), so it cannot archive a key the conditions no longer hold for, whatever happened since
    // the evidence was read.
    const archived: number[] = [];
    for (let i = 0; i < archivable.length; i += 200) {
      const { list: PLACEHOLDERS, params } = inList("K", archivable.slice(i, i + 200));
      const done = await executeQuery(
        connection,
        `UPDATE k
         SET IsDeleted = 1, DeletedAt = @Now, DeletedById = @ById, DeletedByName = @ByName
         OUTPUT inserted.Id
         FROM dbo.Keys k
         JOIN dbo.KeyImportItems i ON i.KeyId = k.Id
         WHERE i.ImportId = @ImportId AND i.UndoneAt IS NULL AND k.Id IN (${PLACEHOLDERS})
           AND k.IsDeleted = 0 AND k.Status <> 'lost' AND k.Version = i.VersionAtImport
           AND NOT EXISTS (SELECT 1 FROM dbo.KeyCheckouts kc WHERE kc.KeyId = k.Id)`,
        [...params, now, importParam(importId),
          { name: "ById", type: TYPES.NVarChar, value: caller.id }, { name: "ByName", type: TYPES.NVarChar, value: caller.name }],
      );
      archived.push(...done.map((d: any) => d.Id as number));
    }
    const got = new Set(archived);
    for (const id of archivable) {
      if (got.has(id)) continue;
      const n = named.get(id)!;
      leftAlone.push({ keyId: id, keyNumber: n.keyNumber, buildingName: n.buildingName, reason: "changed", reasonText: REASON_TEXT.changed });
    }
    if (archived.length === 0) {
      await rollbackQuietly(connection); // nothing archived: nothing is marked undone
      return { ok: true, archived: 0, leftAlone };
    }

    for (let i = 0; i < archived.length; i += 200) {
      const { list: PLACEHOLDERS, params } = inList("K", archived.slice(i, i + 200));
      // Remember the Version the archive left, so a put-back restores only keys nobody has touched since.
      await executeQuery(
        connection,
        `UPDATE i SET UndoneAt = @Now, UndoneVersion = k.Version
         FROM dbo.KeyImportItems i JOIN dbo.Keys k ON k.Id = i.KeyId
         WHERE i.ImportId = @ImportId AND i.KeyId IN (${PLACEHOLDERS})`,
        [...params, now, importParam(importId)],
      );
    }
    // The import row holds the latest undo; the function log (undoKeyImport) holds every one.
    await executeQuery(
      connection,
      `UPDATE dbo.KeyImports
       SET UndoneAt = @Now, UndoneById = @ById, UndoneByName = @ByName, UndoneCount = @Count
       WHERE Id = @ImportId`,
      [
        now,
        { name: "ById", type: TYPES.NVarChar, value: caller.id },
        { name: "ByName", type: TYPES.NVarChar, value: caller.name },
        { name: "Count", type: TYPES.Int, value: archived.length },
        importParam(importId),
      ],
    );
    await recordAction(connection, importId, "undo", archived.length, leftAlone.length, caller);
    await commitTransaction(connection);
    return { ok: true, archived: archived.length, leftAlone };
  } catch (error) {
    await rollbackQuietly(connection);
    throw error;
  }
}

export type RedoResult =
  | { ok: true; restored: number; leftAlone: { keyId: number; keyNumber: string; buildingName: string; reasonText: string }[] }
  | { ok: false; status: 404 | 409; code: string; error: string };

/**
 * Puts back the keys an undo archived and nobody has touched since. A restored key becomes a candidate
 * for a later undo again (its item is reset and its VersionAtImport re-recorded: it is exactly as the
 * import made it, and that is what undo's evidence compares against). A put-back that restores nothing
 * writes nothing.
 */
export async function redoImport(connection: Connection, importId: number, caller: Caller): Promise<RedoResult> {
  await beginTransaction(connection);
  try {
    const imp = await executeQuery(
      connection,
      `SELECT UndoneAt, RedoneAt, SYSUTCDATETIME() AS Now FROM dbo.KeyImports WITH (UPDLOCK, ROWLOCK) WHERE Id = @ImportId`,
      [importParam(importId)],
    );
    if (imp.length === 0) {
      await rollbackQuietly(connection);
      return { ok: false, status: 404, code: "IMPORT_NOT_FOUND", error: "Import not found" };
    }
    if (imp[0].UndoneAt == null) {
      await rollbackQuietly(connection);
      return { ok: false, status: 409, code: "NOT_UNDONE", error: "This import has not been undone, so there is nothing to put back." };
    }
    const now = { name: "Now", type: TYPES.DateTime2, value: imp[0].Now };

    await lockImportKeys(connection, importId, true);
    const items = await executeQuery(
      connection,
      `SELECT k.Id AS KeyId, k.KeyNumber, b.BuildingName, k.IsDeleted,
              CASE WHEN k.Version = i.UndoneVersion THEN 1 ELSE 0 END AS SameVersion
       FROM dbo.KeyImportItems i
       JOIN dbo.Keys k ON k.Id = i.KeyId
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       WHERE i.ImportId = @ImportId AND i.UndoneAt IS NOT NULL
       ORDER BY k.Id`,
      [importParam(importId)],
    );
    if (items.length === 0) {
      await rollbackQuietly(connection);
      return { ok: false, status: 409, code: "ALREADY_RESTORED", error: "Every key this import's undo archived has already been put back." };
    }
    const restorable: number[] = [];
    const leftAlone: { keyId: number; keyNumber: string; buildingName: string; reasonText: string }[] = [];
    const named = new Map<number, { keyId: number; keyNumber: string; buildingName: string }>();
    for (const r of items) {
      const archived = isTrue(r.IsDeleted);
      const same = r.SameVersion === 1 || r.SameVersion === true;
      const info = { keyId: r.KeyId as number, keyNumber: String(r.KeyNumber), buildingName: String(r.BuildingName) };
      named.set(info.keyId, info);
      if (archived && same) restorable.push(info.keyId);
      else leftAlone.push({ ...info, reasonText: archived ? "Changed since the undo." : "Already restored." });
    }
    const restored: number[] = [];
    for (let i = 0; i < restorable.length; i += 200) {
      const { list: PLACEHOLDERS, params } = inList("K", restorable.slice(i, i + 200));
      // Same shape as undo: the conditions live in the statement, and OUTPUT says what it restored.
      const done = await executeQuery(
        connection,
        `UPDATE k SET IsDeleted = 0, Status = 'active'
         OUTPUT inserted.Id
         FROM dbo.Keys k
         JOIN dbo.KeyImportItems i ON i.KeyId = k.Id
         WHERE i.ImportId = @ImportId AND i.UndoneAt IS NOT NULL AND k.Id IN (${PLACEHOLDERS})
           AND k.IsDeleted = 1 AND k.Version = i.UndoneVersion`,
        [...params, importParam(importId)],
      );
      restored.push(...done.map((d: any) => d.Id as number));
    }
    const got = new Set(restored);
    for (const id of restorable) {
      if (!got.has(id)) leftAlone.push({ ...named.get(id)!, reasonText: "Changed while the put-back was running." });
    }
    if (restored.length === 0) {
      await rollbackQuietly(connection);
      return { ok: true, restored: 0, leftAlone };
    }
    for (let i = 0; i < restored.length; i += 200) {
      const { list: PLACEHOLDERS, params } = inList("K", restored.slice(i, i + 200));
      await executeQuery(
        connection,
        `UPDATE i SET UndoneAt = NULL, UndoneVersion = NULL, VersionAtImport = k.Version
         FROM dbo.KeyImportItems i JOIN dbo.Keys k ON k.Id = i.KeyId
         WHERE i.ImportId = @ImportId AND i.KeyId IN (${PLACEHOLDERS})`,
        [...params, importParam(importId)],
      );
    }
    await executeQuery(
      connection,
      `UPDATE dbo.KeyImports SET RedoneAt = @Now, RedoneById = @ById, RedoneByName = @ByName WHERE Id = @ImportId`,
      [
        now,
        { name: "ById", type: TYPES.NVarChar, value: caller.id },
        { name: "ByName", type: TYPES.NVarChar, value: caller.name },
        importParam(importId),
      ],
    );
    await recordAction(connection, importId, "redo", restored.length, leftAlone.length, caller);
    await commitTransaction(connection);
    return { ok: true, restored: restored.length, leftAlone };
  } catch (error) {
    await rollbackQuietly(connection);
    throw error;
  }
}
