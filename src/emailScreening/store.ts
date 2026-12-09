// The screening record (migration 213). This file only ever INSERTs into dbo.EmailScreenings and
// dbo.EmailScreeningOverrides and SELECTs from them and from dbo.Emails; a guard test
// (email-screening-guards.test.ts) fails if any code updates, deletes or alters them, and the tables refuse
// it themselves through triggers. Every value written is a bound parameter: codes and enumerated words,
// parsed facts, and a manager's own reason. Nothing a model wrote is among them except fixed labels.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "../db";
import { RULES_VERSION, type Finding, type RiskLevel, type ScreeningInput, type ScreeningResult, type ToneLabel, type ToneStatus } from "./types";

export type ScreenedBy = "timer" | "gate";
export type StoredLevel = RiskLevel | "unscreened";

export interface StoredScreening {
  createdAt: Date | null;
  emailId: number;
  findings: Finding[];
  level: StoredLevel;
  screeningId: number;
  toneLabels: ToneLabel[];
  toneRefusal: string | null;
  toneStatus: ToneStatus;
}

export interface StoredOverride {
  actorName: string;
  actorRole: string | null;
  createdAt: Date | null;
  emailId: number;
  overrideId: number;
  reason: string;
  screeningId: number;
}

const MAX_EMAIL_CHARS = 200_000;
/** When a body is over the limit the end is kept as well as the start: padding is added in the middle or the front. */
const TAIL_CHARS = 20_000;

function readBody(value: unknown): { body: string | null; truncated: boolean } {
  if (typeof value !== "string") return { body: null, truncated: false };
  if (value.length <= MAX_EMAIL_CHARS) return { body: value, truncated: false };
  return { body: `${value.slice(0, MAX_EMAIL_CHARS - TAIL_CHARS - 1)}\n${value.slice(-TAIL_CHARS)}`, truncated: true };
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function toStored(row: Record<string, unknown>): StoredScreening {
  return {
    createdAt: row.CreatedAt instanceof Date ? row.CreatedAt : null,
    emailId: Number(row.EmailId),
    findings: parseJson<Finding[]>(row.Findings, []),
    level: row.Level as StoredLevel,
    screeningId: Number(row.ScreeningId),
    toneLabels: parseJson<ToneLabel[]>(row.ToneLabels, []),
    toneRefusal: typeof row.ToneRefusal === "string" ? row.ToneRefusal : null,
    toneStatus: row.ToneStatus as ToneStatus,
  };
}

const INSERT_SCREENING = `INSERT INTO dbo.EmailScreenings
  (EmailId, Level, ToneStatus, ToneRefusal, ToneLabels, Findings, RulesVersion, PromptVersion, ScreenedBy)
  OUTPUT INSERTED.ScreeningId
  VALUES (@EmailId, @Level, @ToneStatus, @ToneRefusal, @ToneLabels, @Findings, @RulesVersion, @PromptVersion, @ScreenedBy)`;

/** Appends one screening row. Returns its id. */
export async function insertScreening(
  connection: Connection,
  emailId: number,
  result: ScreeningResult | { level: "unscreened"; findings: Finding[]; toneLabels: ToneLabel[]; toneRefusal: string | null; toneStatus: ToneStatus },
  by: ScreenedBy,
  promptVersion: string | null,
): Promise<number> {
  const rows = await executeQuery(connection, INSERT_SCREENING, [
    { name: "EmailId", type: TYPES.Int, value: emailId },
    { name: "Level", type: TYPES.VarChar, value: result.level },
    { name: "ToneStatus", type: TYPES.VarChar, value: result.toneStatus },
    { name: "ToneRefusal", type: TYPES.VarChar, value: result.toneRefusal },
    { name: "ToneLabels", type: TYPES.NVarChar, value: result.toneLabels.length > 0 ? JSON.stringify(result.toneLabels) : null },
    { name: "Findings", type: TYPES.NVarChar, value: JSON.stringify(result.findings) },
    { name: "RulesVersion", type: TYPES.VarChar, value: RULES_VERSION },
    { name: "PromptVersion", type: TYPES.VarChar, value: promptVersion },
    { name: "ScreenedBy", type: TYPES.VarChar, value: by },
  ]);
  return Number(rows[0]?.ScreeningId);
}

const LATEST = `SELECT s.ScreeningId, s.EmailId, s.CreatedAt, s.Level, s.ToneStatus, s.ToneRefusal, s.ToneLabels, s.Findings
  FROM dbo.EmailScreenings s
  WHERE s.EmailId IN (SELECT CAST([value] AS INT) FROM OPENJSON(@Ids))
    AND s.ScreeningId = (SELECT MAX(x.ScreeningId) FROM dbo.EmailScreenings x WHERE x.EmailId = s.EmailId)`;

/** The newest screening of each email asked about (an email with none is simply absent). */
export async function latestScreenings(connection: Connection, emailIds: readonly number[]): Promise<Map<number, StoredScreening>> {
  const out = new Map<number, StoredScreening>();
  if (emailIds.length === 0) return out;
  const rows = await executeQuery(connection, LATEST, [{ name: "Ids", type: TYPES.NVarChar, value: JSON.stringify(emailIds) }]);
  for (const row of rows) {
    const stored = toStored(row);
    out.set(stored.emailId, stored);
  }
  return out;
}

const OVERRIDES = `SELECT o.OverrideId, o.EmailId, o.ScreeningId, o.CreatedAt, o.ActorName, o.ActorRole, o.Reason
  FROM dbo.EmailScreeningOverrides o
  WHERE o.ScreeningId IN (SELECT CAST([value] AS INT) FROM OPENJSON(@Ids))
  ORDER BY o.OverrideId`;

export async function overridesFor(connection: Connection, screeningIds: readonly number[]): Promise<StoredOverride[]> {
  if (screeningIds.length === 0) return [];
  const rows = await executeQuery(connection, OVERRIDES, [{ name: "Ids", type: TYPES.NVarChar, value: JSON.stringify(screeningIds) }]);
  return rows.map((row) => ({
    actorName: String(row.ActorName),
    actorRole: typeof row.ActorRole === "string" ? row.ActorRole : null,
    createdAt: row.CreatedAt instanceof Date ? row.CreatedAt : null,
    emailId: Number(row.EmailId),
    overrideId: Number(row.OverrideId),
    reason: String(row.Reason),
    screeningId: Number(row.ScreeningId),
  }));
}

const INSERT_OVERRIDE = `INSERT INTO dbo.EmailScreeningOverrides (EmailId, ScreeningId, LevelAtOverride, ActorName, ActorOid, ActorRole, Reason)
  OUTPUT INSERTED.OverrideId
  VALUES (@EmailId, @ScreeningId, @Level, @ActorName, @ActorOid, @ActorRole, @Reason)`;

export interface NewOverride {
  actorName: string;
  actorOid: string | null;
  actorRole: string | null;
  emailId: number;
  level: StoredLevel;
  reason: string;
  screeningId: number;
}

export async function insertOverride(connection: Connection, override: NewOverride): Promise<number> {
  const rows = await executeQuery(connection, INSERT_OVERRIDE, [
    { name: "EmailId", type: TYPES.Int, value: override.emailId },
    { name: "ScreeningId", type: TYPES.Int, value: override.screeningId },
    { name: "Level", type: TYPES.VarChar, value: override.level },
    { name: "ActorName", type: TYPES.NVarChar, value: override.actorName.slice(0, 160) },
    { name: "ActorOid", type: TYPES.NVarChar, value: override.actorOid?.slice(0, 64) ?? null },
    { name: "ActorRole", type: TYPES.VarChar, value: override.actorRole?.slice(0, 40) ?? null },
    { name: "Reason", type: TYPES.NVarChar, value: override.reason },
  ]);
  return Number(rows[0]?.OverrideId);
}

const EMAIL_COLUMNS = "e.EmailID, e.FromAddress, e.FromName, e.Subject, e.Body, e.AttachmentBlobs, e.Source, e.SenderAuthenticated, e.AuthenticationResults, e.AIParsedData";

export interface EmailForScreening {
  emailId: number;
  input: ScreeningInput;
}

function attachmentNames(raw: unknown): string[] {
  const list = parseJson<unknown[]>(raw, []);
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (typeof entry === "string") return [entry.split("/").pop() ?? entry];
    if (typeof entry === "object" && entry !== null && "fileName" in entry && typeof (entry as { fileName: unknown }).fileName === "string") {
      return [(entry as { fileName: string }).fileName];
    }
    return [];
  });
}

