// The parse-and-validate step of the key import, as pure functions. previewKeyImport and
// bulkImportKeys both call analyseKeyRows with the same inputs, so what the preview promises is
// what the import does. No database, no I/O here.

import {
  CODE_SUB_TYPES, ITEM_TYPES, KEY_NUMBER_PATTERN, KEY_NUMBER_RULE, KEY_SUB_TYPES, REGISTRATIONS,
} from "./rules";

export interface RawKeyRow { rowNum: number; cells: Record<string, string> }

export interface KeyLookups {
  /** Lower-cased trimmed building name to BuildingID. */
  buildings: ReadonlyMap<string, number>;
  /** Lower-cased trimmed tenancy name to TenantId. */
  tenancies: ReadonlyMap<string, number>;
}

/** A key already in Floorplan, archived or not. */
export interface ExistingKey { id: number; buildingId: number; keyNumber: string; archived: boolean }

export interface KeyToCreate {
  buildingId: number;
  buildingName: string;
  tenancyId: number | null;
  level: string;
  keyNumber: string;
  itemType: string;
  subType: string | null;
  registration: string;
  description: string;
  storageLocation: string | null;
}

export type KeyRowStatus = "new" | "exists" | "similar" | "repeated" | "invalid";

export interface KeyRowResult {
  row: number;
  status: KeyRowStatus;
  buildingName: string;
  keyNumber: string;
  level: string;
  description: string;
  itemType: string;
  /** Invalid rows: why. */
  reason?: string;
  /** exists and similar: the key in Floorplan. */
  existing?: { id: number; keyNumber: string; archived: boolean };
  /** similar: the earlier row of this file it resembles (instead of a key in Floorplan). */
  similarToRow?: number;
  /** repeated: the earlier row of this file that creates the key. */
  repeatOfRow?: number;
  /** What would be inserted; set on every valid row, left out of the preview's JSON. */
  create?: KeyToCreate;
}

/** Same building and the same number once spaces, hyphens, dots, underscores, slashes and case are removed. */
export function looseKeyNumber(keyNumber: string): string {
  return keyNumber.replace(/[\s._/-]/g, "").toLowerCase();
}
const exactKeyNumber = (keyNumber: string): string => keyNumber.trim().toLowerCase();

interface Validated {
  row: number;
  create?: KeyToCreate;
  reason?: string;
  shown: Pick<KeyRowResult, "buildingName" | "keyNumber" | "level" | "description" | "itemType">;
}

export function validateKeyRow({ rowNum, cells: r }: RawKeyRow, lookups: KeyLookups): Validated {
  const buildingName = (r["Building"] ?? "").trim();
  const keyNumber = (r["Key Number"] ?? "").trim();
  const level = (r["Level"] ?? "").trim();
  const description = (r["Description"] ?? "").trim();
  const itemType = (r["Item Type"] ?? "key").trim().toLowerCase() || "key";
  const shown = { buildingName, keyNumber, level, description, itemType };
  const bad = (reason: string): Validated => ({ row: rowNum, reason, shown });

  if (!buildingName || !keyNumber || !description) return bad("Building, Key Number, and Description are required");
  if (!KEY_NUMBER_PATTERN.test(keyNumber)) return bad(`Key Number "${keyNumber}": ${KEY_NUMBER_RULE}`);
  // The column sizes of dbo.Keys (migration 030), so the preview refuses what the database would truncate-fail.
  for (const [label, value, max] of [
    ["Key Number", keyNumber, 50], ["Level", level, 50], ["Description", description, 200],
    ["Storage Location", (r["Storage Location"] ?? "").trim(), 200], ["Sub Type", (r["Sub Type"] ?? "").trim(), 50],
  ] as const) {
    if (value.length > max) return bad(`${label} is too long: ${value.length} characters, at most ${max}`);
  }
  if (!(ITEM_TYPES as readonly string[]).includes(itemType)) {
    return bad(`Item Type "${itemType}" must be one of: ${ITEM_TYPES.join(", ")}`);
  }
  const buildingId = lookups.buildings.get(buildingName.toLowerCase());
  if (!buildingId) return bad(`Building "${buildingName}" not found`);

  const tenancyName = (r["Tenancy Name"] ?? "").trim();
  const tenancyId = tenancyName ? (lookups.tenancies.get(tenancyName.toLowerCase()) ?? null) : null;
  if (tenancyName && tenancyId === null) return bad(`Tenancy "${tenancyName}" not found`);

  const subType = (r["Sub Type"] ?? "").trim() || null;
  const registration = (r["Registration"] ?? "standard").trim().toLowerCase() || "standard";
  const storageLocation = (r["Storage Location"] ?? "").trim() || null;
  if (!(REGISTRATIONS as readonly string[]).includes(registration)) {
    return bad(`Registration "${registration}" must be one of: ${REGISTRATIONS.join(", ")}`);
  }
  if (subType) {
    const allowed = itemType === "code" ? CODE_SUB_TYPES : KEY_SUB_TYPES;
    if (!(allowed as readonly string[]).includes(subType)) return bad(`Sub Type "${subType}" is not valid for item type "${itemType}"`);
  }
  return {
    row: rowNum,
    shown,
    create: { buildingId, buildingName, tenancyId, level, keyNumber, itemType, subType, registration, description, storageLocation },
  };
}

