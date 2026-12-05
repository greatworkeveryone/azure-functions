// Keys — CRUD for key/code registrations, batch checkout, and check-in.
// Photos are uploaded via uploadKeyPhoto before the checkout/checkin payload
// is submitted; callers include the returned URL in their request body.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import type ExcelJS from "exceljs";
import { loadExcelJS } from "../xlsx-load";
import { assertSafeXlsx, XlsxRejectedError } from "../xlsx-safe";
import { type Connection, TYPES } from "tedious";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  createServiceConnection,
  executeQuery,
  type SqlParam,
} from "../db";
import {
  AppRole,
  extractToken,
  unauthorizedResponse,
  errorResponse,
  requireRole,
  oidFromToken,
} from "../auth";
import { uploadKeyPhotoBlob, keyPhotoReadSasUrl } from "../blob-storage";
import { CHECKIN_KEYS_ROLES, CHECKOUT_KEYS_ROLES } from "../keyRoles";
import { bytesMatchMediaType, isAllowedContentType, MAX_SIZE_BYTES, normaliseMediaType } from "../upload-constants";
import { parseIsoDateTime } from "../iso-datetime";
import { cellValueText } from "../xlsx-cells";
import { syncKeyLostReportedStandalone } from "../keyPlannerSync";
import { rollbackQuietly, rowVersionHex } from "../tenancyScheduleWrite";
import { showTestParam, testFlagForCreate } from "../test-data";

const BULK_CREATE_ROLES = [AppRole.ADMIN, AppRole.DIRECTOR, AppRole.FACILITIES_APPROVAL] as const;
const EDIT_KEYS_ROLES   = [AppRole.ADMIN, AppRole.DIRECTOR, AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL] as const;

// ── Caller identity ─────────────────────────────────────────────────────────
// Mirrors the pattern in inspections.ts. We store both the stable Entra OID
// and the display name so audit rows remain readable if a user is renamed.

interface UserRef { id: string; name: string }

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload.padEnd(payload.length + ((4 - (payload.length % 4)) % 4), "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function callerFromToken(token: string): UserRef {
  const claims = decodeJwtPayload(token);
  const id = oidFromToken(token) ?? (claims?.preferred_username as string) ?? "unknown";
  const name =
    (claims?.name as string) ?? (claims?.preferred_username as string) ?? "Unknown user";
  return { id, name };
}

// Storage location is free text ("Cabinet B, hook 14"); the screens suggest
// what other keys already use. There is deliberately no fixed list.

/** Largest key spreadsheet accepted. A real register is well under 1 MB. */
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_IMPORT_ROWS = 2000; // matches serviceScheduleImport

const KEY_SUB_TYPES = [
  "Normal", "BiLock", "Dimpled", "Safe", "Laser Tracked", "Cylinder",
  "Tubular", "Window", "Fob (RFID)", "Keycard", "Padlock", "ABLOY", "Lockwood",
] as const;

const CODE_SUB_TYPES = [
  "Door Code", "Mechanical Code Lock", "Electronic Keypad", "Smart Lock", "Padlock/Chain",
] as const;

const ITEM_TYPES = ["key", "code"] as const;
// A key number or code ID: letters, digits and - _ . / only. Mirrors
// command-centre's KEY_NUMBER_PATTERN (src/helpers/keys.ts); this copy enforces.
const KEY_NUMBER_PATTERN = /^[A-Za-z0-9._/-]+$/;
const KEY_NUMBER_RULE = "Key number can only use letters, numbers and - _ . /";
const REGISTRATIONS = ["standard", "registered"] as const;

/** Text with something in it: a description of spaces is no description (createKey and updateKey). */
const hasText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

// ── Notification stub ────────────────────────────────────────────────────────
// TODO: send Graph API email to key manager when key is overdue
async function notifyOverdueKey(_keyId: number): Promise<void> {
  return;
}

// ── Column helpers ───────────────────────────────────────────────────────────

const KEY_COLUMNS = `
  k.Id, k.BuildingId, b.BuildingName,
  k.TenancyId, t.LegalName AS TenancyName,
  k.Level, k.KeyNumber, k.ItemType, k.SubType, k.Registration,
  k.Description, k.PhotoBlobUrl, k.StorageLocation,
  k.DateAdded, k.Status,
  k.CreatedById, k.CreatedByName, k.CreatedAt,
  k.IsDeleted, k.DeletedAt, k.DeletedById, k.DeletedByName,
  k.LostAt, k.LostById, k.LostByName, k.LostComment,
  k.Version, k.IsTest
`;

// Photo SAS URLs are baked into list/detail responses. Tight TTL keeps the
// blow-radius small if a response is logged or leaked: the URL stops working
// inside an hour. Clients re-fetch the list/detail to get a fresh URL.
const PHOTO_SAS_TTL_MS = 60 * 60 * 1000;

/**
 * Prevents CSV/XLSX formula injection. Excel treats a cell starting with =, +,
 * -, @, tab, or CR as a formula — a malicious building name could exfiltrate
 * data the first time someone opens the template. Prefixing with a single
 * quote neutralises the formula trigger while staying readable.
 */
function sanitiseCsvCell(s: string): string {
  if (!s) return s;
  const first = s.charAt(0);
  if (first === "=" || first === "+" || first === "-" || first === "@" || first === "\t" || first === "\r") {
    return `'${s}`;
  }
  return s;
}

const BATCH_COLUMNS = `
  kb.Id AS BatchId, kb.CheckedOutBy, kb.CheckedOutTo,
  kb.CheckedOutAt, kb.ExpectedReturnAt, kb.CheckOutPhotoBlobUrl, kb.Notes,
  CASE WHEN kc2.CheckedInAt IS NULL AND kb.ExpectedReturnAt < SYSUTCDATETIME()
       THEN 1 ELSE 0 END AS IsOverdue
`;

function formatKey(row: Record<string, unknown>) {
  return {
    id: row.Id,
    buildingId: row.BuildingId,
    buildingName: row.BuildingName,
    tenancyId: row.TenancyId ?? null,
    tenancyName: row.TenancyName ?? null,
    level: row.Level,
    keyNumber: row.KeyNumber,
    itemType: row.ItemType,
    subType: row.SubType ?? null,
    registration: row.Registration,
    description: row.Description,
    // The stored reference (a blob name) next to the readable link: an edit sends it back unchanged to keep the photo.
    photoBlobUrl: (row.PhotoBlobUrl as string | null) ?? null,
    photoUrl: row.PhotoBlobUrl
      ? keyPhotoReadSasUrl(row.PhotoBlobUrl as string, PHOTO_SAS_TTL_MS)
      : null,
    storageLocation: row.StorageLocation ?? null,
    dateAdded: row.DateAdded,
    status: row.Status,
    createdBy: row.CreatedById
      ? { id: row.CreatedById as string, name: (row.CreatedByName as string) ?? "Unknown user" }
      : null,
    createdAt: row.CreatedAt ?? null,
    isDeleted: row.IsDeleted === 1 || row.IsDeleted === true,
    deletedAt: row.DeletedAt ?? null,
    deletedBy: row.DeletedById
      ? { id: row.DeletedById as string, name: (row.DeletedByName as string) ?? "Unknown user" }
      : null,
    lostAt: row.LostAt ?? null,
    lostBy: row.LostById
      ? { id: row.LostById as string, name: (row.LostByName as string) ?? "Unknown user" }
      : null,
    lostComment: (row.LostComment as string | null) ?? null,
    isTest: row.IsTest === true || row.IsTest === 1,
    // Hex of Keys.Version (migration 139): an edit sends it back, a mismatch is a 409.
    rowVersion: rowVersionHex(row.Version),
  };
}

// ── GET /api/getKeys ──────────────────────────────────────────────────────────

