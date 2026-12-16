// Inspections — building walkthroughs with offline-first edits.
// Sub-resources (levels, rooms, points, attachments) use client-generated UUIDs
// so a tablet can mutate them while offline and replay the ops via
// /applyInspectionOps when it reconnects. Each op carries its own UUID for
// idempotent replay.

import { canViewJobs } from "../assigneeCheck";
import { todayInDarwin } from "../darwinDate";
import { recordNoDefaultAssignee, resolveDefaultAssigneeCovered } from "../jobDefaultAssignee";
import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import {
  closeConnection,
  createRequestConnection,
  executeQuery,
  beginTransaction,
  commitTransaction,
  rollbackTransaction,
  SqlRow,
} from "../db";
import {
  AppRole,
  errorResponse,
  extractToken,
  forbiddenResponse,
  requireRole,
  rolesForRequest,
  unauthorizedResponse,
  verifiedIdentityFromRequest,
} from "../auth";
import { generateReadSasUrl, uploadBlob } from "../blob-storage";
import { isAllowedContentType, MAX_SIZE_BYTES as MAX_ATTACHMENT_BYTES } from "../upload-constants";
import { checkRateLimit, RateLimitOpts } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { isDevOverrideEnabled } from "../jwt";
import { buildInspectionPacket } from "../pdf/inspection-packet";
import { loadInspectionPacketInputs } from "../pdf/inspection-packet-loader";
import { showTestParam, testFlagForCreate } from "../test-data";
import { resolveLedgerActor } from "../ledger/actor";
import { record } from "../ledger";
import type { LedgerActor } from "../ledger";
import {
  levelRemoval,
  pointRemoval,
  photoRemoval,
  recordInspectionRemoval,
  roomRemoval,
  type RemovedContributor,
  type RemovedPoint,
  type RemovedRoom,
} from "../inspectionRemovalLedger";
import { assertPointTextLength, OpRefusal } from "../inspectionLimits";
import { assertNoTextConflict, hasTextBase } from "../inspectionTextConflict";
import { isBatchLevelError, MAX_OP_ID_LENGTH, OP_ID_TOO_LONG_REASON } from "../inspectionOpErrors";
import {
  composeGroupTitle,
  fitJobDescription,
  fitText,
  joinDistinct,
  MAX_GROUP_TITLE_CHARS,
  parseRaiseGroups,
  type RaiseGroup,
} from "../inspectionRaiseGroups";
import { parseInspectionReason, type InspectionReason } from "../inspectionReason";

const INSPECTION_WRITE_LIMIT: RateLimitOpts = { limit: 60, windowMs: 60_000 };
// Packet PDFs download every photo; keep one caller from saturating the worker.
const PACKET_PDF_LIMIT: RateLimitOpts = { limit: 10, windowMs: 60_000 };

// What a job's LevelName and ExactLocation hold when it is edited (jobs.ts MAX_LEN): a job
// raised from findings in several rooms lists them all, cut to the same width.
const JOB_LEVEL_NAME_MAX = 100;
const JOB_EXACT_LOCATION_MAX = 200;

// Hard ceiling on ops per /applyInspectionOps batch — bounds per-request work
// (each op is several queries inside one transaction on a Basic-tier DB).
const MAX_OPS_PER_BATCH = 200;

// Matches exactly what uploadInspectionAttachment mints via uploadBlob():
// `inspections/<uuid>` plus at most one simple extension — no extra path
// segments or dot-segments. An addAttachment op may only reference blobs that
// endpoint created; anything else (other containers' prefixes, traversal,
// double extensions) is rejected.
const INSPECTION_BLOB_NAME_PATTERN =
  /^inspections\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[A-Za-z0-9]+)?$/;

export function isValidInspectionBlobName(blobName: unknown): boolean {
  return typeof blobName === "string" && INSPECTION_BLOB_NAME_PATTERN.test(blobName);
}

// Raw failure text can leak schema/constraint detail to clients, so the per-op
// rejection reason is generic in production; dev builds keep the real message.
// The full error is always logged server-side by the caller.
// An OpRefusal is the exception: its text is written for the person (a length
// limit, say) and carries no internal detail, so it always goes through.
export function opRejectionReason(err: unknown): string {
  if (err instanceof OpRefusal) return err.message;
  if (isDevOverrideEnabled() && err instanceof Error && err.message) return err.message;
  return "Operation could not be applied";
}


/** The batch's transaction ended mid-way (deadlock victim, severe error). Nothing from the batch was saved. */
class OpsBatchAborted extends Error {
  constructor() {
    super("Nothing in this batch was saved: the database ended the transaction part-way. Send the same batch again.");
    this.name = "OpsBatchAborted";
  }
}

/** False only when the server confirms no transaction is open; an unreadable answer counts as ended. */
async function transactionIsOpen(connection: any): Promise<boolean> {
  try {
    const rows = await executeQuery(connection, "SELECT @@TRANCOUNT AS OpenTransactions", []);
    return rows.length === 0 || Number(rows[0].OpenTransactions) > 0;
  } catch {
    return false;
  }
}

// Inspection authors = the field inspectors plus their managers. Includes plain
// FACILITIES: they walk the building and create/edit/complete/merge inspections.
// Mirrors the frontend `editInspections` / `mergeInspections` capabilities
// (command-centre constants/roles.ts) and the deleteInspection own-row rule
// below — all three must agree on who can author an inspection.
export const EDIT_INSPECTIONS_ROLES = [
  AppRole.ADMIN,
  AppRole.DIRECTOR,
  AppRole.FACILITIES,
  AppRole.FACILITIES_APPROVAL,
] as const;

// ── Caller identity ──────────────────────────────────────────────────────────

interface UserRef { id: string; name: string }

// Caller identity is derived from verifiedIdentityFromRequest at each write
// site so the OID + display name we audit against the row always come from a
// signature-verified token. No unverified JWT body decoding here.

// Rooms and levels read back in their chosen order (migration 212); rows never reordered (NULL) come last.
const SORT_NULLS_LAST = "CASE WHEN SortOrder IS NULL THEN 1 ELSE 0 END, SortOrder";
/** The same ordering for a query that aliases InspectionRooms as r. */
const ROOM_SORT_NULLS_LAST = "CASE WHEN r.SortOrder IS NULL THEN 1 ELSE 0 END, r.SortOrder";
const MAX_REORDER_IDS = 1000;

// ── Row → API shape ──────────────────────────────────────────────────────────

interface InspectionApiPoint {
  addedAt: string;
  addedBy: UserRef;
  attachments: InspectionApiAttachment[];
  description: string;
  id: string;
  lastModified: string;
  raisedJobIds?: number[];
}

interface InspectionApiAttachment {
  blobName: string;
  fileName: string;
  id: string;
  uploadedAt: string;
  uploadedBy: UserRef;
  url: string;
}

interface InspectionApiRoom {
  addedAt: string;
  addedBy: UserRef;
  /** Marked "checked, no issues" (migration 212); null when not marked. */
  checkedClear: { at: string; by: UserRef } | null;
  description?: string;
  id: string;
  name: string;
  points: InspectionApiPoint[];
  sortOrder: number;
}

interface InspectionApiLevel {
  addedAt: string;
  addedBy: UserRef[];
  id: string;
  name: string;
  rooms: InspectionApiRoom[];
  sortOrder: number;
}

interface InspectionApi {
  archivedAt?: string;
  archivedBy?: UserRef;
  buildingId: number;
  buildingName: string;
  completedAt?: string;
  completedBy?: UserRef;
  createdAt: string;
  createdBy: UserRef;
  /** Set once the inspection has ever been completed (survives a reopen). */
  firstCompletedAt?: string;
  id: number;
  lastModified: string;
  levels: InspectionApiLevel[];
  mergedFromIds?: number[];
  mergedIntoId?: number;
  /** A test record (D9). Omitted when false. */
  isTest?: boolean;
  /** What happened, for a post-event inspection (migration 214). */
  eventLabel?: string;
  majorEventId?: number;
  /** "routine" unless the inspection was started after an event. */
  reason: InspectionReason;
  revision: number;
  status: "complete" | "draft" | "merged";
  title?: string;
}

const ATTACHMENT_SAS_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

// A finding is blank only when it has NO description AND NO photo: rooms seed
// with an empty placeholder point, but a point holding just a photo is a real
// finding. Mirrors the frontend `isBlankInspectionPoint` and the PDF loader
// (pdf/inspection-packet-loader.ts) — change all three together. Contract: the
// caller aliases dbo.InspectionPoints as `p`.
const NON_BLANK_POINT_SQL = `(
  LEN(LTRIM(RTRIM(ISNULL(p.Description, '')))) > 0
  OR EXISTS (SELECT 1 FROM dbo.InspectionAttachments att WHERE att.PointId = p.Id)
)`;

// addLevel stores into dbo.InspectionLevels.Name (NVARCHAR(100), m034).
export const MAX_LEVEL_NAME_LENGTH = 100;

// Builds a fully nested Inspection from a single ID using 5 batched queries.
// Stays cheap because each query is a single index lookup keyed on InspectionId.
const reasonOf = (row: Record<string, unknown>): InspectionReason => (row.Reason === "post_event" ? "post_event" : "routine");

function withReasonDetail(out: InspectionApi, row: Record<string, unknown>): void {
  if (row.EventLabel) out.eventLabel = row.EventLabel as string;
  if (row.MajorEventId) out.majorEventId = row.MajorEventId as number;
}

async function loadInspection(connection: any, id: number): Promise<InspectionApi | null> {
  const inspectionRows = await executeQuery(
    connection,
    `SELECT i.Id, i.BuildingId, b.BuildingName, i.Title, i.Status, i.Revision,
            i.CreatedAt, i.CreatedById, i.CreatedByName,
            i.LastModifiedAt, i.CompletedAt, i.CompletedById, i.CompletedByName,
            i.MergedIntoId, i.IsTest,
            i.ArchivedAt, i.ArchivedById, i.ArchivedByName, i.FirstCompletedAt,
            i.Reason, i.EventLabel, i.MajorEventId
     FROM dbo.Inspections i
     JOIN dbo.Buildings b ON b.BuildingID = i.BuildingId
     WHERE i.Id = @Id`,
    [{ name: "Id", type: TYPES.Int, value: id }],
  );
  if (inspectionRows.length === 0) return null;
  const i = inspectionRows[0];

  const levelRows = await executeQuery(
    connection,
    `SELECT Id, Name, AddedAt, SortOrder
     FROM dbo.InspectionLevels WHERE InspectionId = @Id
     ORDER BY ${SORT_NULLS_LAST}, AddedAt`,
    [{ name: "Id", type: TYPES.Int, value: id }],
  );
  const levelIds = levelRows.map((r) => r.Id as string);

  const contributorRows = levelIds.length
    ? await executeQuery(
        connection,
        `SELECT LevelId, UserId, UserName FROM dbo.InspectionLevelContributors
         WHERE LevelId IN (${levelIds.map((_, idx) => `@L${idx}`).join(",")})`,
        levelIds.map((lid, idx) => ({ name: `L${idx}`, type: TYPES.NVarChar, value: lid })),
      )
    : [];

  const roomRows = levelIds.length
    ? await executeQuery(
        connection,
        `SELECT Id, LevelId, Name, Description, AddedAt, AddedById, AddedByName, SortOrder,
                CheckedClearAt, CheckedClearByUserId, CheckedClearByName
         FROM dbo.InspectionRooms
         WHERE LevelId IN (${levelIds.map((_, idx) => `@L${idx}`).join(",")})
         ORDER BY ${SORT_NULLS_LAST}, AddedAt`,
        levelIds.map((lid, idx) => ({ name: `L${idx}`, type: TYPES.NVarChar, value: lid })),
      )
    : [];
  const roomIds = roomRows.map((r) => r.Id as string);

  const pointRows = roomIds.length
    ? await executeQuery(
        connection,
        `SELECT Id, RoomId, Description, AddedAt, AddedById, AddedByName, LastModifiedAt, SortOrder
         FROM dbo.InspectionPoints
         WHERE RoomId IN (${roomIds.map((_, idx) => `@R${idx}`).join(",")})
         ORDER BY SortOrder, AddedAt`,
        roomIds.map((rid, idx) => ({ name: `R${idx}`, type: TYPES.NVarChar, value: rid })),
      )
    : [];
  const pointIds = pointRows.map((r) => r.Id as string);

  const attachmentRows = pointIds.length
    ? await executeQuery(
        connection,
        `SELECT Id, PointId, BlobName, FileName, UploadedAt, UploadedById, UploadedByName
         FROM dbo.InspectionAttachments
         WHERE PointId IN (${pointIds.map((_, idx) => `@P${idx}`).join(",")})
         ORDER BY UploadedAt`,
        pointIds.map((pid, idx) => ({ name: `P${idx}`, type: TYPES.NVarChar, value: pid })),
      )
    : [];

  const raisedRows = pointIds.length
    ? await executeQuery(
        connection,
        `SELECT PointId, JobId FROM dbo.InspectionRaisedJobs
         WHERE InspectionId = @Id
         ORDER BY RaisedAt`,
        [{ name: "Id", type: TYPES.Int, value: id }],
      )
    : [];

  const mergeSourceRows = await executeQuery(
    connection,
    `SELECT SourceInspectionId FROM dbo.InspectionMergeSources WHERE MergedInspectionId = @Id`,
    [{ name: "Id", type: TYPES.Int, value: id }],
  );

  // Group children by parent
  const contributorsByLevel = groupBy(contributorRows, (r) => r.LevelId as string);
  const roomsByLevel = groupBy(roomRows, (r) => r.LevelId as string);
  const pointsByRoom = groupBy(pointRows, (r) => r.RoomId as string);
  const attachmentsByPoint = groupBy(attachmentRows, (r) => r.PointId as string);
  const jobsByPoint = groupBy(raisedRows, (r) => r.PointId as string);

  const levels: InspectionApiLevel[] = levelRows.map((lvl) => {
    const lid = lvl.Id as string;
    return {
      addedAt: toIso(lvl.AddedAt),
      addedBy: (contributorsByLevel.get(lid) ?? []).map((c) => ({
        id: c.UserId as string,
        name: c.UserName as string,
      })),
      id: lid,
      name: lvl.Name as string,
      sortOrder: (lvl.SortOrder as number | null) ?? 0,
      rooms: (roomsByLevel.get(lid) ?? []).map((room) => {
        const rid = room.Id as string;
        return {
          addedAt: toIso(room.AddedAt),
          addedBy: { id: room.AddedById as string, name: room.AddedByName as string },
          checkedClear: room.CheckedClearAt
            ? {
                at: toIso(room.CheckedClearAt),
                by: { id: (room.CheckedClearByUserId as string | null) ?? "", name: (room.CheckedClearByName as string | null) ?? "" },
              }
            : null,
          description: (room.Description as string | null) ?? undefined,
          id: rid,
          name: room.Name as string,
          sortOrder: (room.SortOrder as number | null) ?? 0,
          points: (pointsByRoom.get(rid) ?? []).map((point) => {
            const pid = point.Id as string;
            const raisedJobIds = (jobsByPoint.get(pid) ?? []).map((r) => r.JobId as number);
            const attachments: InspectionApiAttachment[] = (
              attachmentsByPoint.get(pid) ?? []
            ).map((a) => ({
              blobName: a.BlobName as string,
              fileName: a.FileName as string,
              id: a.Id as string,
              uploadedAt: toIso(a.UploadedAt),
              uploadedBy: { id: a.UploadedById as string, name: a.UploadedByName as string },
              url: generateReadSasUrl(a.BlobName as string, ATTACHMENT_SAS_TTL_MS),
            }));
            return {
              addedAt: toIso(point.AddedAt),
              addedBy: { id: point.AddedById as string, name: point.AddedByName as string },
              attachments,
              description: (point.Description as string | null) ?? "",
              id: pid,
              lastModified: toIso(point.LastModifiedAt),
              raisedJobIds: raisedJobIds.length > 0 ? raisedJobIds : undefined,
            };
          }),
        };
      }),
    };
  });

  const out: InspectionApi = {
    buildingId: i.BuildingId as number,
    buildingName: i.BuildingName as string,
    createdAt: toIso(i.CreatedAt),
    createdBy: { id: i.CreatedById as string, name: i.CreatedByName as string },
    id: i.Id as number,
    lastModified: toIso(i.LastModifiedAt),
    levels,
    reason: reasonOf(i),
    revision: i.Revision as number,
    status: i.Status as "complete" | "draft" | "merged",
    title: (i.Title as string | null) ?? undefined,
  };
  withReasonDetail(out, i);
  if (i.CompletedAt) {
    out.completedAt = toIso(i.CompletedAt);
    out.completedBy = {
      id: (i.CompletedById as string) ?? "",
      name: (i.CompletedByName as string) ?? "",
    };
  }
  if (i.FirstCompletedAt) out.firstCompletedAt = toIso(i.FirstCompletedAt);
  if (i.ArchivedAt) {
    out.archivedAt = toIso(i.ArchivedAt);
    out.archivedBy = {
      id: (i.ArchivedById as string) ?? "",
      name: (i.ArchivedByName as string) ?? "",
    };
  }
  if (i.MergedIntoId) out.mergedIntoId = i.MergedIntoId as number;
  if (i.IsTest === true || i.IsTest === 1) out.isTest = true;
  if (mergeSourceRows.length > 0) {
    out.mergedFromIds = mergeSourceRows.map((r) => r.SourceInspectionId as number);
  }
  return out;
}

