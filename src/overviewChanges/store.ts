// "Since you last looked" (dbo.UserOverviewVisits, migration 204). The person is
// found by the verified token's object id, never by anything the client sends.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "../db";

export const MAX_CHANGES = 20;
export const MAX_LOOKBACK_DAYS = 14;

const oidParam = (oid: string) => ({ name: "Oid", type: TYPES.NVarChar, value: oid });

/** The job event, in the shape getJob returns its history in (JobEvents columns), minus anything money. */
export type ChangeEvent = {
  JobEventID: number;
  JobID: number;
  CreatedAt: string;
  CreatedBy: string | null;
  Text: string | null;
  NewStatus: string | null;
  ExpectedProgressDate: string | null;
  IsStalled: boolean | null;
  EventType: string | null;
  PurchaseOrderID: number | null;
  QuoteID: number | null;
  InvoiceID: number | null;
  NewAssignee: string | null;
  NewAwaitingRole: string | null;
  CreationSource: string | null;
};

export type Change = {
  eventId: number;
  jobId: number;
  jobTitle: string;
  buildingName: string | null;
  event: ChangeEvent;
  by: string;
  at: string;
};

export type ChangesResult = { since: string | null; changes: Change[] };

// Events about quotes, purchase orders, invoices, payments and on-charges carry
// amounts in their free text. Their text is dropped whole; every other text has
// any currency figure replaced.
const MONEY_EVENT = /quote|invoice|^po_|payment|oncharge|approv/i;
const CURRENCY = /(?:\b(?:AUD|USD|NZD)\s*)?[$£€]\s?\d[\d,]*(?:\.\d+)?(?:\s?[kKmM]\b)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|bucks|AUD)\b/g;

export function scrubText(eventType: string | null, text: string | null): string | null {
  if (text === null || text === undefined) return null;
  if (eventType && MONEY_EVENT.test(eventType)) return null;
  return text.replace(CURRENCY, "an amount");
}

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null);

const OWN_SCOPE = "(j.AssignedToUserID = @UserID OR j.CreatedById = @Oid)";
const RAISED_SCOPE = "j.CreatedById = @Oid AND (e.EventType IN (N'acknowledged', N'info_requested') OR e.NewStatus = N'Done')";

type Visit = { UserID: number; LookedAt: Date | null; DisplayName: string };

async function readVisit(connection: Connection, oid: string): Promise<Visit | null> {
  const rows = (await executeQuery(
    connection,
    `SELECT u.UserID, u.DisplayName, v.LookedAt FROM dbo.AppUsers u
     LEFT JOIN dbo.UserOverviewVisits v ON v.UserID = u.UserID
     WHERE u.EntraOid = @Oid AND u.IsActive = 1`,
    [oidParam(oid)],
  )) as Visit[];
  return rows[0] ?? null;
}

/**
 * What other people did on the caller's jobs since their last visit. Null when no active
 * user has this sign-in. `mayReadJobs` and `showTest` are getJobs' own rule, decided by the
 * handler from the request: the viewJobs role gate and `(IsTest = 0 OR @ShowTest = 1)`.
 */