/**
 * Sorts every row of a file into exactly one status, in this order: invalid; exists (the exact number in
 * that building, archived keys included: the database's unique rule refuses these); repeated (an exact
 * repeat of an earlier row of the same file, which creates the key once); similar (equal to a key in
 * Floorplan or to an earlier row once spaces, hyphens, dots and case are ignored); new.
 */
export function analyseKeyRows(
  rows: readonly RawKeyRow[],
  lookups: KeyLookups,
  existing: readonly ExistingKey[],
): KeyRowResult[] {
  const exact = new Map<string, ExistingKey>();
  const loose = new Map<string, ExistingKey>();
  for (const k of existing) {
    exact.set(`${k.buildingId}|${exactKeyNumber(k.keyNumber)}`, k);
    const lk = `${k.buildingId}|${looseKeyNumber(k.keyNumber)}`;
    const had = loose.get(lk);
    if (!had || (had.archived && !k.archived)) loose.set(lk, k); // prefer a live key over an archived one
  }
  const fileExact = new Map<string, number>();
  const fileLoose = new Map<string, number>();

  return rows.map((raw): KeyRowResult => {
    const v = validateKeyRow(raw, lookups);
    const base = { row: raw.rowNum, ...v.shown };
    const c = v.create;
    if (!c) return { ...base, status: "invalid", reason: v.reason };

    const ek = `${c.buildingId}|${exactKeyNumber(c.keyNumber)}`;
    const lk = `${c.buildingId}|${looseKeyNumber(c.keyNumber)}`;
    const hit = exact.get(ek);
    if (hit) return { ...base, status: "exists", existing: { id: hit.id, keyNumber: hit.keyNumber, archived: hit.archived }, create: c };
    const earlier = fileExact.get(ek);
    if (earlier !== undefined) return { ...base, status: "repeated", repeatOfRow: earlier, create: c };

    const near = loose.get(lk);
    const nearRow = fileLoose.get(lk);
    if (near || nearRow !== undefined) {
      fileExact.set(ek, raw.rowNum);
      return near
        ? { ...base, status: "similar", existing: { id: near.id, keyNumber: near.keyNumber, archived: near.archived }, create: c }
        : { ...base, status: "similar", similarToRow: nearRow, create: c };
    }
    fileExact.set(ek, raw.rowNum);
    fileLoose.set(lk, raw.rowNum);
    return { ...base, status: "new", create: c };
  });
}

export interface KeyImportCounts { new: number; exists: number; similar: number; repeated: number; invalid: number }
export function countKeyRows(results: readonly KeyRowResult[]): KeyImportCounts {
  const counts: KeyImportCounts = { new: 0, exists: 0, similar: 0, repeated: 0, invalid: 0 };
  for (const r of results) counts[r.status]++;
  return counts;
}

/** What the import creates: every new row plus the similar rows the request ticked. */
export function rowsToCreate(results: readonly KeyRowResult[], includeRows: ReadonlySet<number>): KeyRowResult[] {
  return results.filter((r) => r.status === "new" || (r.status === "similar" && includeRows.has(r.row)));
}
