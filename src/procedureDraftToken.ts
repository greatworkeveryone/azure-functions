// The token a procedure draft is saved or published against (DL-2). A 16-hex-character string is the
// row's RowVer (migration 225); any other string is the draft's CreatedAt, the older token. The client
// treats it as opaque. While the column is absent (migration 225 not applied) the older token is used
// and the column is looked for again every five minutes.

import type { Connection } from "tedious";
import { executeQuery } from "./db";

export const ROW_VER_RE = /^[0-9a-f]{16}$/;
export const ROW_VER_REPROBE_MS = 5 * 60 * 1000;

let probe: Promise<boolean> | null = null;
let probedAt = 0;

export function resetProcedureRowVerProbe(): void {
  probe = null;
  probedAt = 0;
}

export async function procedureRowVerExists(connection: Connection, now: number = Date.now()): Promise<boolean> {
  if (probe && now - probedAt >= ROW_VER_REPROBE_MS && !(await probe)) probe = null;
  if (!probe) {
    probedAt = now;
    probe = executeQuery(connection, `SELECT COL_LENGTH(N'dbo.ProcedureVersions', N'RowVer') AS Len`, []).then((rows) => rows[0]?.Len != null);
    probe.catch(() => { probe = null; });
  }
  return probe;
}

export type DraftToken = { hex: string; kind: "version" } | { at: Date; kind: "time" } | { kind: "none" } | { kind: "bad" };

export function parseDraftToken(raw: unknown): DraftToken {
  if (raw === undefined || raw === null) return { kind: "none" };
  const text = String(raw);
  if (ROW_VER_RE.test(text)) return { hex: text, kind: "version" };
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? { kind: "bad" } : { at, kind: "time" };
}

export const rowVerHex = (value: unknown): string | undefined => (Buffer.isBuffer(value) ? value.toString("hex") : undefined);