export function toScreeningInput(row: Record<string, unknown>): EmailForScreening {
  const parsed = parseJson<Record<string, unknown> | null>(row.AIParsedData, null);
  const body = readBody(row.Body);
  const text = (value: unknown, max: number): string | null => (typeof value === "string" ? value.slice(0, max) : null);
  return {
    emailId: Number(row.EmailID),
    input: {
      attachmentNames: attachmentNames(row.AttachmentBlobs),
      authenticationResults: text(row.AuthenticationResults, 4000),
      body: body.body,
      bodyTruncated: body.truncated,
      fromAddress: text(row.FromAddress, 500),
      fromName: text(row.FromName, 500),
      readerSuspicious: parsed !== null && typeof parsed === "object" && parsed.suspicious === true,
      senderAuthenticated: row.SenderAuthenticated === null || row.SenderAuthenticated === undefined ? null : row.SenderAuthenticated === true || row.SenderAuthenticated === 1,
      source: text(row.Source, 20),
      subject: text(row.Subject, 1000),
    },
  };
}

export async function loadEmailForScreening(connection: Connection, emailId: number): Promise<EmailForScreening | null> {
  const rows = await executeQuery(connection, `SELECT ${EMAIL_COLUMNS} FROM dbo.Emails e WHERE e.EmailID = @Id`, [{ name: "Id", type: TYPES.Int, value: emailId }]);
  return rows[0] ? toScreeningInput(rows[0]) : null;
}

const UNSCREENED = `SELECT TOP (@Max) ${EMAIL_COLUMNS}
  FROM dbo.Emails e
  WHERE e.ReceivedAt >= @Since
    AND NOT EXISTS (SELECT 1 FROM dbo.EmailScreenings s WHERE s.EmailId = e.EmailID AND s.Level <> 'unscreened')
    AND (SELECT COUNT(*) FROM dbo.EmailScreenings f WHERE f.EmailId = e.EmailID AND f.Level = 'unscreened') < @MaxAttempts
  ORDER BY e.ReceivedAt DESC`;

/** Recent emails with no completed screening, newest first. A row that failed three times is left alone. */
export async function unscreenedEmails(connection: Connection, since: Date, max: number, maxAttempts: number): Promise<EmailForScreening[]> {
  const rows = await executeQuery(connection, UNSCREENED, [
    { name: "Max", type: TYPES.Int, value: max },
    { name: "Since", type: TYPES.DateTime2, value: since },
    { name: "MaxAttempts", type: TYPES.Int, value: maxAttempts },
  ]);
  return rows.map(toScreeningInput);
}