export async function readChanges(
  connection: Connection,
  oid: string,
  opts: { mayReadJobs: boolean; showTest: boolean; callerName?: string | null; now?: Date; raiserOnly?: boolean },
): Promise<ChangesResult | null> {
  const visit = await readVisit(connection, oid);
  if (!visit) return null;
  if (visit.LookedAt === null) return { since: null, changes: [] };

  const now = opts.now ?? new Date();
  const floor = new Date(now.getTime() - MAX_LOOKBACK_DAYS * 86_400_000);
  const stored = visit.LookedAt instanceof Date ? visit.LookedAt : new Date(visit.LookedAt as unknown as string);
  const since = stored < floor ? floor : stored;
  // Someone who cannot read jobs (the baseline role) still hears about the jobs they raised, but only
  // that it was acknowledged or finished: fixed sentences, none of facilities' own notes.
  const raiserView = !opts.mayReadJobs && opts.raiserOnly === true;
  if (!opts.mayReadJobs && !raiserView) return { since: since.toISOString(), changes: [] };

  const SCOPE_SQL = raiserView ? RAISED_SCOPE : OWN_SCOPE;
  const rows = await executeQuery(
    connection,
    `SELECT TOP (${MAX_CHANGES}) e.JobEventID, e.JobID, e.CreatedAt, e.CreatedBy, e.[Text], e.NewStatus,
            e.ExpectedProgressDate, e.IsStalled, e.EventType, e.PurchaseOrderID, e.QuoteID, e.InvoiceID,
            e.NewAssignee, e.NewAwaitingRole, e.CreationSource,
            j.Title AS JobTitle, b.BuildingName
     FROM dbo.JobEvents e
     JOIN dbo.Jobs j ON j.JobID = e.JobID
     LEFT JOIN dbo.Buildings b ON b.BuildingID = j.BuildingID
     WHERE e.CreatedAt > @Since
       AND j.IsArchived = 0
       AND (j.IsTest = 0 OR @ShowTest = 1)
       AND ${SCOPE_SQL}
       AND (e.CreatedBy IS NULL OR (e.CreatedBy <> @DisplayName AND e.CreatedBy <> @CallerName))
     ORDER BY e.CreatedAt DESC, e.JobEventID DESC`,
    [
      { name: "Since", type: TYPES.DateTime2, value: since },
      { name: "ShowTest", type: TYPES.Bit, value: opts.showTest },
      { name: "UserID", type: TYPES.Int, value: visit.UserID },
      oidParam(oid),
      { name: "DisplayName", type: TYPES.NVarChar, value: visit.DisplayName },
      { name: "CallerName", type: TYPES.NVarChar, value: opts.callerName ?? visit.DisplayName },
    ],
  );

  const changes: Change[] = rows.slice(0, MAX_CHANGES).map((r) => {
    const at = iso(r.CreatedAt) ?? "";
    const type = (r.EventType as string | null) ?? null;
    return {
      eventId: r.JobEventID as number,
      jobId: r.JobID as number,
      jobTitle: (r.JobTitle as string | null) ?? "",
      buildingName: (r.BuildingName as string | null) ?? null,
      by: (r.CreatedBy as string | null) ?? "",
      at,
      event: {
        JobEventID: r.JobEventID as number,
        JobID: r.JobID as number,
        CreatedAt: at,
        CreatedBy: (r.CreatedBy as string | null) ?? null,
        Text: raiserView ? (type === "acknowledged" ? "Acknowledged by facilities" : type === "info_requested" ? "Facilities need more information" : "Marked done") : scrubText(type, (r.Text as string | null) ?? null),
        NewStatus: (r.NewStatus as string | null) ?? null,
        ExpectedProgressDate: iso(r.ExpectedProgressDate),
        IsStalled: r.IsStalled == null ? null : Boolean(r.IsStalled),
        EventType: type,
        PurchaseOrderID: raiserView ? null : ((r.PurchaseOrderID as number | null) ?? null),
        QuoteID: raiserView ? null : ((r.QuoteID as number | null) ?? null),
        InvoiceID: raiserView ? null : ((r.InvoiceID as number | null) ?? null),
        NewAssignee: raiserView ? null : ((r.NewAssignee as string | null) ?? null),
        NewAwaitingRole: (r.NewAwaitingRole as string | null) ?? null,
        CreationSource: (r.CreationSource as string | null) ?? null,
      },
    };
  });
  return { since: since.toISOString(), changes };
}

/** Moves the caller's bookmark to now and returns it; null when no active user has this sign-in. */
export async function markLooked(connection: Connection, oid: string): Promise<string | null> {
  const rows = await executeQuery(
    connection,
    `DECLARE @Now DATETIME2(3) = SYSUTCDATETIME();
     DECLARE @UserID INT = (SELECT UserID FROM dbo.AppUsers WHERE EntraOid = @Oid AND IsActive = 1);
     IF @UserID IS NOT NULL
     BEGIN
       UPDATE dbo.UserOverviewVisits SET LookedAt = @Now WHERE UserID = @UserID;
       IF @@ROWCOUNT = 0
         INSERT INTO dbo.UserOverviewVisits (UserID, LookedAt)
         SELECT @UserID, @Now WHERE NOT EXISTS (SELECT 1 FROM dbo.UserOverviewVisits WHERE UserID = @UserID);
       SELECT LookedAt FROM dbo.UserOverviewVisits WHERE UserID = @UserID;
     END`,
    [oidParam(oid)],
  );
  const at = rows[0]?.LookedAt;
  if (at === undefined || at === null) return null;
  return iso(at);
}
