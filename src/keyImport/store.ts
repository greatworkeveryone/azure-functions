// The database side of the key import: lookups for the preview and the import, the import itself,
// the history, undo and redo. Nothing here deletes a row: undo archives keys through the columns
// deleteKey uses (IsDeleted, DeletedAt, DeletedById, DeletedByName), and redo restores them the way
// restoreKey does. The preview functions only SELECT.

import { TYPES, type Connection } from "tedious";
import { beginTransaction, commitTransaction, executeQuery, type SqlParam } from "../db";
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
    `SELECT TOP 1 Id, ImportedAt, ImportedByName, UndoneAt, RedoneAt
     FROM dbo.KeyImports WHERE FileSha256 = @Sha ORDER BY ImportedAt DESC, Id DESC`,
    [{ name: "Sha", type: TYPES.Char, value: sha256 }],
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    importId: r.Id,
    importedAt: toIso(r.ImportedAt),
    importedByName: r.ImportedByName,
    undone: r.UndoneAt != null && r.RedoneAt == null,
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
      } catch (err: any) {
        if (String(err?.message).includes("UQ_Keys_Building_KeyNumber")) {
          outcome.duplicatesSkipped.push({ keyNumber: c.keyNumber, buildingName: c.buildingName });
        } else {
          outcome.errors.push({ row: r.row, reason: err.message });
        }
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

export interface KeyImportSummary {
  id: number; fileName: string; rowCount: number; createdCount: number; skippedCount: number; errorCount: number;
  importedByName: string; importedAt: string;
  undoneAt: string | null; undoneByName: string | null; undoneCount: number | null;
  redoneAt: string | null; redoneByName: string | null;
  /** "live": its keys are in Floorplan. "undone": archived by an undo. "restored": undone, then put back. */
  state: "live" | "undone" | "restored";
  canUndo: boolean;
  canRedo: boolean;
}

export async function listKeyImports(connection: Connection): Promise<KeyImportSummary[]> {
  const rows = await executeQuery(
    connection,
    `SELECT TOP 200 Id, FileName, [RowCount] AS RowCnt, CreatedCount, SkippedCount, ErrorCount, ImportedByName, ImportedAt,
            UndoneAt, UndoneByName, UndoneCount, RedoneAt, RedoneByName
     FROM dbo.KeyImports ORDER BY ImportedAt DESC, Id DESC`,
    [],
  );
  return rows.map((r: any): KeyImportSummary => {
    const undone = r.UndoneAt != null;
    const redone = r.RedoneAt != null;
    return {
      id: r.Id, fileName: r.FileName, rowCount: r.RowCnt, createdCount: r.CreatedCount, skippedCount: r.SkippedCount, errorCount: r.ErrorCount,
      importedByName: r.ImportedByName, importedAt: toIso(r.ImportedAt),
      undoneAt: undone ? toIso(r.UndoneAt) : null, undoneByName: r.UndoneByName ?? null, undoneCount: r.UndoneCount ?? null,
      redoneAt: redone ? toIso(r.RedoneAt) : null, redoneByName: r.RedoneByName ?? null,
      state: !undone ? "live" : redone ? "restored" : "undone",
      canUndo: !undone,
      canRedo: undone && !redone,
    };
  });
}

// ── Undo and redo ────────────────────────────────────────────────────────────

export type LeftAloneReason = "checked_out" | "lost" | "edited" | "archived";
export interface LeftAlone { keyId: number; keyNumber: string; buildingName: string; reason: LeftAloneReason; reasonText: string }

const REASON_TEXT: Record<LeftAloneReason, string> = {
  archived: "Already archived.",
  lost: "Reported lost.",
  checked_out: "Has been checked out.",
  edited: "Edited since it was imported.",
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

export async function undoImport(connection: Connection, importId: number, caller: Caller): Promise<UndoResult> {
  await beginTransaction(connection);
  try {
    const imp = await executeQuery(
      connection,
      `SELECT UndoneAt, SYSUTCDATETIME() AS Now FROM dbo.KeyImports WITH (UPDLOCK, ROWLOCK) WHERE Id = @ImportId`,
      [{ name: "ImportId", type: TYPES.Int, value: importId }],
    );
    if (imp.length === 0) {
      await rollbackQuietly(connection);
      return { ok: false, status: 404, code: "IMPORT_NOT_FOUND", error: "Import not found" };
    }
    if (imp[0].UndoneAt != null) {
      await rollbackQuietly(connection);
      return { ok: false, status: 409, code: "ALREADY_UNDONE", error: "This import has already been undone." };
    }
    const now = { name: "Now", type: TYPES.DateTime2, value: imp[0].Now };

    // Lock every key of the import, then judge each from its own evidence.
    const items = await executeQuery(
      connection,
      `SELECT k.Id AS KeyId, k.KeyNumber, b.BuildingName, k.IsDeleted, k.Status,
              CASE WHEN k.Version = i.VersionAtImport THEN 1 ELSE 0 END AS SameVersion,
              (SELECT COUNT(*) FROM dbo.KeyCheckouts kc WHERE kc.KeyId = k.Id) AS Checkouts
       FROM dbo.KeyImportItems i
       JOIN dbo.Keys k WITH (UPDLOCK, ROWLOCK) ON k.Id = i.KeyId
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       WHERE i.ImportId = @ImportId
       ORDER BY k.Id`,
      [{ name: "ImportId", type: TYPES.Int, value: importId }],
    );
    const archivable: number[] = [];
    const leftAlone: LeftAlone[] = [];
    for (const r of items) {
      const row: ItemRow = {
        keyId: r.KeyId, keyNumber: String(r.KeyNumber), buildingName: String(r.BuildingName),
        archived: r.IsDeleted === true || r.IsDeleted === 1, status: r.Status,
        sameVersion: r.SameVersion === 1 || r.SameVersion === true, checkouts: Number(r.Checkouts) || 0,
      };
      const why = undoBlocker(row);
      if (why) leftAlone.push({ keyId: row.keyId, keyNumber: row.keyNumber, buildingName: row.buildingName, reason: why, reasonText: REASON_TEXT[why] });
      else archivable.push(row.keyId);
    }

    for (let i = 0; i < archivable.length; i += 200) {
      const chunk = archivable.slice(i, i + 200);
      const { list: PLACEHOLDERS, params } = inList("K", chunk);
      // The same columns deleteKey sets. IsDeleted = 0 in the WHERE is belt and braces under the lock.
      await executeQuery(
        connection,
        `UPDATE dbo.Keys
         SET IsDeleted = 1, DeletedAt = @Now, DeletedById = @ById, DeletedByName = @ByName
         WHERE Id IN (${PLACEHOLDERS}) AND IsDeleted = 0`,
        [...params, now, { name: "ById", type: TYPES.NVarChar, value: caller.id }, { name: "ByName", type: TYPES.NVarChar, value: caller.name }],
      );
      // Remember the Version the archive left, so redo restores only keys nobody has touched since.
      await executeQuery(
        connection,
        `UPDATE i SET UndoneAt = @Now, UndoneVersion = k.Version
         FROM dbo.KeyImportItems i JOIN dbo.Keys k ON k.Id = i.KeyId
         WHERE i.ImportId = @ImportId AND i.KeyId IN (${PLACEHOLDERS})`,
        [...params, now, { name: "ImportId", type: TYPES.Int, value: importId }],
      );
    }

    await executeQuery(
      connection,
      `UPDATE dbo.KeyImports
       SET UndoneAt = @Now, UndoneById = @ById, UndoneByName = @ByName, UndoneCount = @Count
       WHERE Id = @ImportId`,
      [
        now,
        { name: "ById", type: TYPES.NVarChar, value: caller.id },
        { name: "ByName", type: TYPES.NVarChar, value: caller.name },
        { name: "Count", type: TYPES.Int, value: archivable.length },
        { name: "ImportId", type: TYPES.Int, value: importId },
      ],
    );
    await commitTransaction(connection);
    return { ok: true, archived: archivable.length, leftAlone };
  } catch (error) {
    await rollbackQuietly(connection);
    throw error;
  }
}

export type RedoResult =
  | { ok: true; restored: number; leftAlone: { keyId: number; keyNumber: string; buildingName: string; reasonText: string }[] }
  | { ok: false; status: 404 | 409; code: string; error: string };

export async function redoImport(connection: Connection, importId: number, caller: Caller): Promise<RedoResult> {
  await beginTransaction(connection);
  try {
    const imp = await executeQuery(
      connection,
      `SELECT UndoneAt, RedoneAt, SYSUTCDATETIME() AS Now FROM dbo.KeyImports WITH (UPDLOCK, ROWLOCK) WHERE Id = @ImportId`,
      [{ name: "ImportId", type: TYPES.Int, value: importId }],
    );
    if (imp.length === 0) {
      await rollbackQuietly(connection);
      return { ok: false, status: 404, code: "IMPORT_NOT_FOUND", error: "Import not found" };
    }
    if (imp[0].UndoneAt == null) {
      await rollbackQuietly(connection);
      return { ok: false, status: 409, code: "NOT_UNDONE", error: "This import has not been undone, so there is nothing to put back." };
    }
    if (imp[0].RedoneAt != null) {
      await rollbackQuietly(connection);
      return { ok: false, status: 409, code: "ALREADY_RESTORED", error: "This import has already been put back." };
    }
    const now = { name: "Now", type: TYPES.DateTime2, value: imp[0].Now };

    // Only keys this import's undo archived (it recorded UndoneVersion for them), and only while
    // they are still exactly as the undo left them.
    const items = await executeQuery(
      connection,
      `SELECT k.Id AS KeyId, k.KeyNumber, b.BuildingName, k.IsDeleted,
              CASE WHEN k.Version = i.UndoneVersion THEN 1 ELSE 0 END AS SameVersion
       FROM dbo.KeyImportItems i
       JOIN dbo.Keys k WITH (UPDLOCK, ROWLOCK) ON k.Id = i.KeyId
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       WHERE i.ImportId = @ImportId AND i.UndoneAt IS NOT NULL
       ORDER BY k.Id`,
      [{ name: "ImportId", type: TYPES.Int, value: importId }],
    );
    const restorable: number[] = [];
    const leftAlone: { keyId: number; keyNumber: string; buildingName: string; reasonText: string }[] = [];
    for (const r of items) {
      const archived = r.IsDeleted === true || r.IsDeleted === 1;
      const same = r.SameVersion === 1 || r.SameVersion === true;
      const info = { keyId: r.KeyId as number, keyNumber: String(r.KeyNumber), buildingName: String(r.BuildingName) };
      if (archived && same) restorable.push(info.keyId);
      else leftAlone.push({ ...info, reasonText: archived ? "Changed since the undo." : "Already restored." });
    }
    for (let i = 0; i < restorable.length; i += 200) {
      const { list: PLACEHOLDERS, params } = inList("K", restorable.slice(i, i + 200));
      await executeQuery(
        connection,
        `UPDATE dbo.Keys SET IsDeleted = 0, Status = 'active' WHERE Id IN (${PLACEHOLDERS}) AND IsDeleted = 1`,
        params,
      );
    }
    await executeQuery(
      connection,
      `UPDATE dbo.KeyImports SET RedoneAt = @Now, RedoneById = @ById, RedoneByName = @ByName WHERE Id = @ImportId`,
      [
        now,
        { name: "ById", type: TYPES.NVarChar, value: caller.id },
        { name: "ByName", type: TYPES.NVarChar, value: caller.name },
        { name: "ImportId", type: TYPES.Int, value: importId },
      ],
    );
    await commitTransaction(connection);
    return { ok: true, restored: restorable.length, leftAlone };
  } catch (error) {
    await rollbackQuietly(connection);
    throw error;
  }
}