async function getKeys(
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

    // OUTER APPLY pulls the single most-recent open batch per key so the row
    // count stays 1:1 with dbo.Keys. Codes can have several concurrent open
    // shares; a plain LEFT JOIN would fan them out into duplicate rows.
    const rows = await executeQuery(
      connection,
      `SELECT
         ${KEY_COLUMNS},
         cb.BatchId,
         cb.CheckedOutBy, cb.CheckedOutTo,
         cb.CheckedOutAt, cb.ExpectedReturnAt,
         cb.CheckOutPhotoBlobUrl, cb.Notes,
         cb.ExtensionCount, cb.OriginalExpectedReturnAt,
         CASE WHEN cb.BatchId IS NOT NULL AND cb.ExpectedReturnAt < SYSUTCDATETIME()
           THEN 1 ELSE 0 END AS IsOverdue
       FROM dbo.Keys k
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       LEFT JOIN dbo.Tenants t ON t.TenantID = k.TenancyId
       OUTER APPLY (
         SELECT TOP 1
           kb.Id AS BatchId,
           kb.CheckedOutBy, kb.CheckedOutTo,
           kb.CheckedOutAt, kb.ExpectedReturnAt,
           kb.CheckOutPhotoBlobUrl, kb.Notes,
           (SELECT COUNT(*) FROM dbo.KeyCheckoutExtensions e WHERE e.BatchId = kb.Id) AS ExtensionCount,
         (SELECT TOP 1 e.PreviousExpectedReturnAt FROM dbo.KeyCheckoutExtensions e
           WHERE e.BatchId = kb.Id ORDER BY e.ExtendedAt, e.Id) AS OriginalExpectedReturnAt
         FROM dbo.KeyCheckouts kco
         JOIN dbo.KeyCheckoutBatches kb ON kb.Id = kco.BatchId
         WHERE kco.KeyId = k.Id AND kco.CheckedInAt IS NULL
         ORDER BY kb.CheckedOutAt DESC
       ) cb
       WHERE k.IsDeleted = 0
         AND (k.IsTest = 0 OR @ShowTest = 1)
       ORDER BY b.BuildingName, k.KeyNumber`,
      [await showTestParam(request)],
    );

    // Fetch all open checkout rows to attach to batches
    const openCheckouts = await executeQuery(
      connection,
      `SELECT kco.Id, kco.BatchId, kco.KeyId, kco.CheckedInAt, kco.CheckInPhotoBlobUrl
       FROM dbo.KeyCheckouts kco
       WHERE kco.CheckedInAt IS NULL`,
      [],
    );

    const checkoutsByBatch = new Map<number, typeof openCheckouts>();
    for (const co of openCheckouts) {
      const bid = co.BatchId as number;
      if (!checkoutsByBatch.has(bid)) checkoutsByBatch.set(bid, []);
      checkoutsByBatch.get(bid)!.push(co);
    }

    const keys = rows.map((row) => {
      const base = formatKey(row);
      const batchId = row.BatchId as number | null;
      const currentBatch = batchId
        ? {
            id: batchId,
            checkedOutBy: row.CheckedOutBy,
            checkedOutTo: row.CheckedOutTo,
            checkedOutAt: row.CheckedOutAt,
            expectedReturnAt: row.ExpectedReturnAt,
            checkOutPhotoUrl: row.CheckOutPhotoBlobUrl
              ? keyPhotoReadSasUrl(row.CheckOutPhotoBlobUrl as string, 4 * 60 * 60 * 1000)
              : null,
            notes: row.Notes ?? null,
            isOverdue: row.IsOverdue === 1,
            extensionCount: (row.ExtensionCount as number) ?? 0,
            originalExpectedReturnAt: row.OriginalExpectedReturnAt ?? null,
            checkouts: (checkoutsByBatch.get(batchId) ?? []).map((co) => ({
              id: co.Id,
              batchId: co.BatchId,
              keyId: co.KeyId,
              checkedInAt: co.CheckedInAt ?? null,
              checkInPhotoUrl: co.CheckInPhotoBlobUrl
                ? keyPhotoReadSasUrl(co.CheckInPhotoBlobUrl as string, 4 * 60 * 60 * 1000)
                : null,
            })),
          }
        : null;
      return { ...base, currentBatch };
    });

    return { status: 200, jsonBody: { count: keys.length, keys } };
  } catch (error: any) {
    context.error("getKeys failed:", error.message);
    return errorResponse("Failed to fetch keys", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── GET /api/getKeyDetail?id=N ────────────────────────────────────────────────

async function getKeyDetail(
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

    const keyRows = await executeQuery(
      connection,
      `SELECT ${KEY_COLUMNS}
       FROM dbo.Keys k
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       LEFT JOIN dbo.Tenants t ON t.TenantID = k.TenancyId
       WHERE k.Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );
    if (keyRows.length === 0) return { status: 404, jsonBody: { error: "Key not found" } };

    const batchRows = await executeQuery(
      connection,
      `SELECT DISTINCT
         kb.Id AS BatchId, kb.CheckedOutBy, kb.CheckedOutTo,
         kb.CheckedOutAt, kb.ExpectedReturnAt, kb.CheckOutPhotoBlobUrl, kb.Notes,
         (SELECT COUNT(*) FROM dbo.KeyCheckoutExtensions e WHERE e.BatchId = kb.Id) AS ExtensionCount,
         (SELECT TOP 1 e.PreviousExpectedReturnAt FROM dbo.KeyCheckoutExtensions e
           WHERE e.BatchId = kb.Id ORDER BY e.ExtendedAt, e.Id) AS OriginalExpectedReturnAt,
         sig.BlobName AS SignatureBlobName,
         CASE WHEN EXISTS (
           SELECT 1 FROM dbo.KeyCheckouts kc2
           WHERE kc2.BatchId = kb.Id AND kc2.KeyId = @Id AND kc2.CheckedInAt IS NULL
         ) AND kb.ExpectedReturnAt < SYSUTCDATETIME()
         THEN 1 ELSE 0 END AS IsOverdue
       FROM dbo.KeyCheckoutBatches kb
       JOIN dbo.KeyCheckouts kco ON kco.BatchId = kb.Id AND kco.KeyId = @Id
       LEFT JOIN dbo.Attachments sig ON sig.Id = kb.SignatureAttachmentId
       ORDER BY kb.CheckedOutAt DESC`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );

    const checkoutRows = await executeQuery(
      connection,
      `SELECT kco.Id, kco.BatchId, kco.KeyId, kco.CheckedInAt, kco.CheckInPhotoBlobUrl
       FROM dbo.KeyCheckouts kco
       JOIN dbo.KeyCheckoutBatches kb ON kb.Id = kco.BatchId
       WHERE kco.KeyId = @Id
       ORDER BY kb.CheckedOutAt DESC`,
      [{ name: "Id", type: TYPES.Int, value: id }],
    );

    const checkoutsByBatch = new Map<number, typeof checkoutRows>();
    for (const co of checkoutRows) {
      const bid = co.BatchId as number;
      if (!checkoutsByBatch.has(bid)) checkoutsByBatch.set(bid, []);
      checkoutsByBatch.get(bid)!.push(co);
    }

    const history = batchRows.map((row) => ({
      id: row.BatchId,
      checkedOutBy: row.CheckedOutBy,
      checkedOutTo: row.CheckedOutTo,
      checkedOutAt: row.CheckedOutAt,
      expectedReturnAt: row.ExpectedReturnAt,
      checkOutPhotoUrl: row.CheckOutPhotoBlobUrl
        ? keyPhotoReadSasUrl(row.CheckOutPhotoBlobUrl as string, 4 * 60 * 60 * 1000)
        : null,
      notes: row.Notes ?? null,
      // Only here, never in the key list: the history is for people who can open a key.
      signatureUrl: row.SignatureBlobName
        ? keyPhotoReadSasUrl(row.SignatureBlobName as string, 4 * 60 * 60 * 1000)
        : null,
      isOverdue: row.IsOverdue === 1,
      extensionCount: (row.ExtensionCount as number) ?? 0,
      originalExpectedReturnAt: row.OriginalExpectedReturnAt ?? null,
      checkouts: (checkoutsByBatch.get(row.BatchId as number) ?? []).map((co) => ({
        id: co.Id,
        batchId: co.BatchId,
        keyId: co.KeyId,
        checkedInAt: co.CheckedInAt ?? null,
        checkInPhotoUrl: co.CheckInPhotoBlobUrl
          ? keyPhotoReadSasUrl(co.CheckInPhotoBlobUrl as string, 4 * 60 * 60 * 1000)
          : null,
      })),
    }));

    const currentBatch = history.find((b) => b.checkouts.some((c) => c.checkedInAt === null)) ?? null;

    return {
      status: 200,
      jsonBody: { key: { ...formatKey(keyRows[0]), currentBatch, history } },
    };
  } catch (error: any) {
    context.error("getKeyDetail failed:", error.message);
    return errorResponse("Failed to fetch key detail", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/createKey ───────────────────────────────────────────────────────

async function createKey(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_KEYS_ROLES);
  if (roleCheck) return roleCheck;

  let connection;
  try {
    const body = (await request.json()) as any;
    const { BuildingId, TenancyId, Level, KeyNumber, ItemType, SubType,
            Registration, Description, PhotoBlobUrl, StorageLocation } = body ?? {};

    // Level is optional: a building with no configured levels (a house, a
    // single-storey site) has nothing to pick. It is stored as '' (the column is NOT NULL).
    if (!BuildingId || !hasText(KeyNumber) || !hasText(Description)) {
      return { status: 400, jsonBody: { error: "BuildingId, KeyNumber, Description required" } };
    }
    const keyNumber = KeyNumber.trim();
    if (!KEY_NUMBER_PATTERN.test(keyNumber)) {
      return { status: 400, jsonBody: { error: KEY_NUMBER_RULE, code: "KEY_NUMBER_INVALID" } };
    }

    // D9: admins and directors may create a test key; an admin's "[TEST]" description does too.
    const testFlag = await testFlagForCreate(request, body?.IsTest, Description);
    if ("error" in testFlag) return testFlag.error;
    const caller = callerFromToken(token);
    connection = await createRequestConnection(token);

    const inserted = await executeQuery(
      connection,
      `INSERT INTO dbo.Keys
         (BuildingId, TenancyId, Level, KeyNumber, ItemType, SubType,
          Registration, Description, PhotoBlobUrl, StorageLocation,
          CreatedById, CreatedByName, IsTest)
       OUTPUT INSERTED.Id
       VALUES
         (@BuildingId, @TenancyId, @Level, @KeyNumber, @ItemType, @SubType,
          @Registration, @Description, @PhotoBlobUrl, @StorageLocation,
          @CreatedById, @CreatedByName, @IsTest)`,
      [
        { name: "IsTest",          type: TYPES.Bit,      value: testFlag.isTest },
        { name: "BuildingId",      type: TYPES.Int,      value: BuildingId },
        { name: "TenancyId",       type: TYPES.Int,      value: TenancyId ?? null },
        { name: "Level",           type: TYPES.NVarChar,  value: Level ?? "" },
        { name: "KeyNumber",       type: TYPES.NVarChar,  value: keyNumber },
        { name: "ItemType",        type: TYPES.NVarChar,  value: ItemType ?? "key" },
        { name: "SubType",         type: TYPES.NVarChar,  value: SubType ?? null },
        { name: "Registration",    type: TYPES.NVarChar,  value: Registration ?? "standard" },
        { name: "Description",     type: TYPES.NVarChar,  value: Description },
        { name: "PhotoBlobUrl",    type: TYPES.NVarChar,  value: PhotoBlobUrl ?? null },
        { name: "StorageLocation", type: TYPES.NVarChar,  value: StorageLocation ?? null },
        { name: "CreatedById",     type: TYPES.NVarChar,  value: caller.id },
        { name: "CreatedByName",   type: TYPES.NVarChar,  value: caller.name },
      ],
    );

    const newId = inserted[0].Id as number;
    const rows = await executeQuery(
      connection,
      `SELECT ${KEY_COLUMNS}
       FROM dbo.Keys k
       JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
       LEFT JOIN dbo.Tenants t ON t.TenantID = k.TenancyId
       WHERE k.Id = @Id`,
      [{ name: "Id", type: TYPES.Int, value: newId }],
    );

    return { status: 200, jsonBody: { key: { ...formatKey(rows[0]), currentBatch: null } } };
  } catch (error: any) {
    if (error.message?.includes("UQ_Keys_Building_KeyNumber")) {
      return {
        status: 409,
        jsonBody: {
          error: "A key with that number already exists for this building.",
          code: "DUPLICATE_KEY_NUMBER",
        },
      };
    }
    context.error("createKey failed:", error.message);
    return errorResponse("Failed to create key", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── PUT /api/updateKey ────────────────────────────────────────────────────────
// Body: { Id, rowVersion, and any of: TenancyId, Level, SubType, Registration,
//         Description, PhotoBlobUrl, StorageLocation }
//
// Only the fields the request carries are written. One it leaves out is not
// touched; one sent as null is cleared. Description is required text: it can be
// changed, not cleared, and a description of spaces is refused as in createKey.
//
// rowVersion is the one the key was read with (getKeys, getKeyDetail). The row
// is read under an update lock and the versions compared before anything is
// written; if someone changed the key since, nothing is saved and the answer
// is 409 with the current key (currentState, the shape the client's optimistic
// mutations read), so the screen can refresh and the person can check their
// edit against it. Any write to the row moves the version, check-in and
// check-out included, because they set the storage location too.
//
// BuildingId, ItemType and KeyNumber are deliberately never read. A key's
// building, type and number are fixed when it is registered (the edit form
// shows them locked), so a body that carries them changes nothing.

/**
 * What an edit may change, in the order it is written, and what a field sent as
 * null becomes. Level and Registration are NOT NULL columns, so "cleared" is the
 * value a key gets when none is given: createKey stores '' for no level and the
 * column defaults to 'standard'.
 */
const EDITABLE_KEY_COLUMNS: ReadonlyArray<{ cleared: string | null; column: string; type: SqlParam["type"] }> = [
  { cleared: null, column: "TenancyId", type: TYPES.Int },
  { cleared: "", column: "Level", type: TYPES.NVarChar },
  { cleared: null, column: "SubType", type: TYPES.NVarChar },
  { cleared: "standard", column: "Registration", type: TYPES.NVarChar },
  { cleared: null, column: "Description", type: TYPES.NVarChar },
  { cleared: null, column: "PhotoBlobUrl", type: TYPES.NVarChar },
  { cleared: null, column: "StorageLocation", type: TYPES.NVarChar },
];

const ROW_VERSION_RE = /^[0-9a-f]{16}$/i;
const STALE_KEY_MESSAGE = "Someone else changed this key — it has been refreshed. Check it and save again.";

/** The key, locked until the transaction ends so two saves cannot both pass the version check. */
const KEY_FOR_UPDATE_SQL = `SELECT ${KEY_COLUMNS}
   FROM dbo.Keys k WITH (UPDLOCK, ROWLOCK)
   JOIN dbo.Buildings b ON b.BuildingID = k.BuildingId
   LEFT JOIN dbo.Tenants t ON t.TenantID = k.TenancyId
   WHERE k.Id = @Id`;

async function updateKey(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_KEYS_ROLES);
  if (roleCheck) return roleCheck;

  let connection;
  try {
    const body = ((await request.json()) as any) ?? {};
    const { Id, rowVersion } = body;

    if (!Id) return { status: 400, jsonBody: { error: "Id required" } };
    const readVersion = typeof rowVersion === "string" ? rowVersion.trim().toLowerCase() : "";
    if (!ROW_VERSION_RE.test(readVersion)) {
      return {
        status: 400,
        jsonBody: {
          error: "rowVersion required: send back the one the key was read with",
          code: "ROW_VERSION_REQUIRED",
        },
      };
    }
    if (body.Description !== undefined && !hasText(body.Description)) {
      return { status: 400, jsonBody: { error: "Description required" } };
    }
    const changes = EDITABLE_KEY_COLUMNS.filter(({ column }) => body[column] !== undefined);

    connection = await createRequestConnection(token);
    const idParam = { name: "Id", type: TYPES.Int, value: Id };

    await beginTransaction(connection);
    try {
      const locked = await executeQuery(connection, KEY_FOR_UPDATE_SQL, [idParam]);
      if (locked.length === 0) {
        await rollbackQuietly(connection);
        return { status: 404, jsonBody: { error: "Key not found", code: "KEY_NOT_FOUND" } };
      }
      if (rowVersionHex(locked[0].Version) !== readVersion) {
        await rollbackQuietly(connection);
        return {
          status: 409,
          jsonBody: {
            code: "KEY_STALE",
            currentState: { ...formatKey(locked[0]), currentBatch: null },
            error: STALE_KEY_MESSAGE,
          },
        };
      }

      // Column names come from EDITABLE_KEY_COLUMNS above, never from the request.
      if (changes.length > 0) {
        await executeQuery(
          connection,
          `UPDATE dbo.Keys SET ${changes.map(({ column }) => `${column} = @${column}`).join(", ")} WHERE Id = @Id`,
          [
            idParam,
            ...changes.map(({ cleared, column, type }) => ({
              name: column,
              type,
              value: body[column] === null ? cleared : body[column],
            })),
          ],
        );
      }

      const rows = changes.length > 0 ? await executeQuery(connection, KEY_FOR_UPDATE_SQL, [idParam]) : locked;
      await commitTransaction(connection);
      return { status: 200, jsonBody: { key: { ...formatKey(rows[0]), currentBatch: null } } };
    } catch (error) {
      await rollbackQuietly(connection);
      throw error;
    }
  } catch (error: any) {
    context.error("updateKey failed:", error.message);
    return errorResponse("Failed to update key", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── Transactions ──────────────────────────────────────────────────────────────
// Reporting a key lost, archiving it, restoring it, and handing keys over or
// back each change several rows that have to stand or fall together (a key and
// its checkouts; a handover and its keys). They run as one transaction on rows
// the transaction has locked first, so a failure half way leaves nothing behind
// and two people acting on the same key take turns.

interface Outcome {
  /** Keep what the work wrote. A refusal (404, 409, 400) keeps nothing. */
  keep: boolean;
  response: HttpResponseInit;
}
const kept = (response: HttpResponseInit): Outcome => ({ keep: true, response });
const refused = (response: HttpResponseInit): Outcome => ({ keep: false, response });
const keyNotFound = (): Outcome =>
  refused({ status: 404, jsonBody: { error: "Key not found", code: "KEY_NOT_FOUND" } });

/** Runs `work` as one transaction: commits when it keeps its writes, otherwise rolls back; a throw rolls back and is rethrown. */
async function inOneTransaction(connection: Connection, work: () => Promise<Outcome>): Promise<HttpResponseInit> {
  await beginTransaction(connection);
  try {
    const { keep, response } = await work();
    if (keep) await commitTransaction(connection);
    else await rollbackQuietly(connection);
    return response;
  } catch (error) {
    await rollbackQuietly(connection);
    throw error;
  }
}

// ── POST /api/reportKeyLost ───────────────────────────────────────────────────
// Closes the key's open checkouts and marks it lost, in one transaction, under a
// lock on the key. Both writes carry the same moment (the database's clock, read
// with the lock): the checkouts' CheckedInAt equals the key's LostAt, which is how
// restoreKey knows which checkouts this report closed. A key that is already lost
// is refused (409) rather than overwritten, so who reported it first is kept.

async function reportKeyLost(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_KEYS_ROLES);
  if (roleCheck) return roleCheck;

  let connection;
  try {
    const { Id, Comment } = ((await request.json()) as any) ?? {};
    if (!Id) return { status: 400, jsonBody: { error: "Id required" } };
    const trimmedComment = typeof Comment === "string" ? Comment.trim() : "";
    const lostComment = trimmedComment === "" ? null : trimmedComment;

    const caller = callerFromToken(token);
    connection = await createRequestConnection(token);
    const conn = connection;
    const idParam = { name: "Id", type: TYPES.Int, value: Id };

    const response = await inOneTransaction(conn, async () => {
      const keyRows = await executeQuery(
        conn,
        `SELECT Status, SYSUTCDATETIME() AS Now FROM dbo.Keys WITH (UPDLOCK, ROWLOCK) WHERE Id = @Id`,
        [idParam],
      );
      if (keyRows.length === 0) return keyNotFound();
      if (keyRows[0].Status === "lost") {
        return refused({ status: 409, jsonBody: { error: "This key is already reported lost.", code: "ALREADY_LOST" } });
      }
      const now = { name: "Now", type: TYPES.DateTime2, value: keyRows[0].Now };

      // Close any open checkout rows for this key
      await executeQuery(
        conn,
        `UPDATE dbo.KeyCheckouts
         SET CheckedInAt = @Now
         WHERE KeyId = @Id AND CheckedInAt IS NULL`,
        [idParam, now],
      );

      await executeQuery(
        conn,
        `UPDATE dbo.Keys
         SET Status = 'lost',
             LostAt = @Now,
             LostById = @LostById,
             LostByName = @LostByName,
             LostComment = @LostComment
         WHERE Id = @Id`,
        [
          idParam,
          now,
          { name: "LostById",    type: TYPES.NVarChar, value: caller.id },
          { name: "LostByName",  type: TYPES.NVarChar, value: caller.name },
          { name: "LostComment", type: TYPES.NVarChar, value: lostComment },
        ],
      );
      return kept({ status: 200, jsonBody: { ok: true } });
    });

    // Fire-and-forget, after the commit — standalone wrapper handles its own connection + errors.
    // A Planner outage must not fail the user's report.
    if (response.status === 200) void syncKeyLostReportedStandalone(Id);

    return response;
  } catch (error: any) {
    context.error("reportKeyLost failed:", error.message);
    return errorResponse("Failed to report key lost", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/deleteKey ───────────────────────────────────────────────────────
// Soft delete. The row stays — it's hidden from /getKeys and rejected by
// /checkoutKeys, but /getKeyDetail still returns it so the UI can offer
// "Restore". Any open checkouts are force-closed so the audit trail closes
// cleanly, at the same moment as the key's DeletedAt (see reportKeyLost), in
// one transaction with the delete. Mirrors the Jobs archive pattern from
// migration 041.

async function deleteKey(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_KEYS_ROLES);
  if (roleCheck) return roleCheck;

  let connection;
  try {
    const { Id } = ((await request.json()) as any) ?? {};
    if (!Id) return { status: 400, jsonBody: { error: "Id required" } };

    const caller = callerFromToken(token);
    connection = await createRequestConnection(token);
    const conn = connection;
    const idParam = { name: "Id", type: TYPES.Int, value: Id };

    const response = await inOneTransaction(conn, async () => {
      const existing = await executeQuery(
        conn,
        `SELECT IsDeleted, SYSUTCDATETIME() AS Now FROM dbo.Keys WITH (UPDLOCK, ROWLOCK) WHERE Id = @Id`,
        [idParam],
      );
      if (existing.length === 0) return keyNotFound();
      if (existing[0].IsDeleted === true || existing[0].IsDeleted === 1) {
        return refused({ status: 409, jsonBody: { error: "Key is already deleted.", code: "ALREADY_DELETED" } });
      }
      const now = { name: "Now", type: TYPES.DateTime2, value: existing[0].Now };

      // Close any open checkout rows so the audit trail doesn't leave dangling
      // batches against a deleted key.
      await executeQuery(
        conn,
        `UPDATE dbo.KeyCheckouts
         SET CheckedInAt = @Now
         WHERE KeyId = @Id AND CheckedInAt IS NULL`,
        [idParam, now],
      );

      await executeQuery(
        conn,
        `UPDATE dbo.Keys
         SET IsDeleted = 1,
             DeletedAt = @Now,
             DeletedById = @DeletedById,
             DeletedByName = @DeletedByName
         WHERE Id = @Id`,
        [
          idParam,
          now,
          { name: "DeletedById",   type: TYPES.NVarChar, value: caller.id },
          { name: "DeletedByName", type: TYPES.NVarChar, value: caller.name },
        ],
      );
      return kept({ status: 200, jsonBody: { ok: true } });
    });

    if (response.status === 200) void syncKeyLostReportedStandalone(Id);

    return response;
  } catch (error: any) {
    context.error("deleteKey failed:", error.message);
    return errorResponse("Failed to delete key", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/restoreKey ──────────────────────────────────────────────────────
// Reverses both "report lost" and "delete". Brings the key back to
// Status='active', IsDeleted=0. Used when a lost key turns up or a delete
// was made in error. Nothing about the earlier event is erased: CreatedBy,
// DeletedAt/By and LostAt/By/Comment all stay (the key's Status and IsDeleted
// say what it is now, and the screens read those). The checkouts that the
// report or the delete closed — the ones closed at exactly the key's LostAt /
// DeletedAt, with no check-in photo, which a real check-in always has — are
// reopened, so a key that was out when it was reported lost is out again rather
// than showing as in storage. Older reports and deletes, made before those two
// moments were shared, cannot be told apart this way and are left closed.
// All of it in one transaction.

async function restoreKey(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, EDIT_KEYS_ROLES);
  if (roleCheck) return roleCheck;

  let connection;
  try {
    const { Id } = ((await request.json()) as any) ?? {};
    if (!Id) return { status: 400, jsonBody: { error: "Id required" } };

    connection = await createRequestConnection(token);
    const conn = connection;
    const idParam = { name: "Id", type: TYPES.Int, value: Id };

    const response = await inOneTransaction(conn, async () => {
      const existing = await executeQuery(
        conn,
        `SELECT Status, IsDeleted FROM dbo.Keys WITH (UPDLOCK, ROWLOCK) WHERE Id = @Id`,
        [idParam],
      );
      if (existing.length === 0) return keyNotFound();
      const wasDeleted = existing[0].IsDeleted === true || existing[0].IsDeleted === 1;
      const wasLost = existing[0].Status === "lost";
      if (!wasDeleted && !wasLost) {
        return refused({
          status: 409,
          jsonBody: { error: "Key is already active — nothing to restore.", code: "ALREADY_ACTIVE" },
        });
      }

      const reopened = await executeQuery(
        conn,
        `UPDATE kc
         SET CheckedInAt = NULL
         OUTPUT INSERTED.Id
         FROM dbo.KeyCheckouts kc
         JOIN dbo.Keys k ON k.Id = kc.KeyId
         WHERE kc.KeyId = @Id
           AND kc.CheckedInAt IS NOT NULL
           AND kc.CheckInPhotoBlobUrl IS NULL
           AND ((@WasLost = 1 AND kc.CheckedInAt = k.LostAt)
             OR (@WasDeleted = 1 AND kc.CheckedInAt = k.DeletedAt))`,
        [
          idParam,
          { name: "WasLost",    type: TYPES.Bit, value: wasLost },
          { name: "WasDeleted", type: TYPES.Bit, value: wasDeleted },
        ],
      );

      await executeQuery(conn, `UPDATE dbo.Keys SET IsDeleted = 0, Status = 'active' WHERE Id = @Id`, [idParam]);
      return kept({ status: 200, jsonBody: { ok: true, reopenedCheckouts: reopened.length } });
    });

    if (response.status === 200) void syncKeyLostReportedStandalone(Id);

    return response;
  } catch (error: any) {
    context.error("restoreKey failed:", error.message);
    return errorResponse("Failed to restore key", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

function signatureInvalid(): HttpResponseInit {
  return {
    status: 400,
    jsonBody: { error: "That signature could not be used. Ask them to sign again.", code: "SIGNATURE_INVALID" },
  };
}

/**
 * The signature must be a PNG this caller stored through uploadKeySignature (the
 * only thing that writes an Attachments row into the key-photos container, whose
 * blobs are named keys/...) and no other handover uses. Never trust an
 * attachment id on its own: it could be anyone's file.
 */
async function checkSignature(
  connection: Awaited<ReturnType<typeof createRequestConnection>>,
  attachmentId: number,
  callerId: string,
): Promise<HttpResponseInit | null> {
  const rows = await executeQuery(
    connection,
    `SELECT a.Id, a.BlobName, a.ContentType, a.UploadedBy,
            (SELECT TOP 1 kb.Id FROM dbo.KeyCheckoutBatches kb WHERE kb.SignatureAttachmentId = a.Id) AS LinkedBatchId
       FROM dbo.Attachments a
      WHERE a.Id = @Id`,
    [{ name: "Id", type: TYPES.Int, value: attachmentId }],
  );
  const row = rows[0];
  if (
    !row ||
    row.UploadedBy !== callerId ||
    row.ContentType !== "image/png" ||
    !String(row.BlobName).startsWith("keys/")
  ) {
    return signatureInvalid();
  }
  if (row.LinkedBatchId != null) {
    return {
      status: 409,
      jsonBody: { error: "That signature has already been used for another handover.", code: "SIGNATURE_ALREADY_USED" },
    };
  }
  return null;
}

// ── POST /api/checkoutKeys ────────────────────────────────────────────────────
// Body: { KeyIds, CheckedOutTo, ExpectedReturnAt, CheckOutPhotoBlobUrl, StorageLocation?, Notes?,
//         SignatureAttachmentId? }
// CheckedOutBy is read from the JWT — not supplied by the caller. The signature
// is the id returned by uploadKeySignature; it must be a PNG that this caller
// uploaded there and that no other handover uses.
//
// One transaction: the keys are locked first, in Id order, and only then are they
// checked ("exists", "active", "not already out"). Two people handing over the
// same physical key at once therefore take turns, and the second finds the first's
// checkout and is refused (409 ALREADY_CHECKED_OUT) instead of both succeeding.
// The batch, its checkouts and any storage-location moves are written together
// or not at all.

async function checkoutKeys(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, CHECKOUT_KEYS_ROLES);
  if (denied) return denied;

  let connection;
  try {
    const body = (await request.json()) as any;
    const { KeyIds, CheckedOutTo, ExpectedReturnAt, CheckOutPhotoBlobUrl,
            StorageLocation, Notes, SignatureAttachmentId } = body ?? {};

    if (!Array.isArray(KeyIds) || KeyIds.length === 0) {
      return { status: 400, jsonBody: { error: "KeyIds (non-empty array) required" } };
    }
    if (!CheckedOutTo || !ExpectedReturnAt) {
      return { status: 400, jsonBody: { error: "CheckedOutTo, ExpectedReturnAt required" } };
    }
    // Bound as DateTime2: a free-text string would be read in the session language (01/02 = 2 Jan).
    const expectedReturnAt = parseIsoDateTime(ExpectedReturnAt);
    if (!expectedReturnAt) {
      return { status: 400, jsonBody: { error: "ExpectedReturnAt must be an ISO 8601 date or date-time" } };
    }
    // Photo is required when at least one item is a physical key. For codes
    // there's no handover, so it's optional.
    const photoBlob: string | null =
      typeof CheckOutPhotoBlobUrl === "string" && CheckOutPhotoBlobUrl.length > 0
        ? CheckOutPhotoBlobUrl
        : null;

    const hasSignature = SignatureAttachmentId !== undefined && SignatureAttachmentId !== null;
    if (hasSignature && !(Number.isInteger(SignatureAttachmentId) && SignatureAttachmentId > 0)) {
      return signatureInvalid();
    }

    const caller = callerFromToken(token);
    const checkedOutBy = caller.name;

    connection = await createRequestConnection(token);
    const conn = connection;

    const placeholders = KeyIds.map((_: number, i: number) => `@K${i}`).join(",");
    const params = KeyIds.map((id: number, i: number) => ({ name: `K${i}`, type: TYPES.Int, value: id }));

    let response: HttpResponseInit;
    try {
      response = await inOneTransaction(conn, async () => {
        if (hasSignature) {
          const problem = await checkSignature(conn, SignatureAttachmentId as number, caller.id);
          if (problem) return refused(problem);
        }

        // Lock every key before looking at any of them. Validate every key exists,
        // isn't soft-deleted, and is in `active` status. Lost/retired/deleted keys
        // can't be checked out — bail with a granular error that names the
        // offending keys so the UI can show a useful toast.
        const keyStateRows = await executeQuery(
          conn,
          `SELECT Id, KeyNumber, Status, IsDeleted, ItemType FROM dbo.Keys WITH (UPDLOCK, ROWLOCK)
           WHERE Id IN (${placeholders}) ORDER BY Id`,
          params,
        );
        if (keyStateRows.length !== KeyIds.length) {
          return refused({
            status: 404,
            jsonBody: { error: "One or more keys could not be found", code: "KEY_NOT_FOUND" },
          });
        }
        const deletedRows = keyStateRows.filter((r: any) => r.IsDeleted === true || r.IsDeleted === 1);
        if (deletedRows.length > 0) {
          const nums = deletedRows.map((r: any) => r.KeyNumber).join(", ");
          return refused({
            status: 409,
            jsonBody: { error: `Deleted — cannot check out: ${nums}`, code: "KEY_DELETED" },
          });
        }
        const inactiveRows = keyStateRows.filter((r: any) => r.Status !== "active");
        if (inactiveRows.length > 0) {
          const detail = inactiveRows
            .map((r: any) => `${r.KeyNumber} (${r.Status})`)
            .join(", ");
          return refused({
            status: 409,
            jsonBody: { error: `Not active — cannot check out: ${detail}`, code: "KEY_NOT_ACTIVE" },
          });
        }

        // Validate no physical key is already checked out. Codes are exempt — a
        // PIN/access code can be shared with multiple parties at the same time,
        // so re-sharing is always allowed. The keys are locked, so this cannot
        // be passed by two handovers at once.
        const alreadyOut = await executeQuery(
          conn,
          `SELECT k.Id, k.KeyNumber FROM dbo.Keys k
           JOIN dbo.KeyCheckouts kco ON kco.KeyId = k.Id AND kco.CheckedInAt IS NULL
           WHERE k.Id IN (${placeholders}) AND k.ItemType = 'key'`,
          params,
        );
        if (alreadyOut.length > 0) {
          const nums = alreadyOut.map((r: any) => r.KeyNumber).join(", ");
          return refused({
            status: 409,
            jsonBody: { error: `Already checked out: ${nums}`, code: "ALREADY_CHECKED_OUT" },
          });
        }

        // Photo is mandatory when at least one item being checked out is a
        // physical key. Codes alone are exempt — there's nothing to hand over.
        if (photoBlob === null && keyStateRows.some((r: any) => r.ItemType === "key")) {
          return refused({
            status: 400,
            jsonBody: {
              error: "A handover photo is required when checking out a physical key.",
              code: "PHOTO_REQUIRED",
            },
          });
        }

        // Create batch
        const batchInserted = await executeQuery(
          conn,
          `INSERT INTO dbo.KeyCheckoutBatches
             (CheckedOutBy, CheckedOutTo, CheckedOutAt, ExpectedReturnAt, CheckOutPhotoBlobUrl, Notes,
              SignatureAttachmentId)
           OUTPUT INSERTED.Id
           VALUES
             (@CheckedOutBy, @CheckedOutTo, SYSUTCDATETIME(), @ExpectedReturnAt, @Photo, @Notes,
              @SignatureAttachmentId)`,
          [
            { name: "CheckedOutBy",  type: TYPES.NVarChar, value: checkedOutBy },
            { name: "CheckedOutTo",  type: TYPES.NVarChar, value: CheckedOutTo },
            { name: "ExpectedReturnAt", type: TYPES.DateTime2, value: expectedReturnAt },
            { name: "Photo",         type: TYPES.NVarChar, value: photoBlob },
            { name: "Notes",         type: TYPES.NVarChar, value: Notes ?? null },
            { name: "SignatureAttachmentId", type: TYPES.Int, value: hasSignature ? SignatureAttachmentId : null },
          ],
        );
        const batchId = batchInserted[0].Id as number;

        // Create one checkout row per key + update storage location
        for (let i = 0; i < KeyIds.length; i++) {
          const keyId = KeyIds[i] as number;
          await executeQuery(
            conn,
            `INSERT INTO dbo.KeyCheckouts (BatchId, KeyId) VALUES (@BatchId, @KeyId)`,
            [
              { name: "BatchId", type: TYPES.Int, value: batchId },
              { name: "KeyId",   type: TYPES.Int, value: keyId },
            ],
          );
          if (StorageLocation) {
            await executeQuery(
              conn,
              `UPDATE dbo.Keys SET StorageLocation = @Loc WHERE Id = @KeyId`,
              [
                { name: "Loc",   type: TYPES.NVarChar, value: StorageLocation },
                { name: "KeyId", type: TYPES.Int,      value: keyId },
              ],
            );
          }
        }

        return kept({ status: 200, jsonBody: { batchId } });
      });
    } catch (error: any) {
      // Two handovers using one signature: the unique index lets only the first through.
      if (!error?.message?.includes("UX_KeyCheckoutBatches_SignatureAttachmentId")) throw error;
      return {
        status: 409,
        jsonBody: { error: "That signature has already been used for another handover.", code: "SIGNATURE_ALREADY_USED" },
      };
    }

    return response;
  } catch (error: any) {
    context.error("checkoutKeys failed:", error.message);
    return errorResponse("Failed to checkout keys", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/checkinKeys ─────────────────────────────────────────────────────
// Body: { CheckoutIds, CheckInPhotoBlobUrl, StorageLocation? }
// Returns: { checkedIn: number[], remainingInBatches: { batchId, keyNumbers }[] }
//
// One transaction. checkedIn is the checkouts this call actually closed — the
// ones that were still open — and the storage location is written only to the
// keys of those: a repeat of a check-in (a retry, a second person) closes nothing
// and moves nothing. The keys the checkouts belong to are locked first, in Id
// order, as every other write to a key and its checkouts does; taking the rows
// the other way round deadlocks against a lost report or an archive of the key.

async function checkinKeys(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const denied = await requireRole(request, CHECKIN_KEYS_ROLES);
  if (denied) return denied;

  let connection;
  try {
    const body = (await request.json()) as any;
    const { CheckoutIds, CheckInPhotoBlobUrl, StorageLocation } = body ?? {};

    if (!Array.isArray(CheckoutIds) || CheckoutIds.length === 0) {
      return { status: 400, jsonBody: { error: "CheckoutIds (non-empty array) required" } };
    }
    if (!CheckInPhotoBlobUrl) {
      return { status: 400, jsonBody: { error: "CheckInPhotoBlobUrl required" } };
    }

    connection = await createRequestConnection(token);
    const conn = connection;

    const placeholders = CheckoutIds.map((_: number, i: number) => `@C${i}`).join(",");
    const params = CheckoutIds.map((id: number, i: number) => ({ name: `C${i}`, type: TYPES.Int, value: id }));

    const response = await inOneTransaction(conn, async () => {
      const owners = await executeQuery(
        conn,
        `SELECT DISTINCT KeyId FROM dbo.KeyCheckouts WHERE Id IN (${placeholders}) ORDER BY KeyId`,
        params,
      );
      for (const owner of owners) {
        await executeQuery(
          conn,
          `SELECT Id FROM dbo.Keys WITH (UPDLOCK, ROWLOCK) WHERE Id = @KeyId`,
          [{ name: "KeyId", type: TYPES.Int, value: owner.KeyId }],
        );
      }

      // Mark checked in, and say which: only the ones still open are closed.
      const closed = await executeQuery(
        conn,
        `UPDATE dbo.KeyCheckouts
         SET CheckedInAt = SYSUTCDATETIME(), CheckInPhotoBlobUrl = @Photo
         OUTPUT INSERTED.Id, INSERTED.KeyId
         WHERE Id IN (${placeholders}) AND CheckedInAt IS NULL`,
        [{ name: "Photo", type: TYPES.NVarChar, value: CheckInPhotoBlobUrl }, ...params],
      );

      // The storage location of the keys that were actually checked in
      if (StorageLocation) {
        for (const row of closed) {
          await executeQuery(
            conn,
            `UPDATE dbo.Keys SET StorageLocation = @Loc WHERE Id = @KeyId`,
            [
              { name: "Loc",   type: TYPES.NVarChar, value: StorageLocation },
              { name: "KeyId", type: TYPES.Int,      value: row.KeyId },
            ],
          );
        }
      }

      // Detect incomplete batches after this check-in
      const affectedBatches = await executeQuery(
        conn,
        `SELECT DISTINCT kco.BatchId FROM dbo.KeyCheckouts kco WHERE kco.Id IN (${placeholders})`,
        params,
      );
      const batchIds = affectedBatches.map((r: any) => r.BatchId as number);

      const remainingInBatches: { batchId: number; keyNumbers: string[] }[] = [];
      for (const batchId of batchIds) {
        const remaining = await executeQuery(
          conn,
          `SELECT k.KeyNumber FROM dbo.KeyCheckouts kco
           JOIN dbo.Keys k ON k.Id = kco.KeyId
           WHERE kco.BatchId = @BatchId AND kco.CheckedInAt IS NULL`,
          [{ name: "BatchId", type: TYPES.Int, value: batchId }],
        );
        if (remaining.length > 0) {
          remainingInBatches.push({
            batchId,
            keyNumbers: remaining.map((r: any) => r.KeyNumber as string),
          });
        }
      }

      return kept({
        status: 200,
        jsonBody: { checkedIn: closed.map((row: any) => row.Id as number), remainingInBatches },
      });
    });

    return response;
  } catch (error: any) {
    context.error("checkinKeys failed:", error.message);
    return errorResponse("Failed to check in keys", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/uploadKeyPhoto ──────────────────────────────────────────────────
// Accepts multipart/form-data with a 'photo' field (image file).
// Returns: { blobName, url }

async function uploadKeyPhoto(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const roleCheck = await requireRole(request, EDIT_KEYS_ROLES);
  if (roleCheck) return roleCheck;

  try {
    const formData = await request.formData();
    const file = formData.get("photo") as File | null;
    if (!file) return { status: 400, jsonBody: { error: "'photo' field required" } };

    const contentType = normaliseMediaType(file.type || "image/jpeg");
    // Same exact allowlist as other uploads (no SVG), images only.
    if (!contentType.startsWith("image/") || !isAllowedContentType(contentType)) {
      return { status: 415, jsonBody: { error: "Only image files are accepted for key photos" } };
    }

    const size = file.size as number;
    if (size > MAX_SIZE_BYTES) {
      return { status: 413, jsonBody: { error: `File exceeds ${MAX_SIZE_BYTES / 1024 / 1024} MB limit` } };
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (!bytesMatchMediaType(contentType, buffer)) {
      return { status: 415, jsonBody: { error: "File contents do not match its declared type" } };
    }
    const result = await uploadKeyPhotoBlob(buffer, file.name, contentType);
    const url = keyPhotoReadSasUrl(result.blobName, 15 * 60 * 1000);
    return { status: 200, jsonBody: { blobName: result.blobName, url } };
  } catch (error: any) {
    context.error("uploadKeyPhoto failed:", error.message);
    return errorResponse("Failed to upload photo");
  }
}

// ── GET /api/keyImportTemplate ────────────────────────────────────────────────
// Downloads a pre-built XLSX template with building dropdown validation.

async function keyImportTemplate(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  // Same roles as bulkImportKeys: a role that can't import shouldn't get the template.
  const denied = await requireRole(request, BULK_CREATE_ROLES);
  if (denied) return denied;

  let connection;
  try {
    connection = await createRequestConnection(token);
    const buildings = await executeQuery(
      connection,
      `SELECT BuildingName FROM dbo.Buildings WHERE Active = 1 ORDER BY BuildingName`,
      [],
    );
    const buildingNames = buildings.map((b: any) => b.BuildingName as string);

    // All subtypes combined — Item Type determines which apply, but XLSX
    // can't do conditional validation without VBA, so we show the full set.
    const allSubTypes = [...KEY_SUB_TYPES, ...CODE_SUB_TYPES];

    const { Workbook } = await loadExcelJS();
    const wb = new Workbook();

    // Keys sheet — first = active on open
    const headers = [
      "Item Type", "Building", "Key Number", "Level",
      "Description", "Sub Type", "Tenancy Name", "Registration", "Storage Location",
    ];
    const keysWs = wb.addWorksheet("Keys");
    keysWs.columns = headers.map((h) => ({ header: h, key: h, width: 24 }));

    // dataValidations exists at runtime but is absent from the exceljs 4.x type declarations
    const dvs = (keysWs as any).dataValidations;
    dvs.add("A2:A1000", { type: "list", allowBlank: true, formulae: ['"key,code"'] });
    dvs.add("B2:B1000", { type: "list", allowBlank: true, formulae: [`_Buildings!$A$1:$A$${buildingNames.length || 1}`] });
    dvs.add("F2:F1000", { type: "list", allowBlank: true, formulae: [`_SubTypes!$A$1:$A$${allSubTypes.length}`] });
    dvs.add("H2:H1000", { type: "list", allowBlank: true, formulae: ['"standard,registered"'] });

    // Info sheet — visible reference for valid values
    const infoWs = wb.addWorksheet("Info");
    const infoData: (string | null)[][] = [
      ["Field", "Valid Values"],
      ["Item Type", ITEM_TYPES.join(", ")],
      ["Registration", REGISTRATIONS.join(", ")],
      ["Sub Type (keys)", KEY_SUB_TYPES.join(", ")],
      ["Sub Type (codes)", CODE_SUB_TYPES.join(", ")],
      [null, null],
      ["Storage Location", "Any text, e.g. Cabinet B, hook 14. Leave blank if you do not know yet."],
      [null, null],
      ["Notes", null],
      [null, "• Building must match exactly (use the dropdown in the Keys sheet)"],
      [null, "• Tenancy Name is optional — leave blank if not applicable"],
      [null, "• Key Number must be unique per building"],
      [null, "• Level is optional for a building with no levels"],
      [null, "• Sub Type and Storage Location are optional for codes"],
    ];
    infoData.forEach((row) => infoWs.addRow(row));
    infoWs.getColumn(1).width = 22;
    infoWs.getColumn(2).width = 80;

    // Hidden reference sheets for dropdown formulae
    const buildingsWs = wb.addWorksheet("_Buildings", { state: "veryHidden" });
    buildingNames.forEach((n) => buildingsWs.addRow([sanitiseCsvCell(n)]));

    const subTypesWs = wb.addWorksheet("_SubTypes", { state: "veryHidden" });
    allSubTypes.forEach((n) => subTypesWs.addRow([n]));

    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    return {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="keys-import-template.xlsx"',
      },
      body: buf,
    };
  } catch (error: any) {
    context.error("keyImportTemplate failed:", error.message);
    return errorResponse("Failed to generate template", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/bulkImportKeys ──────────────────────────────────────────────────
// Role-restricted: Admin or facilities_manager only.
// Accepts multipart/form-data with an 'file' field (XLSX).

async function bulkImportKeys(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();

  const roleCheck = await requireRole(request, BULK_CREATE_ROLES);
  if (roleCheck) return roleCheck;

  const caller = callerFromToken(token);

  let connection;
  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    if (!file) return { status: 400, jsonBody: { error: "'file' field required" } };
    if (file.size > MAX_IMPORT_BYTES) {
      return {
        status: 413,
        jsonBody: {
          error: `That file is ${(file.size / 1024 / 1024).toFixed(0)} MB. Keys sheets are normally under 1 MB; the limit is 10 MB. Save it as .xlsx and remove blank rows.`,
        },
      };
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    // Refuse zip bombs before ExcelJS unpacks the file into memory (sprint F, code review 2).
    try {
      assertSafeXlsx(buffer);
    } catch (error) {
      if (error instanceof XlsxRejectedError) return { status: 400, jsonBody: { error: error.message } };
      throw error;
    }
    const { Workbook } = await loadExcelJS();
    const wb = new Workbook();
    await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer);
    // Use "Keys" sheet by name — don't rely on index since the template has hidden reference sheets
    const ws = wb.getWorksheet("Keys") ??
      wb.worksheets.find((s) => !s.name.startsWith("_")) ??
      wb.worksheets[0];
    if (!ws) return { status: 400, jsonBody: { error: "No readable sheet found in uploaded file" } };

    // Build header→column index map from row 1
    const headerMap = new Map<string, number>();
    ws.getRow(1).eachCell((cell, colNum) => {
      const h = cellValueText(cell.value);
      if (h) headerMap.set(h, colNum);
    });

    // Rows entirely blank are skipped (and counted); anything with a value is validated, so a
    // row missing both Item Type and Building is reported rather than vanishing.
    const rows: { rowNum: number; cells: Record<string, string> }[] = [];
    let skipped = 0;
    ws.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const cells: Record<string, string> = {};
      headerMap.forEach((colNum, header) => {
        const cell = row.getCell(colNum);
        cells[header] = cellValueText(cell.value, cell.numFmt);
      });
      if (Object.values(cells).every((v) => v === "")) skipped++;
      else rows.push({ rowNum: rowNumber, cells });
    });
    if (rows.length > MAX_IMPORT_ROWS) {
      return { status: 400, jsonBody: { error: `Import at most ${MAX_IMPORT_ROWS} rows at a time` } };
    }

    connection = await createRequestConnection(token);

    // Load buildings for name→id lookup. The Keys FK references Buildings.BuildingID
    // (not Id), so we must read that column or every insert violates FK_Keys_Buildings_BuildingID.
    const buildings = await executeQuery(
      connection,
      `SELECT BuildingID, BuildingName FROM dbo.Buildings`,
      [],
    );
    const buildingMap = new Map<string, number>(
      buildings.map((b: any) => [String(b.BuildingName).toLowerCase().trim(), b.BuildingID as number]),
    );

    // Load tenancies for name→id lookup
    const tenancies = await executeQuery(connection, `SELECT TenantId AS Id, LegalName AS Name FROM dbo.Tenants`, []);
    const tenancyMap = new Map<string, number>(
      tenancies.map((t: any) => [String(t.Name).toLowerCase().trim(), t.Id as number]),
    );

    const created: number[] = [];
    const duplicatesSkipped: { keyNumber: string; buildingName: string }[] = [];
    const errors: { row: number; reason: string }[] = [];

    for (const { rowNum, cells: r } of rows) {
      const buildingName = (r["Building"] ?? "").trim();
      const keyNumber = (r["Key Number"] ?? "").trim();
      const level = (r["Level"] ?? "").trim();
      const description = (r["Description"] ?? "").trim();
      const itemType = (r["Item Type"] ?? "key").trim().toLowerCase() || "key";

      if (!buildingName || !keyNumber || !description) {
        errors.push({ row: rowNum, reason: "Building, Key Number, and Description are required" });
        continue;
      }

      if (!KEY_NUMBER_PATTERN.test(keyNumber)) {
        errors.push({ row: rowNum, reason: `Key Number "${keyNumber}": ${KEY_NUMBER_RULE}` });
        continue;
      }

      if (!(ITEM_TYPES as readonly string[]).includes(itemType)) {
        errors.push({ row: rowNum, reason: `Item Type "${itemType}" must be one of: ${ITEM_TYPES.join(", ")}` });
        continue;
      }

      const buildingId = buildingMap.get(buildingName.toLowerCase().trim());
      if (!buildingId) {
        errors.push({ row: rowNum, reason: `Building "${buildingName}" not found` });
        continue;
      }

      const tenancyName = (r["Tenancy Name"] ?? "").trim();
      const tenancyId = tenancyName ? (tenancyMap.get(tenancyName.toLowerCase().trim()) ?? null) : null;
      if (tenancyName && tenancyId === null) {
        errors.push({ row: rowNum, reason: `Tenancy "${tenancyName}" not found` });
        continue;
      }

      const subType = (r["Sub Type"] ?? "").trim() || null;
      const registration = (r["Registration"] ?? "standard").trim().toLowerCase() || "standard";
      const storageLocation = (r["Storage Location"] ?? "").trim() || null;

      if (!(REGISTRATIONS as readonly string[]).includes(registration)) {
        errors.push({ row: rowNum, reason: `Registration "${registration}" must be one of: ${REGISTRATIONS.join(", ")}` });
        continue;
      }

      if (subType) {
        const allowedSubTypes = itemType === "code" ? CODE_SUB_TYPES : KEY_SUB_TYPES;
        if (!(allowedSubTypes as readonly string[]).includes(subType)) {
          errors.push({ row: rowNum, reason: `Sub Type "${subType}" is not valid for item type "${itemType}"` });
          continue;
        }
      }

      try {
        await executeQuery(
          connection,
          `INSERT INTO dbo.Keys
             (BuildingId, TenancyId, Level, KeyNumber, ItemType, SubType,
              Registration, Description, StorageLocation,
              CreatedById, CreatedByName)
           VALUES
             (@BuildingId, @TenancyId, @Level, @KeyNumber, @ItemType, @SubType,
              @Registration, @Description, @StorageLocation,
              @CreatedById, @CreatedByName)`,
          [
            { name: "BuildingId",      type: TYPES.Int,      value: buildingId },
            { name: "TenancyId",       type: TYPES.Int,      value: tenancyId },
            { name: "Level",           type: TYPES.NVarChar,  value: level },
            { name: "KeyNumber",       type: TYPES.NVarChar,  value: keyNumber },
            { name: "ItemType",        type: TYPES.NVarChar,  value: itemType },
            { name: "SubType",         type: TYPES.NVarChar,  value: subType },
            { name: "Registration",    type: TYPES.NVarChar,  value: registration },
            { name: "Description",     type: TYPES.NVarChar,  value: description },
            { name: "StorageLocation", type: TYPES.NVarChar,  value: storageLocation },
            { name: "CreatedById",     type: TYPES.NVarChar,  value: caller.id },
            { name: "CreatedByName",   type: TYPES.NVarChar,  value: caller.name },
          ],
        );
        created.push(rowNum);
      } catch (err: any) {
        if (err.message?.includes("UQ_Keys_Building_KeyNumber")) {
          duplicatesSkipped.push({ keyNumber, buildingName });
        } else {
          errors.push({ row: rowNum, reason: err.message });
        }
      }
    }

    return {
      status: 200,
      jsonBody: { created: created.length, duplicatesSkipped, errors, skipped },
    };
  } catch (error: any) {
    context.error("bulkImportKeys failed:", error.message);
    return errorResponse("Failed to import keys", error.message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── Route registration ────────────────────────────────────────────────────────

app.http("getKeys",            { methods: ["GET"],  authLevel: "anonymous", handler: getKeys });
app.http("getKeyDetail",       { methods: ["GET"],  authLevel: "anonymous", handler: getKeyDetail });
app.http("createKey",          { methods: ["POST"], authLevel: "anonymous", handler: createKey });
app.http("updateKey",          { methods: ["PUT"],  authLevel: "anonymous", handler: updateKey });
app.http("reportKeyLost",      { methods: ["POST"], authLevel: "anonymous", handler: reportKeyLost });
app.http("deleteKey",          { methods: ["POST"], authLevel: "anonymous", handler: deleteKey });
app.http("restoreKey",         { methods: ["POST"], authLevel: "anonymous", handler: restoreKey });
app.http("checkoutKeys",       { methods: ["POST"], authLevel: "anonymous", handler: checkoutKeys });
app.http("checkinKeys",        { methods: ["POST"], authLevel: "anonymous", handler: checkinKeys });
app.http("uploadKeyPhoto",     { methods: ["POST"], authLevel: "anonymous", handler: uploadKeyPhoto });
app.http("keyImportTemplate",  { methods: ["GET"],  authLevel: "anonymous", handler: keyImportTemplate });
app.http("bulkImportKeys",     { methods: ["POST"], authLevel: "anonymous", handler: bulkImportKeys });