function groupBy<T>(rows: T[], keyFn: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const r of rows) {
    const k = keyFn(r);
    const existing = map.get(k);
    if (existing) existing.push(r);
    else map.set(k, [r]);
  }
  return map;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return new Date().toISOString();
}

// A timestamp column for the removal ledger: ISO text, or null when the row has none.
function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : null;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

async function bumpRevision(connection: any, inspectionId: number): Promise<number> {
  const rows = await executeQuery(
    connection,
    `UPDATE dbo.Inspections
     SET LastModifiedAt = SYSUTCDATETIME(), Revision = Revision + 1
     OUTPUT INSERTED.Revision
     WHERE Id = @Id`,
    [{ name: "Id", type: TYPES.Int, value: inspectionId }],
  );
  return rows[0]?.Revision as number;
}

// ── GET /api/getInspections ──────────────────────────────────────────────────

export async function getInspections(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  let connection;
  try {
    connection = await createRequestConnection(token);
    // `?archived=true` lists only archived inspections (DL-11); the default list never shows them.
    const onlyArchived = request.query.get("archived") === "true";

    const inspectionRows = await executeQuery(
      connection,
      `SELECT i.Id, i.BuildingId, b.BuildingName, i.Title, i.Status, i.Revision,
              i.CreatedAt, i.CreatedById, i.CreatedByName,
              i.LastModifiedAt, i.CompletedAt, i.CompletedById, i.CompletedByName,
              i.MergedIntoId, i.IsTest, i.Reason, i.EventLabel, i.MajorEventId,
              i.ArchivedAt, i.ArchivedById, i.ArchivedByName
       FROM dbo.Inspections i
       JOIN dbo.Buildings b ON b.BuildingID = i.BuildingId
       WHERE (i.IsTest = 0 OR @ShowTest = 1) AND ((@OnlyArchived = 1 AND i.ArchivedAt IS NOT NULL) OR (@OnlyArchived = 0 AND i.ArchivedAt IS NULL))
       ORDER BY i.Id DESC`,
      [await showTestParam(request), { name: "OnlyArchived", type: TYPES.Bit, value: onlyArchived ? 1 : 0 }],
    );

    // Pull structural counts for the list view. The aggregates GROUP BY
    // straight over the child tables (their FKs guarantee every row belongs to
    // an inspection in the unfiltered list above) instead of materialising one
    // SQL parameter per inspection id — which would hit SQL Server's 2100-
    // parameter cap once the list grew past ~2100 inspections.
    const levelRows = inspectionRows.length
      ? await executeQuery(
          connection,
          `SELECT InspectionId, COUNT(*) AS C FROM dbo.InspectionLevels
           GROUP BY InspectionId`,
          [],
        )
      : [];
    const levelCountByInspection = new Map(levelRows.map((r) => [r.InspectionId as number, r.C as number]));

    // Match the detail view: only count rooms that have at least one non-blank
    // inspection point (description OR photo). A room whose only point is the
    // blank seed placeholder is hidden in the read-only detail body, so it must
    // not inflate the list count. "Non-blank" is NON_BLANK_POINT_SQL — the same
    // predicate as the filled-points query below.
    const roomRows = inspectionRows.length
      ? await executeQuery(
          connection,
          `SELECT l.InspectionId, COUNT(r.Id) AS C
           FROM dbo.InspectionLevels l
           JOIN dbo.InspectionRooms r ON r.LevelId = l.Id
           WHERE EXISTS (
               SELECT 1 FROM dbo.InspectionPoints p
               WHERE p.RoomId = r.Id
                 AND ${NON_BLANK_POINT_SQL}
             )
           GROUP BY l.InspectionId`,
          [],
        )
      : [];
    const roomCountByInspection = new Map(roomRows.map((r) => [r.InspectionId as number, r.C as number]));

    const pointRows = inspectionRows.length
      ? await executeQuery(
          connection,
          `SELECT l.InspectionId, COUNT(p.Id) AS C
           FROM dbo.InspectionLevels l
           JOIN dbo.InspectionRooms r ON r.LevelId = l.Id
           JOIN dbo.InspectionPoints p ON p.RoomId = r.Id
           WHERE ${NON_BLANK_POINT_SQL}
           GROUP BY l.InspectionId`,
          [],
        )
      : [];
    const filledPointCountByInspection = new Map(pointRows.map((r) => [r.InspectionId as number, r.C as number]));

    const raisedPointRows = inspectionRows.length
      ? await executeQuery(
          connection,
          `SELECT j.InspectionId, COUNT(DISTINCT j.PointId) AS C
           FROM dbo.InspectionRaisedJobs j
           GROUP BY j.InspectionId`,
          [],
        )
      : [];
    const raisedPointCountByInspection = new Map(raisedPointRows.map((r) => [r.InspectionId as number, r.C as number]));

    // Distinct jobs created from each inspection. A single job can be raised from
    // several points (and a point can feed several jobs), so this is COUNT(DISTINCT
    // JobId) — not the same as raisedPoints (points that have any job).
    const jobRows = inspectionRows.length
      ? await executeQuery(
          connection,
          `SELECT j.InspectionId, COUNT(DISTINCT j.JobId) AS C
           FROM dbo.InspectionRaisedJobs j
           GROUP BY j.InspectionId`,
          [],
        )
      : [];
    const jobCountByInspection = new Map(jobRows.map((r) => [r.InspectionId as number, r.C as number]));

    // Build minimal-but-correct shape for list rows. Detail page calls
    // /getInspection for the full nested structure.
    const inspections: (InspectionApi & { _counts: { filledPoints: number; jobs: number; levels: number; raisedPoints: number; rooms: number } })[] =
      inspectionRows.map((i) => {
        const iid = i.Id as number;
        const out = {
          buildingId: i.BuildingId as number,
          buildingName: i.BuildingName as string,
          createdAt: toIso(i.CreatedAt),
          createdBy: { id: i.CreatedById as string, name: i.CreatedByName as string },
          id: iid,
          lastModified: toIso(i.LastModifiedAt),
          levels: [],
          reason: reasonOf(i),
          revision: i.Revision as number,
          status: i.Status as "complete" | "draft" | "merged",
          title: (i.Title as string | null) ?? undefined,
          _counts: {
            filledPoints: filledPointCountByInspection.get(iid) ?? 0,
            jobs: jobCountByInspection.get(iid) ?? 0,
            levels: levelCountByInspection.get(iid) ?? 0,
            raisedPoints: raisedPointCountByInspection.get(iid) ?? 0,
            rooms: roomCountByInspection.get(iid) ?? 0,
          },
        } as InspectionApi & { _counts: { filledPoints: number; jobs: number; levels: number; raisedPoints: number; rooms: number } };
        if (i.CompletedAt) {
          out.completedAt = toIso(i.CompletedAt);
          out.completedBy = {
            id: (i.CompletedById as string) ?? "",
            name: (i.CompletedByName as string) ?? "",
          };
        }
        if (i.MergedIntoId) out.mergedIntoId = i.MergedIntoId as number;
        if (i.ArchivedAt) {
          out.archivedAt = toIso(i.ArchivedAt);
          out.archivedBy = { id: (i.ArchivedById as string) ?? "", name: (i.ArchivedByName as string) ?? "" };
        }
        if (i.IsTest === true || i.IsTest === 1) out.isTest = true;
        withReasonDetail(out, i);
        return out;
      });

    return { status: 200, jsonBody: { count: inspections.length, inspections } };
  } catch (error: any) {
    context.error("getInspections failed:", error.message);
    return errorResponse("Failed to fetch inspections", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getInspection?id=N ──────────────────────────────────────────────

export async function getInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  const id = Number(request.query.get("id"));
  if (!id) return { status: 400, jsonBody: { error: "id query param required" } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    const inspection = await loadInspection(connection, id);
    if (!inspection) return { status: 404, jsonBody: { error: "Inspection not found" } };
    return { status: 200, jsonBody: { inspection } };
  } catch (error: any) {
    context.error("getInspection failed:", error.message);
    return errorResponse("Failed to fetch inspection", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/createInspection ───────────────────────────────────────────────

export async function createInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`createInspection:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const { BuildingId, Title } = body ?? {};
    if (!BuildingId) {
      return { status: 400, jsonBody: { error: "BuildingId required" } };
    }
    // Absent Reason fields mean routine, so a client that never sends them (an older saved draft) still works.
    const reasonFields = parseInspectionReason(body);
    if ("error" in reasonFields) return { status: 400, jsonBody: { error: reasonFields.error } };
    // Audit identity comes from the verified token, not unverified JWT claims.
    const caller: UserRef = { id: identity.oid, name: identity.name };

    // D9: admins and directors may create a test inspection; an admin's "[TEST]" title does too.
    const testFlag = await testFlagForCreate(request, body?.IsTest, Title);
    if ("error" in testFlag) return testFlag.error;
    connection = await createRequestConnection(token);
    if (reasonFields.majorEventId !== null) {
      const found = await executeQuery(connection, `SELECT EventId FROM dbo.MajorEvents WHERE EventId = @EventId`, [
        { name: "EventId", type: TYPES.Int, value: reasonFields.majorEventId },
      ]);
      if (found.length === 0) return { status: 400, jsonBody: { error: "That event isn't in Floorplan." } };
    }
    const inserted = await executeQuery(
      connection,
      `INSERT INTO dbo.Inspections (BuildingId, Title, CreatedById, CreatedByName, IsTest, Reason, EventLabel, MajorEventId)
       OUTPUT INSERTED.Id
       VALUES (@BuildingId, @Title, @CreatedById, @CreatedByName, @IsTest, @Reason, @EventLabel, @MajorEventId)`,
      [
        { name: "Reason",        type: TYPES.VarChar,   value: reasonFields.reason },
        { name: "EventLabel",    type: TYPES.NVarChar,  value: reasonFields.eventLabel },
        { name: "MajorEventId",  type: TYPES.Int,       value: reasonFields.majorEventId },
        { name: "IsTest",        type: TYPES.Bit,       value: testFlag.isTest },
        { name: "BuildingId",    type: TYPES.Int,       value: BuildingId },
        { name: "Title",         type: TYPES.NVarChar,  value: Title ?? null },
        { name: "CreatedById",   type: TYPES.NVarChar,  value: caller.id },
        { name: "CreatedByName", type: TYPES.NVarChar,  value: caller.name },
      ],
    );
    const newId = inserted[0].Id as number;
    const inspection = await loadInspection(connection, newId);
    return { status: 200, jsonBody: { inspection } };
  } catch (error: any) {
    context.error("createInspection failed:", error.message);
    return errorResponse("Failed to create inspection", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/applyInspectionOps ─────────────────────────────────────────────
// Body: { inspectionId, baseRevision?, ops: QueuedOp[] }
// Applies a batch transactionally. Each op carries a UUID; replays are no-ops.

const isTextEdit = (op: any): boolean => op?.type === "updatePoint" || op?.type === "updateRoom" || op?.type === "updateInspection";
const hasBase = (op: any): boolean => hasTextBase(op?.baseDescription) || hasTextBase(op?.baseTitle) || Boolean(op?.base && (hasTextBase(op.base.name) || hasTextBase(op.base.description)));

interface ClientOp {
  createdAt: string;
  id: string;
  inspectionId: number;
  op: any;
}

/** The person behind an op batch, for the operation log. Never throws: a failed or empty lookup gives NULLs. */
async function lookupOpActor(
  connection: any,
  identity: { name?: string; oid: string },
): Promise<{ name: string | null; userId: number | null }> {
  const tokenName = identity.name?.trim() || null;
  try {
    const rows = await executeQuery(
      connection,
      `SELECT UserID, DisplayName FROM dbo.AppUsers WHERE EntraOid = @Oid`,
      [{ name: "Oid", type: TYPES.NVarChar, value: identity.oid }],
    );
    const displayName = typeof rows[0]?.DisplayName === "string" ? (rows[0].DisplayName as string).trim() : "";
    return {
      name: (tokenName ?? (displayName || null))?.slice(0, 200) ?? null,
      userId: typeof rows[0]?.UserID === "number" ? (rows[0].UserID as number) : null,
    };
  } catch {
    return { name: tokenName?.slice(0, 200) ?? null, userId: null };
  }
}

export async function applyInspectionOps(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`applyInspectionOps:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const inspectionId: number | undefined = body?.inspectionId;
    const baseRevision: number | undefined = body?.baseRevision;
    const ops: ClientOp[] = Array.isArray(body?.ops) ? body.ops : [];

    if (!inspectionId) {
      return { status: 400, jsonBody: { error: "inspectionId required" } };
    }
    if (ops.length === 0) {
      return { status: 400, jsonBody: { error: "ops array must be non-empty" } };
    }
    if (ops.length > MAX_OPS_PER_BATCH) {
      return { status: 400, jsonBody: { error: `Too many ops in one batch (max ${MAX_OPS_PER_BATCH})` } };
    }

    connection = await createRequestConnection(token);

    await beginTransaction(connection);
    const applied: string[] = [];
    const rejected: { id: string; reason: string }[] = [];
    // Text edits from an older client carry no base text, so they cannot be checked against someone else's change.
    let unversionedTextEdits = 0;
    // Resolved on first use (a point removal), once per batch: most batches never need it.
    let ledgerActor: LedgerActor | null = null;
    const loadLedgerActor = async (conn: any): Promise<LedgerActor> => {
      if (!ledgerActor) ledgerActor = await resolveLedgerActor(request, conn);
      if (!ledgerActor) throw new Error("Could not resolve the signed-in user for the decision ledger");
      return ledgerActor;
    };

    try {
      // Concurrency + status guard INSIDE the transaction: UPDLOCK/HOLDLOCK
      // holds a lock on the inspection row so neither its Revision nor its
      // Status can change between this check and the bumpRevision/commit below
      // (closes a TOCTOU window under concurrent writers).
      const rev = await executeQuery(
        connection,
        `SELECT Revision, Status, ArchivedAt FROM dbo.Inspections WITH (UPDLOCK, HOLDLOCK) WHERE Id = @Id`,
        [{ name: "Id", type: TYPES.Int, value: inspectionId }],
      );
      if (rev.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Inspection not found" } };
      }
      // An archived inspection is kept for records: no edits by id (B2).
      if (rev[0].ArchivedAt) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 409, jsonBody: { error: "This inspection has been archived." } };
      }
      // Completed/merged inspections are read-only — reject the whole batch.
      if (rev[0].Status !== "draft") {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 409, jsonBody: { error: "Inspection is not editable" } };
      }
      if (typeof baseRevision === "number") {
        const current = rev[0].Revision as number;
        if (current !== baseRevision) {
          await rollbackTransaction(connection).catch(() => {});
          const fresh = await loadInspection(connection, inspectionId);
          return { status: 409, jsonBody: { current: current, error: "revision-mismatch", inspection: fresh } };
        }
      }

      // Who is applying these ops, written beside each log row so the audit log can name them (migration 211).
      // A person who cannot be found is written as NULL: the audit trail never blocks a sync.
      const actor = await lookupOpActor(connection, identity);

      for (const queued of ops) {
        if (!queued.id) {
          rejected.push({ id: queued.id ?? "(missing)", reason: "op missing id" });
          continue;
        }
        // The log column holds 40; a longer id would fail the log insert as a truncation. Say so plainly.
        if (queued.id.length > MAX_OP_ID_LENGTH) {
          rejected.push({ id: queued.id, reason: OP_ID_TOO_LONG_REASON });
          continue;
        }

        // Replay check is scoped to (OpId, InspectionId): an op id logged
        // against another inspection must not be falsely reported "applied".
        const seen = await executeQuery(
          connection,
          `SELECT 1 AS X FROM dbo.InspectionOperationLog WHERE OpId = @OpId AND InspectionId = @InspectionId`,
          [
            { name: "OpId",         type: TYPES.NVarChar, value: queued.id },
            { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          ],
        );
        if (seen.length > 0) {
          // Already applied — idempotent no-op
          applied.push(queued.id);
          continue;
        }

        if (isTextEdit(queued.op) && !hasBase(queued.op)) unversionedTextEdits++;

        // Per-op savepoint: a half-applied multi-statement op (e.g. addLevel or
        // linkRooms) rolls back to here — leaving earlier successful ops intact —
        // instead of committing torn state with the rest of the batch.
        await executeQuery(connection, "SAVE TRANSACTION op_sp", []);
        try {
          await applyOne(connection, inspectionId, queued.op, identity, loadLedgerActor);
          await executeQuery(
            connection,
            `INSERT INTO dbo.InspectionOperationLog (OpId, InspectionId, OpType, ActorUserId, ActorName)
             VALUES (@OpId, @InspectionId, @OpType, @ActorUserId, @ActorName)`,
            [
              { name: "OpId",         type: TYPES.NVarChar, value: queued.id },
              { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
              { name: "OpType",       type: TYPES.NVarChar, value: String(queued.op?.type ?? "unknown") },
              { name: "ActorUserId",  type: TYPES.Int,      value: actor.userId },
              { name: "ActorName",    type: TYPES.NVarChar, value: actor.name },
            ],
          );
          applied.push(queued.id);
        } catch (err: any) {
          const savepointRolledBack = await executeQuery(connection, "ROLLBACK TRANSACTION op_sp", []).then(() => true, () => false);
          // A deadlock (1205) or a severe error ends the whole transaction, and the savepoint rollback then fails.
          // Carrying on would run the later ops outside it, one autocommit each, and a retry would apply the earlier
          // ones after them. Only an error that left the transaction alive is a per-op rejection (BL-5).
          // A schema fault (a column the deployed migrations lack) or a transient one (lock timeout, dropped
          // connection) says nothing about the op: failing the batch lets the client keep it and retry (P1-03).
          if (!savepointRolledBack || !(await transactionIsOpen(connection)) || isBatchLevelError(err)) {
            context.error(`op ${queued.id} (${queued.op?.type}) ended the transaction; failing the whole batch:`, err);
            throw new OpsBatchAborted();
          }
          context.error(`op ${queued.id} (${queued.op?.type}) failed:`, err);
          rejected.push({ id: queued.id, reason: opRejectionReason(err) });
        }
      }

      if (unversionedTextEdits > 0) context.log(`applyInspectionOps: ${unversionedTextEdits} text edit(s) without a base accepted (old client)`);
      const revision = await bumpRevision(connection, inspectionId);
      await commitTransaction(connection);
      return { status: 200, jsonBody: { applied, rejected: rejected.length > 0 ? rejected : undefined, revision } };
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
  } catch (error: any) {
    context.error("applyInspectionOps failed:", error.message);
    if (error instanceof OpsBatchAborted) return { status: 500, jsonBody: { error: error.message } };
    return errorResponse("Failed to apply ops", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// What deleting a room, or every room of a level, takes with it through the
// ON DELETE CASCADE foreign keys: the rooms' text, their points' text and the
// photo records. Read before the DELETE so the ledger row can hold it. The
// caller has already tied the room or level to this inspection.
async function loadRemovedRooms(
  connection: any,
  scope: { roomId: string } | { levelId: string },
): Promise<RemovedRoom[]> {
  const byRoom = "roomId" in scope;
  const SCOPE_SQL = byRoom ? "r.Id = @ScopeId" : "r.LevelId = @ScopeId";
  const rows = await executeQuery(
    connection,
    `SELECT r.Id AS RoomId, r.Name AS RoomName, r.Description AS RoomDescription,
            r.AddedAt AS RoomAddedAt, r.AddedById AS RoomAddedById, r.AddedByName AS RoomAddedByName,
            p.Id AS PointId, p.Description AS PointDescription,
            p.AddedAt AS PointAddedAt, p.AddedById AS PointAddedById, p.AddedByName AS PointAddedByName,
            a.Id AS AttachmentId, a.BlobName, a.FileName,
            a.UploadedAt, a.UploadedById, a.UploadedByName
     FROM dbo.InspectionRooms r
     LEFT JOIN dbo.InspectionPoints p ON p.RoomId = r.Id
     LEFT JOIN dbo.InspectionAttachments a ON a.PointId = p.Id
     WHERE ${SCOPE_SQL}
     ORDER BY r.SortOrder, r.AddedAt, r.Id, p.SortOrder, p.AddedAt, p.Id, a.UploadedAt, a.Id`,
    [{ name: "ScopeId", type: TYPES.NVarChar, value: byRoom ? scope.roomId : scope.levelId }],
  );
  const rooms = new Map<string, RemovedRoom>();
  const points = new Map<string, RemovedPoint>();
  for (const row of rows) {
    let room = rooms.get(row.RoomId);
    if (!room) {
      room = {
        addedAt: isoOrNull(row.RoomAddedAt),
        addedById: textOrNull(row.RoomAddedById),
        addedByName: textOrNull(row.RoomAddedByName),
        description: row.RoomDescription ?? "",
        id: row.RoomId,
        name: row.RoomName,
        points: [],
      };
      rooms.set(row.RoomId, room);
    }
    if (row.PointId == null) continue;
    let point = points.get(row.PointId);
    if (!point) {
      point = {
        addedAt: isoOrNull(row.PointAddedAt),
        addedById: textOrNull(row.PointAddedById),
        addedByName: textOrNull(row.PointAddedByName),
        attachments: [],
        description: row.PointDescription ?? "",
        id: row.PointId,
      };
      points.set(row.PointId, point);
      room.points.push(point);
    }
    if (row.AttachmentId != null) {
      point.attachments.push({
        blobName: row.BlobName,
        fileName: row.FileName,
        id: row.AttachmentId,
        uploadedAt: isoOrNull(row.UploadedAt),
        uploadedById: textOrNull(row.UploadedById),
        uploadedByName: textOrNull(row.UploadedByName),
      });
    }
  }
  return [...rooms.values()];
}

/**
 * Writes SortOrder 0..n-1: the listed ids (only ones in `current`, first mention wins) in the order given, then
 * the unlisted rows in their current order. Rows already at their place are not written, so a replay is a no-op.
 */
async function applySortOrder(
  connection: any,
  table: "InspectionLevels" | "InspectionRooms",
  current: Record<string, any>[],
  listed: unknown[],
  scope: (rowId: string) => { where: string; params: { name: string; type: any; value: unknown }[] },
): Promise<void> {
  const known = new Set(current.map((r) => r.Id as string));
  const seen = new Set<string>();
  const order: string[] = [];
  for (const id of listed) {
    if (typeof id === "string" && known.has(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  for (const r of current) {
    if (!seen.has(r.Id as string)) order.push(r.Id as string);
  }
  const existing = new Map(current.map((r) => [r.Id as string, r.SortOrder]));
  for (let i = 0; i < order.length; i++) {
    if (existing.get(order[i]) === i) continue;
    const { where, params } = scope(order[i]);
    await executeQuery(
      connection,
      `UPDATE dbo.${table} SET SortOrder = @SortOrder WHERE ${where}`,
      [...params, { name: "SortOrder", type: TYPES.Int, value: i }],
    );
  }
}

/**
 * Correct why an inspection is being done while it is still a draft (the route has already refused anything
 * else). Validated like create; a routine inspection carries no label or event. The before and after go to the
 * decision ledger in this transaction, so the change is in the inspection's history with who made it.
 */
async function applyReasonChange(
  connection: any,
  inspectionId: number,
  patch: Record<string, unknown>,
  loadLedgerActor: (conn: any) => Promise<LedgerActor>,
): Promise<void> {
  const next = parseInspectionReason({ EventLabel: patch.eventLabel, MajorEventId: patch.majorEventId, Reason: patch.reason });
  if ("error" in next) throw new Error(next.error);
  if (next.majorEventId !== null) {
    const found = await executeQuery(connection, `SELECT EventId FROM dbo.MajorEvents WHERE EventId = @EventId`, [
      { name: "EventId", type: TYPES.Int, value: next.majorEventId },
    ]);
    if (found.length === 0) throw new Error("That event isn't in Floorplan.");
  }
  const stored = await executeQuery(
    connection,
    `SELECT Reason, EventLabel, MajorEventId, BuildingId FROM dbo.Inspections WHERE Id = @InspectionId`,
    [{ name: "InspectionId", type: TYPES.Int, value: inspectionId }],
  );
  if (stored.length === 0) return;
  const before = {
    eventLabel: (stored[0].EventLabel as string | null) ?? null,
    majorEventId: (stored[0].MajorEventId as number | null) ?? null,
    reason: stored[0].Reason as string,
  };
  if (before.reason === next.reason && before.eventLabel === next.eventLabel && before.majorEventId === next.majorEventId) return;
  await executeQuery(
    connection,
    `UPDATE dbo.Inspections SET Reason = @Reason, EventLabel = @EventLabel, MajorEventId = @MajorEventId WHERE Id = @InspectionId`,
    [
      { name: "Reason",        type: TYPES.VarChar,  value: next.reason },
      { name: "EventLabel",    type: TYPES.NVarChar, value: next.eventLabel },
      { name: "MajorEventId",  type: TYPES.Int,      value: next.majorEventId },
      { name: "InspectionId",  type: TYPES.Int,      value: inspectionId },
    ],
  );
  await record(connection, {
    action: "inspection.reason_changed",
    actor: await loadLedgerActor(connection),
    after: { eventLabel: next.eventLabel, majorEventId: next.majorEventId, reason: next.reason },
    before,
    buildingId: (stored[0].BuildingId as number | null) ?? null,
    subject: { id: inspectionId, type: "inspection" },
  });
}

async function applyOne(
  connection: any,
  inspectionId: number,
  op: any,
  identity: { oid: string; name: string },
  loadLedgerActor: (conn: any) => Promise<LedgerActor>,
): Promise<void> {
  switch (op?.type) {
    case "updateInspection": {
      // Patchable at inspection level: the title, and the reason it is being done (routine or after an
      // event, with what happened and the event it links to). Only the keys sent are changed. An explicit
      // `title: null` (or an empty/whitespace-only string) clears the title; Title is NVARCHAR(200) per m034.
      const patch = op.patch ?? {};
      const hasTitle = "title" in patch;
      const hasReason = "reason" in patch;
      if (!hasTitle && !hasReason) throw new Error("updateInspection requires patch.title as a string or null");
      if (hasTitle) {
        const rawTitle = patch.title;
        if (rawTitle !== null && typeof rawTitle !== "string") {
          throw new Error("updateInspection requires patch.title as a string or null");
        }
        const title = typeof rawTitle === "string" ? rawTitle.trim() : null;
        if (title !== null && title.length > 200) {
          throw new Error("updateInspection: title exceeds 200 characters");
        }
        if (hasTextBase(op.baseTitle)) {
          const stored = await executeQuery(connection, `SELECT Title FROM dbo.Inspections WHERE Id = @InspectionId`, [
            { name: "InspectionId", type: TYPES.Int, value: inspectionId },
          ]);
          if (stored.length > 0) assertNoTextConflict(op.baseTitle, stored[0].Title, title);
        }
        await executeQuery(
          connection,
          `UPDATE dbo.Inspections SET Title = @Title WHERE Id = @InspectionId`,
          [
            { name: "Title",        type: TYPES.NVarChar, value: title || null },
            { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          ],
        );
      }
      if (hasReason) await applyReasonChange(connection, inspectionId, patch, loadLedgerActor);
      return;
    }
    case "addLevel": {
      // Level names are free text: a building with no configured levels (the
      // family residences, m093) needs "Ground floor" / "Whole property", and a
      // configured building may add a name that isn't in its list. So the name
      // is validated here against the column, never against a picklist — and
      // an over-long one is rejected explicitly rather than as an opaque SQL
      // truncation error.
      const levelName = typeof op.name === "string" ? op.name.trim() : "";
      if (levelName.length === 0) {
        throw new Error("addLevel requires a non-empty name");
      }
      if (levelName.length > MAX_LEVEL_NAME_LENGTH) {
        throw new Error(`addLevel: name exceeds ${MAX_LEVEL_NAME_LENGTH} characters`);
      }
      await executeQuery(
        connection,
        `INSERT INTO dbo.InspectionLevels (Id, InspectionId, Name, AddedAt, SortOrder)
         SELECT @Id, @InspectionId, @Name, @AddedAt,
                (SELECT ISNULL(MAX(SortOrder), -1) + 1 FROM dbo.InspectionLevels WHERE InspectionId = @InspectionId)`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.levelId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          { name: "Name",         type: TYPES.NVarChar, value: levelName },
          { name: "AddedAt",      type: TYPES.NVarChar, value: op.addedAt },
        ],
      );
      await executeQuery(
        connection,
        `INSERT INTO dbo.InspectionLevelContributors (LevelId, UserId, UserName)
         VALUES (@LevelId, @UserId, @UserName)`,
        [
          { name: "LevelId",  type: TYPES.NVarChar, value: op.levelId },
          // Audit provenance comes from the verified token, never the client op.
          { name: "UserId",   type: TYPES.NVarChar, value: identity.oid },
          { name: "UserName", type: TYPES.NVarChar, value: identity.name },
        ],
      );
      return;
    }
    case "removeLevel": {
      // ON DELETE CASCADE handles rooms → points → attachments + contributors.
      // Like removePoint, the removal is written to the decision ledger in this
      // transaction first, with every room, point and photo record in Before (as
      // several rows when it is too big for one); a failed ledger write rejects
      // the op and nothing is deleted. The photo blobs stay in storage (never
      // removed here).
      const foundLevel = await executeQuery(
        connection,
        `SELECT l.Id AS LevelId, l.Name AS LevelName, l.AddedAt AS LevelAddedAt, i.BuildingId
         FROM dbo.InspectionLevels l
         JOIN dbo.Inspections i ON i.Id = l.InspectionId
         WHERE l.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.levelId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (foundLevel.length > 0) {
        const rooms = await loadRemovedRooms(connection, { levelId: op.levelId });
        // The people who contributed to the level go too (the cascade drops them).
        const contributorRows = await executeQuery(
          connection,
          `SELECT UserId, UserName FROM dbo.InspectionLevelContributors WHERE LevelId = @LevelId ORDER BY UserName, UserId`,
          [{ name: "LevelId", type: TYPES.NVarChar, value: op.levelId }],
        );
        const contributors: RemovedContributor[] = contributorRows.map((c) => ({ id: c.UserId, name: c.UserName }));
        await recordInspectionRemoval(connection, {
          actor: await loadLedgerActor(connection),
          buildingId: (foundLevel[0].BuildingId as number | null) ?? null,
          inspectionId,
          removal: levelRemoval(
            { addedAt: isoOrNull(foundLevel[0].LevelAddedAt), id: foundLevel[0].LevelId, name: foundLevel[0].LevelName },
            rooms,
            contributors,
          ),
        });
      }
      await executeQuery(
        connection,
        `DELETE FROM dbo.InspectionLevels WHERE Id = @Id AND InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.levelId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "addRoom": {
      await executeQuery(
        connection,
        // INSERT…SELECT scopes the room to a level in THIS inspection: a forged
        // levelId from another inspection matches no row and inserts nothing.
        `INSERT INTO dbo.InspectionRooms (Id, LevelId, Name, Description, AddedAt, AddedById, AddedByName, SortOrder)
         SELECT @Id, @LevelId, @Name, @Description, @AddedAt, @AddedById, @AddedByName,
                (SELECT ISNULL(MAX(SortOrder), -1) + 1 FROM dbo.InspectionRooms WHERE LevelId = @LevelId)
         FROM dbo.InspectionLevels l
         WHERE l.Id = @LevelId AND l.InspectionId = @InspectionId;
         IF @@ROWCOUNT = 0 THROW 50409, 'addRoom: level not found in this inspection', 1;`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.roomId },
          { name: "LevelId",      type: TYPES.NVarChar, value: op.levelId },
          { name: "Name",         type: TYPES.NVarChar, value: op.name },
          { name: "Description",  type: TYPES.NVarChar, value: op.description ?? null },
          { name: "AddedAt",      type: TYPES.NVarChar, value: op.addedAt },
          { name: "AddedById",    type: TYPES.NVarChar, value: identity.oid },
          { name: "AddedByName",  type: TYPES.NVarChar, value: identity.name },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "updateRoom": {
      const fields: string[] = [];
      const params: { name: string; type: typeof TYPES.NVarChar | typeof TYPES.Int; value: unknown }[] = [
        { name: "RoomId",       type: TYPES.NVarChar, value: op.roomId },
        { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
      ];
      if (op.patch?.name !== undefined) {
        fields.push("Name = @Name");
        params.push({ name: "Name", type: TYPES.NVarChar, value: op.patch.name });
      }
      if (op.patch?.description !== undefined) {
        fields.push("Description = @Description");
        params.push({ name: "Description", type: TYPES.NVarChar, value: op.patch.description ?? null });
      }
      if (fields.length === 0) return;
      if (op.base && (hasTextBase(op.base.name) || hasTextBase(op.base.description))) {
        const stored = await executeQuery(
          connection,
          `SELECT r.Name, r.Description FROM dbo.InspectionRooms r
           JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
           WHERE r.Id = @RoomId AND l.InspectionId = @InspectionId`,
          [
            { name: "RoomId",       type: TYPES.NVarChar, value: op.roomId },
            { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          ],
        );
        if (stored.length > 0) {
          if (op.patch?.name !== undefined) assertNoTextConflict(op.base.name, stored[0].Name, op.patch.name);
          if (op.patch?.description !== undefined) assertNoTextConflict(op.base.description, stored[0].Description, op.patch.description);
        }
      }
      // Scope the UPDATE to the caller's inspection. Without this an op
      // forged on the client could rename a room belonging to another
      // inspection just by knowing/guessing its UUID. JOIN through
      // InspectionLevels asserts the Room → Level → Inspection chain.
      await executeQuery(
        connection,
        `UPDATE r
           SET ${fields.join(", ")}
         FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.Id = @RoomId AND l.InspectionId = @InspectionId`,
        params,
      );
      return;
    }
    case "reorderRooms": {
      if (typeof op.levelId !== "string" || !Array.isArray(op.roomIds) || op.roomIds.length > MAX_REORDER_IDS) {
        throw new Error("reorderRooms requires levelId and a roomIds array");
      }
      const current = await executeQuery(
        connection,
        `SELECT r.Id, r.SortOrder
         FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.LevelId = @LevelId AND l.InspectionId = @InspectionId
         ORDER BY ${ROOM_SORT_NULLS_LAST}, r.AddedAt, r.Id`,
        [
          { name: "LevelId",      type: TYPES.NVarChar, value: op.levelId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (current.length === 0) return;
      await applySortOrder(connection, "InspectionRooms", current, op.roomIds, (rowId) => ({
        where: `Id = @Id AND LevelId = @LevelId`,
        params: [
          { name: "Id",      type: TYPES.NVarChar, value: rowId },
          { name: "LevelId", type: TYPES.NVarChar, value: op.levelId },
        ],
      }));
      return;
    }
    case "reorderLevels": {
      if (!Array.isArray(op.levelIds) || op.levelIds.length > MAX_REORDER_IDS) {
        throw new Error("reorderLevels requires a levelIds array");
      }
      const current = await executeQuery(
        connection,
        `SELECT Id, SortOrder
         FROM dbo.InspectionLevels
         WHERE InspectionId = @InspectionId
         ORDER BY ${SORT_NULLS_LAST}, AddedAt, Id`,
        [{ name: "InspectionId", type: TYPES.Int, value: inspectionId }],
      );
      await applySortOrder(connection, "InspectionLevels", current, op.levelIds, (rowId) => ({
        where: `Id = @Id AND InspectionId = @InspectionId`,
        params: [
          { name: "Id",           type: TYPES.NVarChar, value: rowId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      }));
      return;
    }
    case "setRoomChecked": {
      if (typeof op.roomId !== "string" || typeof op.checked !== "boolean") {
        throw new Error("setRoomChecked requires roomId and checked");
      }
      let checkedAt: string | null = null;
      if (op.checked) {
        if (typeof op.checkedAt !== "string" || Number.isNaN(Date.parse(op.checkedAt))) {
          throw new Error("setRoomChecked requires checkedAt as a date string");
        }
        checkedAt = op.checkedAt;
      }
      // Scoped to this inspection's rooms like updateRoom: a foreign room id matches nothing. Who checked it comes
      // from the verified token (as AddedBy does), not from the client's checkedBy.
      await executeQuery(
        connection,
        `UPDATE r
           SET CheckedClearAt = @At, CheckedClearByUserId = @ById, CheckedClearByName = @ByName
         FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.Id = @RoomId AND l.InspectionId = @InspectionId`,
        [
          { name: "At",           type: TYPES.NVarChar, value: checkedAt },
          { name: "ById",         type: TYPES.NVarChar, value: checkedAt ? identity.oid : null },
          { name: "ByName",       type: TYPES.NVarChar, value: checkedAt ? identity.name : null },
          { name: "RoomId",       type: TYPES.NVarChar, value: op.roomId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "removeRoom": {
      // Same ledger-first rule as removeLevel and removePoint: the room's text,
      // its level, and each point's text and photo records go in Before.
      const foundRoom = await executeQuery(
        connection,
        `SELECT r.Id AS RoomId, r.Name AS RoomName, r.Description AS RoomDescription,
                r.AddedAt AS RoomAddedAt, r.AddedById AS RoomAddedById, r.AddedByName AS RoomAddedByName,
                l.Id AS LevelId, l.Name AS LevelName, i.BuildingId
         FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         JOIN dbo.Inspections      i ON i.Id = l.InspectionId
         WHERE r.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.roomId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (foundRoom.length > 0) {
        const [room] = await loadRemovedRooms(connection, { roomId: op.roomId });
        await recordInspectionRemoval(connection, {
          actor: await loadLedgerActor(connection),
          buildingId: (foundRoom[0].BuildingId as number | null) ?? null,
          inspectionId,
          removal: roomRemoval(
            {
              addedAt: isoOrNull(foundRoom[0].RoomAddedAt),
              addedById: textOrNull(foundRoom[0].RoomAddedById),
              addedByName: textOrNull(foundRoom[0].RoomAddedByName),
              description: foundRoom[0].RoomDescription ?? "",
              id: foundRoom[0].RoomId,
              levelId: foundRoom[0].LevelId,
              levelName: foundRoom[0].LevelName,
              name: foundRoom[0].RoomName,
            },
            room?.points ?? [],
          ),
        });
      }
      await executeQuery(
        connection,
        `DELETE r
         FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.roomId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "addPoint": {
      assertPointTextLength(op.description, "addPoint");
      await executeQuery(
        connection,
        // INSERT…SELECT scopes the point to a room in THIS inspection: a forged
        // roomId from another inspection matches no row and inserts nothing.
        `INSERT INTO dbo.InspectionPoints (Id, RoomId, Description, AddedAt, AddedById, AddedByName, LastModifiedAt)
         SELECT @Id, @RoomId, @Description, @AddedAt, @AddedById, @AddedByName, @AddedAt
         FROM dbo.InspectionRooms  r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.Id = @RoomId AND l.InspectionId = @InspectionId;
         IF @@ROWCOUNT = 0 THROW 50409, 'addPoint: room not found in this inspection', 1;`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.pointId },
          { name: "RoomId",       type: TYPES.NVarChar, value: op.roomId },
          { name: "Description",  type: TYPES.NVarChar, value: op.description ?? "" },
          { name: "AddedAt",      type: TYPES.NVarChar, value: op.addedAt },
          { name: "AddedById",    type: TYPES.NVarChar, value: identity.oid },
          { name: "AddedByName",  type: TYPES.NVarChar, value: identity.name },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "updatePoint": {
      if (op.patch?.description === undefined) {
        throw new Error("updatePoint requires patch.description");
      }
      assertPointTextLength(op.patch.description, "updatePoint");
      if (hasTextBase(op.baseDescription)) {
        const stored = await executeQuery(
          connection,
          `SELECT p.Description FROM dbo.InspectionPoints p
           JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
           JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
           WHERE p.Id = @Id AND l.InspectionId = @InspectionId`,
          [
            { name: "Id",           type: TYPES.NVarChar, value: op.pointId },
            { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          ],
        );
        if (stored.length > 0) assertNoTextConflict(op.baseDescription, stored[0].Description, op.patch.description);
      }
      // JOIN Point → Room → Level → Inspection so the WHERE asserts the
      // point actually lives under the inspection this op claims to mutate.
      await executeQuery(
        connection,
        `UPDATE p
           SET Description = @Description, LastModifiedAt = SYSUTCDATETIME()
         FROM dbo.InspectionPoints p
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE p.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.pointId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          { name: "Description",  type: TYPES.NVarChar, value: op.patch.description },
        ],
      );
      return;
    }
    case "movePoint": {
      // The issue's photos hang off the point, so they move with it. Both the point and the
      // target room must sit under this inspection (Room -> Level), so a forged id from
      // another inspection matches nothing and the op is refused.
      const found = await executeQuery(
        connection,
        `SELECT p.RoomId FROM dbo.InspectionPoints p
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE p.Id = @PointId AND l.InspectionId = @InspectionId`,
        [
          { name: "PointId",      type: TYPES.NVarChar, value: op.pointId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (found.length === 0) throw new OpRefusal("The issue to move was not found");
      const target = await executeQuery(
        connection,
        `SELECT r.Id FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.Id = @RoomId AND l.InspectionId = @InspectionId`,
        [
          { name: "RoomId",       type: TYPES.NVarChar, value: op.roomId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (target.length === 0) throw new OpRefusal("The room to move this issue to was not found");
      if (found[0].RoomId === op.roomId) return;
      await executeQuery(
        connection,
        `UPDATE dbo.InspectionPoints SET RoomId = @RoomId, LastModifiedAt = SYSUTCDATETIME() WHERE Id = @PointId`,
        [
          { name: "PointId", type: TYPES.NVarChar, value: op.pointId },
          { name: "RoomId",  type: TYPES.NVarChar, value: op.roomId },
        ],
      );
      return;
    }
    case "removePoint": {
      // Every removal is written to the decision ledger in this same transaction,
      // with the point's text and its photo records in Before (as several rows when
      // it is too big for one): if the ledger cannot be written the op is rolled
      // back to its savepoint and rejected, so nothing goes unlogged. The photo
      // blobs stay in storage (never removed here).
      const found = await executeQuery(
        connection,
        `SELECT p.Id AS PointId, p.RoomId, p.Description, p.AddedAt, p.AddedById, p.AddedByName,
                r.Name AS RoomName, l.Name AS LevelName, i.BuildingId
         FROM dbo.InspectionPoints p
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         JOIN dbo.Inspections      i ON i.Id = l.InspectionId
         WHERE p.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.pointId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (found.length > 0) {
        const photos = await executeQuery(
          connection,
          `SELECT a.Id, a.BlobName, a.FileName, a.UploadedAt, a.UploadedById, a.UploadedByName
           FROM dbo.InspectionAttachments a WHERE a.PointId = @Id ORDER BY a.UploadedAt, a.Id`,
          [{ name: "Id", type: TYPES.NVarChar, value: op.pointId }],
        );
        await recordInspectionRemoval(connection, {
          actor: await loadLedgerActor(connection),
          buildingId: (found[0].BuildingId as number | null) ?? null,
          inspectionId,
          removal: pointRemoval(
            {
              addedAt: isoOrNull(found[0].AddedAt),
              addedById: textOrNull(found[0].AddedById),
              addedByName: textOrNull(found[0].AddedByName),
              description: found[0].Description ?? "",
              id: found[0].PointId,
              levelName: found[0].LevelName,
              roomId: found[0].RoomId,
              roomName: found[0].RoomName,
            },
            photos.map((photo) => ({
              blobName: photo.BlobName,
              fileName: photo.FileName,
              id: photo.Id,
              uploadedAt: isoOrNull(photo.UploadedAt),
              uploadedById: textOrNull(photo.UploadedById),
              uploadedByName: textOrNull(photo.UploadedByName),
            })),
          ),
        });
      }
      await executeQuery(
        connection,
        `DELETE p
         FROM dbo.InspectionPoints p
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE p.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.pointId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "addAttachment": {
      // Only blobs minted by /uploadInspectionAttachment may be catalogued —
      // an arbitrary client-supplied name could alias another container path
      // (job attachments, PO PDFs, …) into this inspection.
      if (!isValidInspectionBlobName(op.blobName)) {
        throw new Error("addAttachment: blobName is not an inspection upload");
      }
      // The target Point must belong to this inspection. A refused addPoint (room gone,
      // out-of-order send) leaves no point, and the photo must be refused too, not
      // reported as applied with nothing written.
      const owner = await executeQuery(
        connection,
        `SELECT p.Id FROM dbo.InspectionPoints p
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE p.Id = @PointId AND l.InspectionId = @InspectionId`,
        [
          { name: "PointId",      type: TYPES.NVarChar, value: op.pointId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (owner.length === 0) {
        throw new OpRefusal("The issue this photo belongs to was not found");
      }
      // Replay: the record already exists on this point, so there is nothing to write.
      await executeQuery(
        connection,
        `IF NOT EXISTS (SELECT 1 FROM dbo.InspectionAttachments WHERE Id = @Id AND PointId = @PointId)
           INSERT INTO dbo.InspectionAttachments
             (Id, PointId, BlobName, FileName, UploadedAt, UploadedById, UploadedByName)
           VALUES (@Id, @PointId, @BlobName, @FileName, @UploadedAt, @UploadedById, @UploadedByName)`,
        [
          { name: "Id",             type: TYPES.NVarChar, value: op.attachmentId },
          { name: "PointId",        type: TYPES.NVarChar, value: op.pointId },
          { name: "BlobName",       type: TYPES.NVarChar, value: op.blobName },
          { name: "FileName",       type: TYPES.NVarChar, value: op.fileName },
          { name: "UploadedAt",     type: TYPES.NVarChar, value: op.uploadedAt },
          // Audit provenance comes from the verified token, never the client op.
          { name: "UploadedById",   type: TYPES.NVarChar, value: identity.oid },
          { name: "UploadedByName", type: TYPES.NVarChar, value: identity.name },
        ],
      );
      return;
    }
    case "removeAttachment": {
      // Like removePoint, the removal is written to the decision ledger in this
      // transaction first (the photo record, with who uploaded it and when); a
      // failed ledger write rejects the op and nothing is removed. The file stays
      // in storage: a photo can be copied onto a job, and only the record goes.
      // Both the lookup and the DELETE are scoped to this inspection via the
      // Point → Room → Level chain, so an attachment Id from another inspection
      // matches nothing.
      const rows = await executeQuery(
        connection,
        `SELECT a.Id, a.PointId, a.BlobName, a.FileName, a.UploadedAt, a.UploadedById, a.UploadedByName,
                p.RoomId, r.Name AS RoomName, l.Name AS LevelName, i.BuildingId
         FROM dbo.InspectionAttachments a
         JOIN dbo.InspectionPoints p ON p.Id = a.PointId
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         JOIN dbo.Inspections      i ON i.Id = l.InspectionId
         WHERE a.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.attachmentId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (rows.length > 0) {
        const photo = rows[0];
        await recordInspectionRemoval(connection, {
          actor: await loadLedgerActor(connection),
          buildingId: (photo.BuildingId as number | null) ?? null,
          inspectionId,
          removal: photoRemoval({
            blobName: photo.BlobName,
            fileName: photo.FileName,
            id: photo.Id,
            levelName: photo.LevelName,
            pointId: photo.PointId,
            roomId: photo.RoomId,
            roomName: photo.RoomName,
            uploadedAt: isoOrNull(photo.UploadedAt),
            uploadedById: textOrNull(photo.UploadedById),
            uploadedByName: textOrNull(photo.UploadedByName),
          }),
        });
      }
      await executeQuery(
        connection,
        `DELETE a
         FROM dbo.InspectionAttachments a
         JOIN dbo.InspectionPoints p ON p.Id = a.PointId
         JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE a.Id = @Id AND l.InspectionId = @InspectionId`,
        [
          { name: "Id",           type: TYPES.NVarChar, value: op.attachmentId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "linkRooms": {
      const roomIds: string[] = Array.isArray(op.roomIds) ? op.roomIds : [];
      if (roomIds.length < 2) {
        throw new Error("linkRooms requires at least two roomIds");
      }
      const [keeperId, ...sourceIds] = roomIds;

      // Guard: the keeper must live on the named level of THIS inspection.
      const keeperRows = await executeQuery(
        connection,
        `SELECT 1
         FROM dbo.InspectionRooms r
         JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
         WHERE r.Id = @Keeper AND r.LevelId = @LevelId AND l.InspectionId = @InspectionId`,
        [
          { name: "Keeper",       type: TYPES.NVarChar, value: keeperId },
          { name: "LevelId",      type: TYPES.NVarChar, value: op.levelId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      if (keeperRows.length === 0) {
        throw new Error("linkRooms keeper is not on the named level of this inspection");
      }

      // Re-parent each source room's points into the keeper. The Room->Level
      // chain + LevelId/InspectionId scoping makes a cross-inspection or
      // cross-floor source id a harmless no-op.
      for (const sourceId of sourceIds) {
        await executeQuery(
          connection,
          `UPDATE p
             SET p.RoomId = @Keeper
           FROM dbo.InspectionPoints p
           JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
           JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
           WHERE p.RoomId = @Source AND r.LevelId = @LevelId AND l.InspectionId = @InspectionId`,
          [
            { name: "Keeper",       type: TYPES.NVarChar, value: keeperId },
            { name: "Source",       type: TYPES.NVarChar, value: sourceId },
            { name: "LevelId",      type: TYPES.NVarChar, value: op.levelId },
            { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          ],
        );
        await executeQuery(
          connection,
          `DELETE r
           FROM dbo.InspectionRooms r
           JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
           WHERE r.Id = @Source AND r.LevelId = @LevelId AND l.InspectionId = @InspectionId`,
          [
            { name: "Source",       type: TYPES.NVarChar, value: sourceId },
            { name: "LevelId",      type: TYPES.NVarChar, value: op.levelId },
            { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
          ],
        );
      }

      // Renumber the keeper's points by AddedAt so the reloaded order
      // (ORDER BY SortOrder, AddedAt) matches the optimistic client order.
      await executeQuery(
        connection,
        `;WITH ordered AS (
           SELECT p.Id, ROW_NUMBER() OVER (ORDER BY p.AddedAt, p.Id) AS rn
           FROM dbo.InspectionPoints p
           JOIN dbo.InspectionRooms  r ON r.Id = p.RoomId
           JOIN dbo.InspectionLevels l ON l.Id = r.LevelId
           WHERE p.RoomId = @Keeper AND l.InspectionId = @InspectionId
         )
         UPDATE p SET p.SortOrder = o.rn
         FROM dbo.InspectionPoints p
         JOIN ordered o ON o.Id = p.Id`,
        [
          { name: "Keeper",       type: TYPES.NVarChar, value: keeperId },
          { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
        ],
      );
      return;
    }
    case "complete":
    case "revert":
      // Status transitions are handled by their dedicated endpoints; ignore
      // here so a stale queued op can't change status from the wrong path.
      return;
    default:
      throw new Error(`Unknown op type: ${op?.type}`);
  }
}

// ── POST /api/completeInspection ─────────────────────────────────────────────

export async function completeInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`completeInspection:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const inspectionId: number | undefined = body?.InspectionId ?? body?.inspectionId;
    if (!inspectionId) return { status: 400, jsonBody: { error: "InspectionId required" } };
    const caller: UserRef = { id: identity.oid, name: identity.name };

    connection = await createRequestConnection(token);

    const rows = await executeQuery(
      connection,
      `SELECT Status, ArchivedAt FROM dbo.Inspections WHERE Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: inspectionId }],
    );
    if (rows.length === 0) return { status: 404, jsonBody: { error: "Inspection not found" } };
    if (rows[0].ArchivedAt) return { status: 409, jsonBody: { error: "This inspection has been archived." } };
    const status = rows[0].Status as string;
    if (status === "merged") {
      return { status: 400, jsonBody: { error: "Merged inspections cannot be completed" } };
    }
    // Already complete → idempotent no-op: return the current row unchanged.
    if (status === "draft") {
      await executeQuery(
        connection,
        `UPDATE dbo.Inspections
         SET Status = 'complete',
             CompletedAt = SYSUTCDATETIME(),
             CompletedById = @CompletedById,
             CompletedByName = @CompletedByName,
             LastModifiedAt = SYSUTCDATETIME(),
             Revision = Revision + 1
         WHERE Id = @Id AND Status = 'draft'`,
        [
          { name: "Id",              type: TYPES.Int,      value: inspectionId },
          { name: "CompletedById",   type: TYPES.NVarChar, value: caller.id },
          { name: "CompletedByName", type: TYPES.NVarChar, value: caller.name },
        ],
      );
    }
    const inspection = await loadInspection(connection, inspectionId);
    return { status: 200, jsonBody: { inspection } };
  } catch (error: any) {
    context.error("completeInspection failed:", error.message);
    return errorResponse("Failed to complete inspection", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/revertInspection ───────────────────────────────────────────────

export async function revertInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`revertInspection:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const inspectionId: number | undefined = body?.InspectionId ?? body?.inspectionId;
    if (!inspectionId) return { status: 400, jsonBody: { error: "InspectionId required" } };

    connection = await createRequestConnection(token);

    // Ownership gate: base editors may only reopen an inspection they created;
    // admin / director / facilities_approval may reopen any (mirrors the
    // own-row gate in deleteInspection).
    const rows = await executeQuery(
      connection,
      `SELECT CreatedById, ArchivedAt FROM dbo.Inspections WHERE Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: inspectionId }],
    );
    if (rows.length === 0) return { status: 404, jsonBody: { error: "Inspection not found" } };
    if (rows[0].ArchivedAt) return { status: 409, jsonBody: { error: "This inspection has been archived." } };
    const roles = await rolesForRequest(request);
    const canRevertAny =
      roles.includes(AppRole.ADMIN) ||
      roles.includes(AppRole.DIRECTOR) ||
      roles.includes(AppRole.FACILITIES_APPROVAL);
    if (!canRevertAny && rows[0].CreatedById !== identity.oid) {
      return forbiddenResponse("You can only reopen inspections you created.");
    }

    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();

    // One transaction: the stamp, the reopen and its ledger row land together or not at all.
    await beginTransaction(connection);
    try {
      const locked = await executeQuery(
        connection,
        `SELECT BuildingId, Status, CompletedAt, CompletedById, CompletedByName, FirstCompletedAt, ArchivedAt
         FROM dbo.Inspections WITH (UPDLOCK, HOLDLOCK) WHERE Id = @Id`,
        [{ name: "Id", type: TYPES.Int, value: inspectionId }],
      );
      if (locked[0]?.ArchivedAt) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 409, jsonBody: { error: "This inspection has been archived." } };
      }
      // FirstCompletedAt is stamped before CompletedAt is cleared: a reopened draft must still
      // show it was once completed, so deleteInspection archives it instead of erasing it.
      await executeQuery(
        connection,
        `UPDATE dbo.Inspections
         SET FirstCompletedAt = COALESCE(FirstCompletedAt, CompletedAt),
             Status = 'draft',
             CompletedAt = NULL,
             CompletedById = NULL,
             CompletedByName = NULL,
             LastModifiedAt = SYSUTCDATETIME(),
             Revision = Revision + 1
         WHERE Id = @Id AND Status = 'complete'`,
        [{ name: "Id", type: TYPES.Int, value: inspectionId }],
      );
      if (locked[0]?.Status === "complete") {
        await record(connection, {
          action: "inspection.reopen",
          actor,
          before: {
            completedAt: locked[0].CompletedAt ? new Date(locked[0].CompletedAt).toISOString() : null,
            completedById: (locked[0].CompletedById as string | null) ?? null,
            completedByName: (locked[0].CompletedByName as string | null) ?? null,
            status: "complete",
          },
          buildingId: (locked[0].BuildingId as number | null) ?? null,
          subject: { id: inspectionId, type: "inspection" },
        });
      }
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
    const inspection = await loadInspection(connection, inspectionId);
    return { status: 200, jsonBody: { inspection } };
  } catch (error: any) {
    context.error("revertInspection failed:", error.message);
    return errorResponse("Failed to revert inspection", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/uploadInspectionAttachment ─────────────────────────────────────
// Multipart form: 'file' = the blob to upload. Returns { blobName } so the
// caller can enqueue an addAttachment op via /applyInspectionOps.

export async function uploadInspectionAttachment(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`uploadInspectionAttachment:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    if (!file) return { status: 400, jsonBody: { error: "'file' field required" } };
    // Same allow-list every other upload endpoint enforces (attachments.ts,
    // keys.ts, tenancyAttachments.ts). Camera uploads sometimes arrive with no
    // type — default those to JPEG rather than octet-stream.
    const contentType = file.type || "image/jpeg";
    if (!isAllowedContentType(contentType)) {
      return { status: 415, jsonBody: { error: `File type '${contentType}' is not allowed` } };
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return {
        status: 413,
        jsonBody: {
          error: `Attachment exceeds ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB limit`,
          code: "ATTACHMENT_TOO_LARGE",
        },
      };
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await uploadBlob(buffer, file.name, contentType, "inspections");
    return {
      status: 200,
      jsonBody: {
        blobName: result.blobName,
        url: generateReadSasUrl(result.blobName, ATTACHMENT_SAS_TTL_MS),
      },
    };
  } catch (error: any) {
    context.error("uploadInspectionAttachment failed:", error.message);
    return errorResponse("Failed to upload attachment", error.message);
  }
}

// ── POST /api/deleteInspection ───────────────────────────────────────────────
// Body: { InspectionId: number }
// Only draft inspections can be deleted. A draft that was ever completed, holds points or has
// raised jobs is archived instead (B2); only an untouched empty draft is hard-deleted.
// Blobs are never removed here.

export async function deleteInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`deleteInspection:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const { InspectionId } = body ?? {};
    if (!InspectionId) return { status: 400, jsonBody: { error: "InspectionId required" } };

    connection = await createRequestConnection(token);

    const rows = await executeQuery(
      connection,
      `SELECT Id, Status, CreatedById FROM dbo.Inspections WHERE Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: InspectionId }],
    );
    if (rows.length === 0) return { status: 404, jsonBody: { error: "Inspection not found" } };
    if (rows[0].Status !== "draft") {
      return { status: 400, jsonBody: { error: "Only draft inspections can be deleted" } };
    }

    // Ownership gate: base editors may only delete an inspection they created;
    // admin / director / facilities_approval may delete any (mirrors the
    // own-row gate in revertInspection).
    const roles = await rolesForRequest(request);
    const canDeleteAny =
      roles.includes(AppRole.ADMIN) ||
      roles.includes(AppRole.DIRECTOR) ||
      roles.includes(AppRole.FACILITIES_APPROVAL);
    if (!canDeleteAny && rows[0].CreatedById !== identity.oid) {
      return forbiddenResponse("You can only delete inspections you created.");
    }

    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    const idParam = { name: "Id", type: TYPES.Int, value: InspectionId };

    // Everything below runs in one transaction on a row we hold a range lock on, so a
    // concurrent complete / raise-jobs / edit cannot change the answer between the read
    // and the write. Anything that was ever completed, holds points or raised jobs is
    // archived (rule 1: business data is archived, not deleted); only an untouched empty
    // draft is hard-deleted.
    await beginTransaction(connection);
    let archived = false;
    try {
      const locked = await executeQuery(
        connection,
        `SELECT BuildingId, Status, Title, CompletedAt, FirstCompletedAt, ArchivedAt,
                (SELECT COUNT(*) FROM dbo.InspectionLevels l
                   JOIN dbo.InspectionRooms r ON r.LevelId = l.Id
                   JOIN dbo.InspectionPoints p ON p.RoomId = r.Id
                  WHERE l.InspectionId = @Id) AS Points,
                (SELECT COUNT(*) FROM dbo.InspectionLevels WHERE InspectionId = @Id) AS Levels,
                (SELECT COUNT(*) FROM dbo.InspectionOperationLog WHERE InspectionId = @Id) AS OperationLogs,
                (SELECT COUNT(*) FROM dbo.InspectionMergeSources WHERE MergedInspectionId = @Id) AS MergeTargets,
                (SELECT COUNT(*) FROM dbo.InspectionRaisedJobs rj WHERE rj.InspectionId = @Id) AS RaisedJobs,
                (SELECT COUNT(*) FROM dbo.Jobs WHERE SourceInspectionId = @Id) AS SourceJobs
         FROM dbo.Inspections WITH (UPDLOCK, HOLDLOCK) WHERE Id = @Id`,
        [idParam],
      );
      if (locked.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Inspection not found" } };
      }
      const row = locked[0];
      if (row.Status !== "draft") {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 400, jsonBody: { error: "Only draft inspections can be deleted" } };
      }
      if (row.ArchivedAt) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 200, jsonBody: { archived: true } };
      }

      // Anything that shows the inspection was worked on or relied on keeps it. A reopened
      // inspection from before m181 has no FirstCompletedAt, but its levels, operation log or
      // raised jobs still give it away; only a truly untouched empty draft is hard-deleted.
      const n = (v: unknown) => Number(v) || 0;
      const completedBefore = !!row.FirstCompletedAt || !!row.CompletedAt;
      const relied =
        completedBefore ||
        n(row.Points) > 0 ||
        n(row.Levels) > 0 ||
        n(row.OperationLogs) > 0 ||
        n(row.MergeTargets) > 0 ||
        n(row.RaisedJobs) > 0 ||
        n(row.SourceJobs) > 0;
      const snapshot = {
        completedBefore,
        levels: n(row.Levels),
        operationLogs: n(row.OperationLogs),
        points: n(row.Points),
        raisedJobs: n(row.RaisedJobs),
        sourceJobs: n(row.SourceJobs),
        title: (row.Title as string | null) ?? null,
      };
      const subject = { id: InspectionId as number, type: "inspection" as const };
      const buildingId = (row.BuildingId as number | null) ?? null;

      if (relied) {
        archived = true;
        await executeQuery(
          connection,
          `UPDATE dbo.Inspections
           SET ArchivedAt = SYSUTCDATETIME(),
               ArchivedById = @ArchivedById,
               ArchivedByName = @ArchivedByName,
               LastModifiedAt = SYSUTCDATETIME(),
               Revision = Revision + 1
           WHERE Id = @Id`,
          [
            idParam,
            { name: "ArchivedById", type: TYPES.NVarChar, value: identity.oid },
            { name: "ArchivedByName", type: TYPES.NVarChar, value: identity.name },
          ],
        );
        await record(connection, { action: "inspection.archive", actor, after: snapshot, buildingId, subject });
      } else {
        // An empty, never-completed draft: no points, no raised jobs. Delete non-cascading
        // child rows first, then the root (which cascades to levels and rooms).
        await executeQuery(connection, `DELETE FROM dbo.InspectionRaisedJobs WHERE InspectionId = @Id`, [idParam]);
        await executeQuery(connection, `DELETE FROM dbo.InspectionOperationLog WHERE InspectionId = @Id`, [idParam]);
        await executeQuery(
          connection,
          `DELETE FROM dbo.InspectionMergeSources WHERE MergedInspectionId = @Id OR SourceInspectionId = @Id`,
          [idParam],
        );
        // If this row is a merge target, the source husks still reference it via
        // Inspections.MergedIntoId (FK, m034) and would make the root DELETE fail
        // with an FK violation. Detach them and revert them to draft so they
        // render as normal drafts and become individually deletable again.
        await executeQuery(
          connection,
          `UPDATE dbo.Inspections
           SET MergedIntoId = NULL, Status = 'draft', LastModifiedAt = SYSUTCDATETIME()
           WHERE MergedIntoId = @Id`,
          [idParam],
        );
        await executeQuery(connection, `DELETE FROM dbo.Inspections WHERE Id = @Id`, [idParam]);
        await record(connection, { action: "inspection.delete", actor, before: snapshot, buildingId, subject });
      }
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    context.log(`deleteInspection: ${archived ? "archived" : "deleted"} inspection ${InspectionId}`);
    return { status: 200, jsonBody: archived ? { archived: true } : { archived: false, deleted: true } };
  } catch (error: any) {
    context.error("deleteInspection failed:", error.message);
    return errorResponse("Failed to delete inspection", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/restoreInspection ──────────────────────────────────────────────
// Body: { InspectionId: number }. Brings back an archived inspection (DL-11). Same gate as
// deleteInspection (which archives): base editors only their own, admin / director /
// facilities_approval any. Idempotent: an inspection that is not archived answers 200
// { restored: false }. One merged away (Status 'merged' or MergedIntoId set) is refused, because
// its levels now live in the merged inspection.

export async function restoreInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`restoreInspection:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json().catch(() => null)) as { InspectionId?: unknown } | null;
    const inspectionId = body?.InspectionId;
    if (typeof inspectionId !== "number" || !Number.isInteger(inspectionId)) {
      return { status: 400, jsonBody: { error: "InspectionId required" } };
    }

    connection = await createRequestConnection(token);
    const actor = await resolveLedgerActor(request, connection);
    if (!actor) return unauthorizedResponse();
    const roles = await rolesForRequest(request);
    const canRestoreAny =
      roles.includes(AppRole.ADMIN) || roles.includes(AppRole.DIRECTOR) || roles.includes(AppRole.FACILITIES_APPROVAL);
    const idParam = { name: "Id", type: TYPES.Int, value: inspectionId };

    await beginTransaction(connection);
    try {
      const rows = await executeQuery(
        connection,
        `SELECT BuildingId, Status, Title, CreatedById, ArchivedAt, MergedIntoId
           FROM dbo.Inspections WITH (UPDLOCK, HOLDLOCK) WHERE Id = @Id`,
        [idParam],
      );
      const row = rows[0];
      if (!row) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Inspection not found" } };
      }
      if (!canRestoreAny && row.CreatedById !== identity.oid) {
        await rollbackTransaction(connection).catch(() => {});
        return forbiddenResponse("You can only restore inspections you created.");
      }
      if (!row.ArchivedAt) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 200, jsonBody: { restored: false } };
      }
      if (row.MergedIntoId || row.Status === "merged") {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 409, jsonBody: { error: "This inspection was merged into another one, so it can't be brought back. Open the merged inspection instead." } };
      }
      await executeQuery(
        connection,
        `UPDATE dbo.Inspections
            SET ArchivedAt = NULL, ArchivedById = NULL, ArchivedByName = NULL,
                LastModifiedAt = SYSUTCDATETIME(), Revision = Revision + 1
          WHERE Id = @Id AND ArchivedAt IS NOT NULL`,
        [idParam],
      );
      await record(connection, {
        action: "inspection.restore",
        actor,
        before: { archivedAt: row.ArchivedAt instanceof Date ? row.ArchivedAt.toISOString() : String(row.ArchivedAt), title: (row.Title as string | null) ?? null },
        buildingId: (row.BuildingId as number | null) ?? null,
        subject: { id: inspectionId, type: "inspection" },
      });
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
    return { status: 200, jsonBody: { restored: true } };
  } catch (error: any) {
    context.error("restoreInspection failed:", error.message);
    return errorResponse("Failed to restore inspection", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/mergeInspections ───────────────────────────────────────────────
// Body: { SourceIds: number[], Title?: string }

export async function mergeInspections(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`mergeInspections:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as any;
    const sourceIds: number[] = Array.isArray(body?.SourceIds) ? body.SourceIds : [];
    const title: string | undefined = body?.Title;
    if (sourceIds.length < 2) {
      return { status: 400, jsonBody: { error: "SourceIds (at least 2) required" } };
    }
    const caller: UserRef = { id: identity.oid, name: identity.name };

    connection = await createRequestConnection(token);

    const placeholders = sourceIds.map((_, idx) => `@S${idx}`).join(",");
    const params = sourceIds.map((id, idx) => ({ name: `S${idx}`, type: TYPES.Int, value: id }));

    await beginTransaction(connection);
    try {
      // Validate sources under a row lock (UPDLOCK/HOLDLOCK) so a concurrent
      // completeInspection or merge can't change their status or building
      // between this check and the merge below.
      const sourceRows = await executeQuery(
        connection,
        `SELECT Id, BuildingId, Status, CreatedById, ArchivedAt, Reason, EventLabel, MajorEventId FROM dbo.Inspections WITH (UPDLOCK, HOLDLOCK) WHERE Id IN (${placeholders})`,
        params,
      );
      if (sourceRows.length !== sourceIds.length) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "One or more source inspections not found" } };
      }
      if (sourceRows.some((r) => r.ArchivedAt)) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 409, jsonBody: { error: "This inspection has been archived." } };
      }
      // Ownership gate: base editors may only merge drafts they all created;
      // admin / director / facilities_approval may merge any (mirrors the
      // own-row gate in revertInspection / deleteInspection — a merge consumes
      // its sources irreversibly).
      const roles = await rolesForRequest(request);
      const canMergeAny =
        roles.includes(AppRole.ADMIN) ||
        roles.includes(AppRole.DIRECTOR) ||
        roles.includes(AppRole.FACILITIES_APPROVAL);
      if (!canMergeAny && sourceRows.some((r) => r.CreatedById !== identity.oid)) {
        await rollbackTransaction(connection).catch(() => {});
        return forbiddenResponse("You can only merge inspections you created.");
      }
      if (sourceRows.some((r) => r.Status !== "draft")) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 400, jsonBody: { error: "Only draft inspections can be merged" } };
      }
      const buildingIds = new Set(sourceRows.map((r) => r.BuildingId as number));
      if (buildingIds.size > 1) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 400, jsonBody: { error: "All sources must be in the same building" } };
      }
      const buildingId = sourceRows[0].BuildingId as number;
      // Create the merged inspection
      const afterEvent = sourceRows.find((row) => row.Reason === "post_event");
      const inserted = await executeQuery(
        connection,
        `INSERT INTO dbo.Inspections (BuildingId, Title, CreatedById, CreatedByName, Reason, EventLabel, MajorEventId)
         OUTPUT INSERTED.Id
         VALUES (@BuildingId, @Title, @CreatedById, @CreatedByName, @Reason, @EventLabel, @MajorEventId)`,
        [
          // The merged inspection is "after an event" when any source was, keeping that source's label and event.
          { name: "Reason",        type: TYPES.VarChar,  value: afterEvent ? "post_event" : "routine" },
          { name: "EventLabel",    type: TYPES.NVarChar, value: (afterEvent?.EventLabel as string | null | undefined) ?? null },
          { name: "MajorEventId",  type: TYPES.Int,      value: (afterEvent?.MajorEventId as number | null | undefined) ?? null },
          { name: "BuildingId",    type: TYPES.Int,      value: buildingId },
          { name: "Title",         type: TYPES.NVarChar, value: title ?? null },
          { name: "CreatedById",   type: TYPES.NVarChar, value: caller.id },
          { name: "CreatedByName", type: TYPES.NVarChar, value: caller.name },
        ],
      );
      const newId = inserted[0].Id as number;

      // Pull source levels grouped by name → merge into the new inspection
      const sourceLevels = await executeQuery(
        connection,
        `SELECT l.Id, l.InspectionId, l.Name, l.AddedAt, l.SortOrder
         FROM dbo.InspectionLevels l
         WHERE l.InspectionId IN (${placeholders})
         ORDER BY l.AddedAt`,
        params,
      );

      // For each unique level name, create a new merged level. Re-parent the
      // rooms (UPDATE LevelId) of every source level with that name.
      const newLevelByName = new Map<string, string>();
      for (const lvl of sourceLevels) {
        const name = lvl.Name as string;
        let newLevelId = newLevelByName.get(name);
        if (!newLevelId) {
          newLevelId = `lvl-merge-${newId}-${newLevelByName.size}`;
          newLevelByName.set(name, newLevelId);
          await executeQuery(
            connection,
            `INSERT INTO dbo.InspectionLevels (Id, InspectionId, Name, AddedAt, SortOrder)
             VALUES (@Id, @InspectionId, @Name, @AddedAt, @SortOrder)`,
            [
              { name: "Id",           type: TYPES.NVarChar, value: newLevelId },
              { name: "InspectionId", type: TYPES.Int,      value: newId },
              { name: "Name",         type: TYPES.NVarChar, value: name },
              { name: "AddedAt",      type: TYPES.NVarChar, value: toIso(lvl.AddedAt) },
              { name: "SortOrder",    type: TYPES.Int,      value: newLevelByName.size },
            ],
          );
        }

        // Union contributors from the source level into the merged level.
        const contributors = await executeQuery(
          connection,
          `SELECT UserId, UserName FROM dbo.InspectionLevelContributors WHERE LevelId = @LevelId`,
          [{ name: "LevelId", type: TYPES.NVarChar, value: lvl.Id as string }],
        );
        for (const c of contributors) {
          await executeQuery(
            connection,
            `IF NOT EXISTS (SELECT 1 FROM dbo.InspectionLevelContributors WHERE LevelId = @LevelId AND UserId = @UserId)
             INSERT INTO dbo.InspectionLevelContributors (LevelId, UserId, UserName)
             VALUES (@LevelId, @UserId, @UserName)`,
            [
              { name: "LevelId",  type: TYPES.NVarChar, value: newLevelId },
              { name: "UserId",   type: TYPES.NVarChar, value: c.UserId as string },
              { name: "UserName", type: TYPES.NVarChar, value: c.UserName as string },
            ],
          );
        }

        // Re-parent rooms of this source level to the merged level.
        await executeQuery(
          connection,
          `UPDATE dbo.InspectionRooms SET LevelId = @NewLevelId WHERE LevelId = @OldLevelId`,
          [
            { name: "NewLevelId", type: TYPES.NVarChar, value: newLevelId },
            { name: "OldLevelId", type: TYPES.NVarChar, value: lvl.Id as string },
          ],
        );
      }

      // Mark each source as merged
      for (const sid of sourceIds) {
        await executeQuery(
          connection,
          `UPDATE dbo.Inspections
           SET Status = 'merged', MergedIntoId = @MergedIntoId, LastModifiedAt = SYSUTCDATETIME()
           WHERE Id = @Id`,
          [
            { name: "Id",           type: TYPES.Int, value: sid },
            { name: "MergedIntoId", type: TYPES.Int, value: newId },
          ],
        );
        await executeQuery(
          connection,
          `INSERT INTO dbo.InspectionMergeSources (MergedInspectionId, SourceInspectionId)
           VALUES (@MergedId, @SourceId)`,
          [
            { name: "MergedId", type: TYPES.Int, value: newId },
            { name: "SourceId", type: TYPES.Int, value: sid },
          ],
        );
      }

      // Re-parent raised-job links and job backlinks onto the merge target —
      // loadInspection and the list counts join on InspectionId /
      // SourceInspectionId, so without this the merged inspection loses all
      // raised-job linkage.
      await executeQuery(
        connection,
        `UPDATE dbo.InspectionRaisedJobs SET InspectionId = @TargetId WHERE InspectionId IN (${placeholders})`,
        [...params, { name: "TargetId", type: TYPES.Int, value: newId }],
      );
      await executeQuery(
        connection,
        `UPDATE dbo.Jobs SET SourceInspectionId = @TargetId WHERE SourceInspectionId IN (${placeholders})`,
        [...params, { name: "TargetId", type: TYPES.Int, value: newId }],
      );

      // Drop the now-empty source levels (rooms have been re-parented).
      await executeQuery(
        connection,
        `DELETE FROM dbo.InspectionLevels WHERE InspectionId IN (${placeholders})`,
        params,
      );

      await commitTransaction(connection);
      const inspection = await loadInspection(connection, newId);
      return { status: 200, jsonBody: { inspection } };
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }
  } catch (error: any) {
    context.error("mergeInspections failed:", error.message);
    return errorResponse("Failed to merge inspections", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/raiseJobsFromInspection ────────────────────────────────────────
// Body: {
//   InspectionId, PointIds[],
//   Mode: "per-point" | "per-room",
//   Defaults: { JobType, Priority, AssigneeName?, DescriptionPrefix? }
// }
// per-point: one Jobs row per pointId.
// per-room:  selected pointIds are grouped by their containing room and one
//            Jobs row is created per room, with a combined description and
//            every contributing point linked to it via InspectionRaisedJobs.
//
// Or, in place of PointIds and Mode (SC-AI6, suggested jobs a person reviewed):
//   Groups: [{ PointIds[], Priority?, Title? }]
// Each group is exactly one Jobs row from its not-yet-raised points, whatever rooms
// or levels they sit in. Title (after DescriptionPrefix) and Priority are the
// person's; without them the job is titled and prioritised as the modes above.
// Sending Groups together with PointIds or Mode is a 400, so a backend from before
// this field (which ignores it) refuses the request instead of raising a job per
// finding. Everything below is shared by both forms: the one route, one transaction.
//
// For each Job the endpoint also:
//   1. Inserts a `creation` JobEvents row (CreationSource = "inspection") so
//      the activity feed mirrors a manually-created job.
//   2. Copies every InspectionAttachment of every contributing point into
//      dbo.Attachments linked to the new JobID. The blob is shared — only the
//      catalogue row is duplicated.
//   3. Records each contributing point in dbo.InspectionRaisedJobs so the
//      inspection UI marks the point as "Job raised".
//
// All writes run in one transaction — partial raises don't get persisted.
//
// Idempotent: a point already linked in dbo.InspectionRaisedJobs is SKIPPED and
// reported in `skippedPointIds` (never raised twice). A retry after a lost
// response, or two people raising the same inspection, therefore can't create
// duplicate jobs. The links are read under an UPDLOCK on the inspection row so
// concurrent raisers serialise — the second sees the first's links.
// Response: { jobs, pointIds (raised now), skippedPointIds (already had a job) }.
// A request whose points were all skipped is a 200 with `jobs: []`.

interface RaiseJobsBody {
  Defaults?: {
    AssigneeName?: string;
    DescriptionPrefix?: string;
    JobType?: string;
    Priority?: string;
    SubType?: string;
  };
  /** Validated by parseRaiseGroups before it is used. */
  Groups?: unknown;
  InspectionId?: number;
  Mode?: "per-point" | "per-room";
  PointIds?: string[];
}

interface PointContext {
  /** Photos on the point — a finding can be photo-only (empty description). */
  attachmentCount: number;
  description: string;
  levelName: string;
  pointId: string;
  roomId: string;
  roomName: string;
}

interface RaisedJobOutput {
  jobId: number;
  pointIds: string[];
}

/** The findings that become one job, and what a person chose for it (only Groups carry a choice). */
interface JobBatch {
  points: PointContext[];
  priority?: string;
  title?: string;
}

export async function raiseJobsFromInspection(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_INSPECTIONS_ROLES);
  if (roleCheck) return roleCheck;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`raiseJobsFromInspection:${identity.oid}`, INSPECTION_WRITE_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  let connection;
  try {
    const body = (await request.json()) as RaiseJobsBody;
    const inspectionId = body?.InspectionId;
    const pointIds = Array.isArray(body?.PointIds) ? body.PointIds : [];
    const mode = body?.Mode ?? "per-point";
    const defaults = body?.Defaults ?? {};

    // Groups, when sent, are the whole request: PointIds and Mode must not be there beside them.
    const sentGroups = body?.Groups !== undefined && body?.Groups !== null;
    let requestedGroups: RaiseGroup[] | null = null;
    if (sentGroups) {
      if (!inspectionId) {
        return { status: 400, jsonBody: { error: "InspectionId and Groups[] required" } };
      }
      if (pointIds.length > 0 || (body.Mode !== undefined && body.Mode !== null)) {
        return { status: 400, jsonBody: { error: "Send Groups, or PointIds with a Mode, not both." } };
      }
    } else if (!inspectionId || pointIds.length === 0) {
      return { status: 400, jsonBody: { error: "InspectionId and PointIds[] required" } };
    }
    if (!sentGroups && mode !== "per-point" && mode !== "per-room") {
      return { status: 400, jsonBody: { error: "Mode must be 'per-point' or 'per-room'" } };
    }
    if (!defaults.JobType || !defaults.Priority) {
      return { status: 400, jsonBody: { error: "Defaults.JobType and Defaults.Priority required" } };
    }
    if (sentGroups) {
      const parsed = parseRaiseGroups(body.Groups);
      if ("error" in parsed) return { status: 400, jsonBody: { error: parsed.error } };
      requestedGroups = parsed.groups;
    }

    const caller: UserRef = { id: identity.oid, name: identity.name };
    const descriptionPrefix = (defaults.DescriptionPrefix ?? "").trim();
    const namedAssignee = (defaults.AssigneeName ?? "").trim();

    connection = await createRequestConnection(token);

    // Hydrate inspection state from the DB — never trust the client for the
    // text/level/room fields that go onto a real Job.
    const inspection = await loadInspection(connection, inspectionId);
    const inspectionIsTest = inspection?.isTest === true;
    if (!inspection) {
      return { status: 404, jsonBody: { error: "Inspection not found" } };
    }
    // Jobs are raised from the read-only review of a completed walkthrough —
    // mirrors the frontend, which only offers this on completed inspections.
    if (inspection.status !== "complete") {
      return { status: 400, jsonBody: { error: "Jobs can only be raised from a completed inspection" } };
    }

    // A repeated id in one request must not raise two jobs for one finding.
    const requestedPointIds = requestedGroups
      ? requestedGroups.flatMap((group) => group.pointIds)
      : Array.from(new Set(pointIds));
    const pointIndex = buildPointIndex(inspection);
    const missing = requestedPointIds.filter((id) => !pointIndex.has(id));
    if (missing.length > 0) {
      return {
        status: 400,
        jsonBody: { error: `Unknown pointId(s): ${missing.join(", ")}` },
      };
    }

    const raised: RaisedJobOutput[] = [];
    let raisedPointIds: string[] = [];
    let skippedPointIds: string[] = [];

    await beginTransaction(connection);
    try {
      // Lock the inspection row first so concurrent raisers (or a retry racing
      // its own lost response) serialise, then read the existing links under
      // that lock — the later request sees the earlier one's links and skips
      // them. Also re-asserts the status gate now that the row can't change.
      const locked = await executeQuery(
        connection,
        `SELECT Status FROM dbo.Inspections WITH (UPDLOCK, HOLDLOCK) WHERE Id = @Id`,
        [{ name: "Id", type: TYPES.Int, value: inspectionId }],
      );
      if (locked.length === 0) {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 404, jsonBody: { error: "Inspection not found" } };
      }
      if (locked[0].Status !== "complete") {
        await rollbackTransaction(connection).catch(() => {});
        return { status: 400, jsonBody: { error: "Jobs can only be raised from a completed inspection" } };
      }
      const linkedRows = await executeQuery(
        connection,
        `SELECT DISTINCT PointId FROM dbo.InspectionRaisedJobs WHERE InspectionId = @Id`,
        [{ name: "Id", type: TYPES.Int, value: inspectionId }],
      );
      const alreadyRaised = new Set(linkedRows.map((row) => row.PointId as string));
      skippedPointIds = requestedPointIds.filter((id) => alreadyRaised.has(id));
      raisedPointIds = requestedPointIds.filter((id) => !alreadyRaised.has(id));
      if (skippedPointIds.length > 0) {
        context.log(
          `raiseJobsFromInspection: skipped ${skippedPointIds.length} point(s) of inspection ${inspectionId} that already have a job`,
        );
      }

      // Group the points still to raise into one batch per Job-to-create. The
      // `missing` check above already rejected any id not in pointIndex, so a
      // fresh lookup here can only miss if the inspection was mutated
      // concurrently — bail with a 409 rather than crash on a non-null assertion.
      const grouped = requestedGroups
        ? groupPointsByRequest(requestedGroups, alreadyRaised, pointIndex)
        : groupPointsForJobs(raisedPointIds, mode, pointIndex);
      if ("goneId" in grouped) {
        await rollbackTransaction(connection).catch(() => {});
        return {
          status: 409,
          jsonBody: { error: `Point ${grouped.goneId} no longer exists`, code: "POINT_GONE" },
        };
      }

      // Nobody named: the default for facilities jobs at this building (JA); the person raising is the last resort.
      let assignee = namedAssignee || caller.name;
      let assigneeUserId = await resolveAssigneeUserId(connection, namedAssignee, caller);
      if (!namedAssignee) {
        const owner = await resolveDefaultAssigneeCovered(connection, { buildingId: inspection.buildingId, kind: "facilities", today: todayInDarwin() });
        if (owner) {
          assignee = owner.name;
          assigneeUserId = owner.userId;
        }
      }

      for (const batch of grouped.groups) {
        const group = batch.points;
        const first = group[0];
        const title = batch.title
          ? composeGroupTitle(descriptionPrefix, batch.title)
          : fitText(buildJobTitle(descriptionPrefix, first.levelName, first.roomName), MAX_GROUP_TITLE_CHARS);
        const description = fitJobDescription(buildJobDescription(group), inspectionId);
        const isPerRoom = group.length > 1 || mode === "per-room";
        // A group can span rooms and levels; the job's own fields hold them as text.
        const levelName = requestedGroups
          ? joinDistinct(group.map((ctx) => ctx.levelName), JOB_LEVEL_NAME_MAX)
          : first.levelName;
        const exactLocation = requestedGroups
          ? joinDistinct(group.map((ctx) => ctx.roomName), JOB_EXACT_LOCATION_MAX)
          : first.roomName;

        const inserted = await executeQuery(
          connection,
          `INSERT INTO dbo.Jobs (
             BuildingID, Title, Description, AssignedTo, AssignedToUserID, Status, AwaitingRole,
             CreationMethod, CreatedBy, CreatedById,
             SourceInspectionId, SourceInspectionRoomId, SourceInspectionPointId,
             LevelName, ExactLocation, [Type], SubType, Priority, IsTest
           )
           OUTPUT INSERTED.JobID
           VALUES (
             @BuildingID, @Title, @Description, @AssignedTo, @AssignedToUserID, 'New', 'facilities',
             'inspection', @CreatedBy, @CreatedById,
             @SourceInspectionId, @SourceInspectionRoomId, @SourceInspectionPointId,
             @LevelName, @ExactLocation, @JobType, @SubType, @Priority, @IsTest
           )`,
          [
            // A job raised from a test inspection is a test job (D9).
            { name: "IsTest", type: TYPES.Bit, value: inspectionIsTest },
            { name: "BuildingID",              type: TYPES.Int,      value: inspection.buildingId },
            { name: "Title",                   type: TYPES.NVarChar, value: title },
            { name: "Description",             type: TYPES.NVarChar, value: description },
            { name: "AssignedTo",              type: TYPES.NVarChar, value: assignee },
            { name: "AssignedToUserID",        type: TYPES.Int,      value: assigneeUserId },
            { name: "CreatedBy",               type: TYPES.NVarChar, value: caller.name },
            { name: "CreatedById",             type: TYPES.NVarChar, value: caller.id },
            { name: "SourceInspectionId",      type: TYPES.Int,      value: inspectionId },
            { name: "SourceInspectionRoomId",  type: TYPES.NVarChar, value: first.roomId },
            { name: "SourceInspectionPointId", type: TYPES.NVarChar, value: isPerRoom ? null : first.pointId },
            { name: "LevelName",               type: TYPES.NVarChar, value: levelName },
            { name: "ExactLocation",           type: TYPES.NVarChar, value: exactLocation },
            { name: "JobType",                 type: TYPES.NVarChar, value: defaults.JobType },
            { name: "SubType",                 type: TYPES.NVarChar, value: defaults.SubType ?? null },
            { name: "Priority",                type: TYPES.NVarChar, value: batch.priority ?? defaults.Priority },
          ],
        );
        const jobId = inserted[0].JobID as number;
        if (!namedAssignee && assigneeUserId === null) await recordNoDefaultAssignee(connection, jobId, "facilities", caller.name);

        // Activity feed: one creation event per job, mirroring manual creation.
        await executeQuery(
          connection,
          `INSERT INTO dbo.JobEvents (JobID, CreatedBy, EventType, CreationSource)
           VALUES (@JobID, @CreatedBy, 'creation', 'inspection')`,
          [
            { name: "JobID",     type: TYPES.Int,      value: jobId },
            { name: "CreatedBy", type: TYPES.NVarChar, value: caller.name },
          ],
        );

        // Link every contributing point and copy its attachments.
        const groupPointIds: string[] = [];
        for (const ctx of group) {
          groupPointIds.push(ctx.pointId);

          await executeQuery(
            connection,
            `INSERT INTO dbo.InspectionRaisedJobs (InspectionId, PointId, JobId, RaisedById)
             VALUES (@InspectionId, @PointId, @JobId, @RaisedById)`,
            [
              { name: "InspectionId", type: TYPES.Int,      value: inspectionId },
              { name: "PointId",      type: TYPES.NVarChar, value: ctx.pointId },
              { name: "JobId",        type: TYPES.Int,      value: jobId },
              { name: "RaisedById",   type: TYPES.NVarChar, value: caller.id },
            ],
          );

          await copyPointAttachmentsToJob(connection, ctx.pointId, jobId);
        }

        raised.push({ jobId, pointIds: groupPointIds });
      }
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    return { status: 200, jsonBody: { jobs: raised, pointIds: raisedPointIds, skippedPointIds } };
  } catch (error: any) {
    context.error("raiseJobsFromInspection failed:", error.message);
    return errorResponse("Failed to raise jobs", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

function buildPointIndex(inspection: InspectionApi): Map<string, PointContext> {
  const index = new Map<string, PointContext>();
  for (const lvl of inspection.levels) {
    for (const room of lvl.rooms) {
      for (const point of room.points) {
        index.set(point.id, {
          attachmentCount: point.attachments.length,
          description: point.description,
          levelName: lvl.name,
          pointId: point.id,
          roomId: room.id,
          roomName: room.name,
        });
      }
    }
  }
  return index;
}

type GroupedPoints = { groups: JobBatch[] } | { goneId: string };

// One batch of points per Job-to-create: a batch per point, or a batch per room.
function groupPointsForJobs(
  pointIds: string[],
  mode: "per-point" | "per-room",
  pointIndex: Map<string, PointContext>,
): GroupedPoints {
  if (mode === "per-room") {
    const byRoom = new Map<string, JobBatch>();
    for (const id of pointIds) {
      const ctx = pointIndex.get(id);
      if (!ctx) return { goneId: id };
      const batch = byRoom.get(ctx.roomId);
      if (batch) batch.points.push(ctx);
      else byRoom.set(ctx.roomId, { points: [ctx] });
    }
    return { groups: Array.from(byRoom.values()) };
  }
  const groups: JobBatch[] = [];
  for (const id of pointIds) {
    const ctx = pointIndex.get(id);
    if (!ctx) return { goneId: id };
    groups.push({ points: [ctx] });
  }
  return { groups };
}

// One batch per requested group: the group's findings that have no job yet, as one
// job. A group whose findings all have jobs already makes none.
function groupPointsByRequest(
  requested: RaiseGroup[],
  alreadyRaised: ReadonlySet<string>,
  pointIndex: Map<string, PointContext>,
): GroupedPoints {
  const groups: JobBatch[] = [];
  for (const group of requested) {
    const points: PointContext[] = [];
    for (const id of group.pointIds) {
      if (alreadyRaised.has(id)) continue;
      const ctx = pointIndex.get(id);
      if (!ctx) return { goneId: id };
      points.push(ctx);
    }
    if (points.length > 0) groups.push({ points, priority: group.priority, title: group.title });
  }
  return { groups };
}

/** The AppUsers row behind the job's assignee, so the job reaches their reminders and overview (P2-03). Null when no one
 *  active who has signed in matches exactly one: the typed name still shows on the job. */
async function resolveAssigneeUserId(
  connection: any,
  assigneeName: string,
  caller: UserRef,
): Promise<number | null> {
  const byOid = !assigneeName || assigneeName === caller.name;
  const rows = await executeQuery(
    connection,
    byOid
      ? `SELECT UserID, Role FROM dbo.AppUsers WHERE EntraOid = @Key AND IsActive = 1`
      : `SELECT UserID, Role FROM dbo.AppUsers WHERE DisplayName = @Key AND IsActive = 1 AND EntraOid IS NOT NULL`,
    [{ name: "Key", type: TYPES.NVarChar, value: byOid ? caller.id : assigneeName }],
  );
  // Someone who cannot open jobs is never the owner of one (the job would be lost to them).
  return rows.length === 1 && typeof rows[0].UserID === "number" && canViewJobs(rows[0].Role) ? (rows[0].UserID as number) : null;
}

function buildJobTitle(prefix: string, levelName: string, roomName: string): string {
  const location = `${levelName} / ${roomName}`;
  return prefix ? `${prefix} ${location}` : location;
}

// A photo-only finding has no text: say so, rather than raising a job with an
// empty description (its photos are copied onto the job).
function buildJobDescription(group: PointContext[]): string {
  if (group.length === 1) {
    const only = group[0];
    if (only.description.trim().length > 0) return only.description;
    return only.attachmentCount > 0 ? "(photo only — see attached photos)" : "(no description)";
  }
  return group
    .map((ctx) => {
      const text =
        ctx.description.trim() || (ctx.attachmentCount > 0 ? "(photo only)" : "(no description)");
      return `• ${text}`;
    })
    .join("\n");
}

async function copyPointAttachmentsToJob(
  connection: any,
  pointId: string,
  jobId: number,
): Promise<void> {
  // Catalogue-level copy: blob stays put, we duplicate the dbo.Attachments row
  // pointing at the same BlobName so the existing job-attachment UI surfaces
  // the inspection photos with no special-casing.
  await executeQuery(
    connection,
    `INSERT INTO dbo.Attachments (JobID, BlobName, OriginalName, UploadedBy, UploadedAt)
     SELECT @JobID, BlobName, FileName, UploadedByName, UploadedAt
       FROM dbo.InspectionAttachments
      WHERE PointId = @PointId`,
    [
      { name: "JobID",   type: TYPES.Int,      value: jobId },
      { name: "PointId", type: TYPES.NVarChar, value: pointId },
    ],
  );
}

// Suppress unused-row-type warning emitted by older toolchains.
const _SqlRowTypeReference: SqlRow = {};
void _SqlRowTypeReference;

// ── Route registration ───────────────────────────────────────────────────────

app.http("getInspections",            { authLevel: "anonymous", handler: getInspections,            methods: ["GET"] });
app.http("getInspection",             { authLevel: "anonymous", handler: getInspection,             methods: ["GET"] });
app.http("createInspection",          { authLevel: "anonymous", handler: createInspection,          methods: ["POST"] });
app.http("applyInspectionOps",        { authLevel: "anonymous", handler: applyInspectionOps,        methods: ["POST"] });
app.http("completeInspection",        { authLevel: "anonymous", handler: completeInspection,        methods: ["POST"] });
app.http("revertInspection",          { authLevel: "anonymous", handler: revertInspection,          methods: ["POST"] });
app.http("deleteInspection",          { authLevel: "anonymous", handler: deleteInspection,          methods: ["POST"] });
app.http("restoreInspection",         { authLevel: "anonymous", handler: restoreInspection,         methods: ["POST"] });
app.http("uploadInspectionAttachment",{ authLevel: "anonymous", handler: uploadInspectionAttachment,methods: ["POST"] });
app.http("mergeInspections",          { authLevel: "anonymous", handler: mergeInspections,          methods: ["POST"] });
app.http("raiseJobsFromInspection",   { authLevel: "anonymous", handler: raiseJobsFromInspection,   methods: ["POST"] });

async function getInspectionPacketPdf(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL]);
  if (denied) return denied;

  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const rl = checkRateLimit(`inspectionPacketPdf:${identity.oid}`, PACKET_PDF_LIMIT);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterMs);

  const inspectionId = Number(request.params.inspectionId);
  if (!Number.isFinite(inspectionId) || inspectionId <= 0) {
    return { status: 400, jsonBody: { error: "inspectionId must be a positive number" } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    const input = await loadInspectionPacketInputs(connection, inspectionId);
    if (!input) return { status: 404, jsonBody: { error: "Inspection not found" } };
    const pdf = await buildInspectionPacket(input);
    return {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="inspection-${inspectionId}-report.pdf"`,
      },
      body: pdf,
    };
  } catch (error: any) {
    context.error("getInspectionPacketPdf failed:", error.message);
    return errorResponse("Build inspection packet failed", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getInspectionPacketPdf", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "inspections/{inspectionId}/packet",
  handler: getInspectionPacketPdf,
});
