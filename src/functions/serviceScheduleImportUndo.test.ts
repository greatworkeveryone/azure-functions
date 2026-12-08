/// <reference types="jest" />
import { InvocationContext } from "@azure/functions";

jest.mock("@azure/functions", () => {
  const actual = jest.requireActual("@azure/functions");
  return { ...actual, app: { http: jest.fn(), timer: jest.fn() } };
});

jest.mock("../auth", () => {
  const actual = jest.requireActual("../auth");
  return {
    ...actual,
    errorResponse: jest.fn().mockReturnValue({ jsonBody: { error: "Error" }, status: 500 }),
    extractToken: jest.fn().mockReturnValue("mock-token"),
    requireRole: jest.fn().mockResolvedValue(null),
    rolesForRequest: jest.fn().mockResolvedValue(["facilities_approval"]),
    verifiedIdentityFromRequest: jest.fn().mockResolvedValue({ email: "s@rp.com", name: "Simone", oid: "oid-s" }),
  };
});

jest.mock("../db", () => {
  const actual = jest.requireActual("../db");
  return {
    ...actual,
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    closeConnection: jest.fn(),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    createRequestConnection: jest.fn().mockResolvedValue({}),
    executeQuery: jest.fn().mockResolvedValue([]),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
  };
});

import ExcelJS from "exceljs";
import type { HttpRequest } from "@azure/functions";
import { ACTION_ROLES } from "../action-roles";
import { getServiceScheduleImports } from "./getServiceScheduleImports";
import { importServiceSchedules } from "./importServiceSchedules";
import { redoServiceScheduleImport } from "./redoServiceScheduleImport";
import { undoServiceScheduleImport } from "./undoServiceScheduleImport";
import { IMPORT_HEADERS } from "../serviceScheduleImport";
import { ledgerInserts } from "../__tests__/fixtures/ledgerCalls";
import { at, callsMatching, get, paramsOf, post, routeQueries, scheduleRow, type Row } from "../__tests__/fixtures/facilitiesHarness";

const auth = require("../auth") as { requireRole: jest.Mock };
const db = require("../db") as { commitTransaction: jest.Mock; executeQuery: jest.Mock; rollbackTransaction: jest.Mock };
const context = new InvocationContext();
const VERSION = Buffer.from([0, 0, 0, 0, 0, 0, 0, 7]);

const ARCHIVE_UPDATE = /UPDATE s\s+SET ArchivedAt = @Now/;
const RESTORE_UPDATE = /UPDATE s\s+SET ArchivedAt = NULL/;
const IMPORT_ROW_INSERT = /INSERT INTO dbo\.ServiceScheduleImports\b/;
const INSERT_SCHEDULE = /INSERT INTO dbo\.ServiceSchedules\b/;
const ITEM_INSERT = /INSERT INTO dbo\.ServiceScheduleImportItems/;
const ACTION_INSERT = /INSERT INTO dbo\.ServiceScheduleImportActions/;

/** One schedule of an import as the undo evidence query returns it: untouched unless overridden. */
const evidence = (id: number, overrides: Row = {}): Row => ({
  ArchivedAt: null, BuildingName: "Tower A", JobRuns: 0, Name: `Service ${id}`, OtherRuns: 0, SameVersion: 1, ServiceScheduleId: id, ...overrides,
});

let archivedIds: Set<number>;

function routeUndo(items: Row[]): void {
  archivedIds = new Set();
  routeQueries(db.executeQuery, [
    { match: /FROM dbo\.ServiceScheduleImports WITH \(UPDLOCK/, rows: [{ Now: new Date("2026-12-08T01:00:00Z"), RedoneAt: null, UndoneAt: null }] },
    { match: /sp_getapplock/, rows: [{ LockResult: 0 }] },
    { match: /SELECT s\.ServiceScheduleId FROM dbo\.ServiceSchedules s WITH \(UPDLOCK/, rows: [] },
    { match: /SameVersion/, rows: items },
    {
      match: ARCHIVE_UPDATE,
      rows: (params) => {
        const ids = Object.entries(params).filter(([name]) => /^K\d+$/.test(name)).map(([, value]) => Number(value));
        ids.forEach((id) => archivedIds.add(id));
        return ids.map((id) => ({ ServiceScheduleId: id }));
      },
    },
    { match: /WHERE s\.ServiceScheduleId = @Id/, rows: (params) => [scheduleRow({ ArchivedAt: archivedIds.has(Number(params.Id)) ? at("2026-12-08") : null, ServiceScheduleId: params.Id })] },
    { match: /FROM dbo\.AppUsers WHERE EntraOid/, rows: [{ UserID: 9 }] },
  ]);
}

beforeEach(() => {
  jest.clearAllMocks();
  auth.requireRole.mockResolvedValue(null);
});

describe("undoServiceScheduleImport", () => {
  it("undo leaves a schedule edited since the import alone and reports it", async () => {
    routeUndo([evidence(21), evidence(22, { SameVersion: 0 })]);
    const response = await undoServiceScheduleImport(post({ importId: 7 }), context);
    expect(response.status).toBe(200);
    expect(response.jsonBody).toMatchObject({ archived: 1, ok: true });
    const { leftAlone } = response.jsonBody as { leftAlone: Array<{ reason: string; reasonText: string; serviceScheduleId: number }> };
    expect(leftAlone).toHaveLength(1);
    expect(leftAlone[0]).toMatchObject({ reason: "edited", serviceScheduleId: 22 });
    expect(leftAlone[0].reasonText).toMatch(/edited/i);
    const [update] = callsMatching(db.executeQuery, ARCHIVE_UPDATE).map(paramsOf);
    expect(Object.values(update)).toContain(21);
    expect(Object.values(update)).not.toContain(22);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("leaves a schedule that has had a job raised, has run, or is already archived alone, saying which", async () => {
    routeUndo([
      evidence(21),
      evidence(22, { JobRuns: 1 }),
      evidence(23, { OtherRuns: 1 }),
      evidence(24, { ArchivedAt: at("2026-12-01") }),
    ]);
    const response = await undoServiceScheduleImport(post({ importId: 7 }), context);
    const { archived, leftAlone } = response.jsonBody as { archived: number; leftAlone: Array<{ reason: string; serviceScheduleId: number }> };
    expect(archived).toBe(1);
    expect(leftAlone.map((l) => [l.serviceScheduleId, l.reason])).toEqual([[22, "job_raised"], [23, "ran"], [24, "archived"]]);
  });

  it("writes nothing and says so when every schedule has to be left alone", async () => {
    routeUndo([evidence(21, { SameVersion: 0 })]);
    const response = await undoServiceScheduleImport(post({ importId: 7 }), context);
    expect(response.jsonBody).toMatchObject({ archived: 0, ok: true });
    expect(callsMatching(db.executeQuery, ACTION_INSERT)).toHaveLength(0);
    expect(ledgerInserts(db.executeQuery)).toHaveLength(0);
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("undo is ledgered with before-values, one row per schedule, and recorded in the actions log", async () => {
    routeUndo([evidence(21), evidence(22)]);
    await undoServiceScheduleImport(post({ importId: 7 }), context);
    const rows = ledgerInserts(db.executeQuery);
    expect(rows.map((r) => r.action)).toEqual(["service_schedule.archive", "service_schedule.archive"]);
    expect(rows[0].before).toMatchObject({ archivedAt: null });
    expect((rows[0].after as { archivedAt: string | null }).archivedAt).not.toBeNull();
    expect(rows[0].reason).toMatch(/import #7/i);
    expect(rows[0].correlationId).toBe(rows[1].correlationId);
    const [action] = callsMatching(db.executeQuery, ACTION_INSERT).map(paramsOf);
    expect(action).toMatchObject({ Action: "undo", ImportId: 7, LeftAlone: 0, ScheduleCount: 2 });
    // The same transaction: everything is written before the one commit.
    const commitOrder = db.commitTransaction.mock.invocationCallOrder[0];
    expect(rows.every((r) => r.order < commitOrder)).toBe(true);
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("never deletes: no DELETE statement is sent", async () => {
    routeUndo([evidence(21)]);
    await undoServiceScheduleImport(post({ importId: 7 }), context);
    expect(callsMatching(db.executeQuery, /\bDELETE\b/i)).toHaveLength(0);
  });

  it("is for managers only and writes nothing when refused", async () => {
    routeUndo([evidence(21)]);
    auth.requireRole.mockResolvedValueOnce({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect((await undoServiceScheduleImport(post({ importId: 7 }), context)).status).toBe(403);
    expect(db.executeQuery).not.toHaveBeenCalled();
  });

  it("refuses a bad import id and answers 404 for an unknown import", async () => {
    expect((await undoServiceScheduleImport(post({ importId: "7" }), context)).status).toBe(400);
    routeUndo([]);
    const original = db.executeQuery.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    db.executeQuery.mockImplementation(async (conn: unknown, sql: string, params?: unknown) =>
      /FROM dbo\.ServiceScheduleImports WITH \(UPDLOCK/.test(sql) ? [] : original(conn, sql, params));
    expect((await undoServiceScheduleImport(post({ importId: 99 }), context)).status).toBe(404);
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("answers 409 when every schedule of the import has already been undone", async () => {
    routeUndo([]);
    const response = await undoServiceScheduleImport(post({ importId: 7 }), context);
    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ code: "ALREADY_UNDONE" });
  });
});

describe("redoServiceScheduleImport", () => {
  const archivedItem = (id: number, overrides: Row = {}): Row => ({
    ArchivedAt: at("2026-12-08"), AnchorDate: at("2026-04-28"), AssetId: 12, BuildingId: 1, BuildingName: "Tower A", ContractorId: 5, IntervalCount: 6,
    IntervalUnit: "months", LocationId: null, Name: `Service ${id}`, SameVersion: 1, Scope: null, ServiceScheduleId: id, ...overrides,
  });

  function routeRedo(items: Row[], undoneAt: Date | null = new Date("2026-12-08T00:00:00Z")): void {
    archivedIds = new Set(items.map((i) => Number(i.ServiceScheduleId)));
    routeQueries(db.executeQuery, [
      { match: /FROM dbo\.ServiceScheduleImports WITH \(UPDLOCK/, rows: [{ Now: new Date("2026-12-08T02:00:00Z"), RedoneAt: null, UndoneAt: undoneAt }] },
      { match: /sp_getapplock/, rows: [{ LockResult: 0 }] },
      { match: /FROM dbo\.ServiceSchedules WHERE ArchivedAt IS NULL/, rows: [] },
      { match: /SameVersion/, rows: items },
      {
        match: RESTORE_UPDATE,
        rows: (params) => {
          const ids = Object.entries(params).filter(([name]) => /^K\d+$/.test(name)).map(([, value]) => Number(value));
          ids.forEach((id) => archivedIds.delete(id));
          return ids.map((id) => ({ ServiceScheduleId: id }));
        },
      },
      { match: /WHERE s\.ServiceScheduleId = @Id/, rows: (params) => [scheduleRow({ ArchivedAt: archivedIds.has(Number(params.Id)) ? at("2026-12-08") : null, ServiceScheduleId: params.Id })] },
      { match: /FROM dbo\.AppUsers WHERE EntraOid/, rows: [{ UserID: 9 }] },
    ]);
  }

  it("puts back the schedules the undo archived and leaves a changed one alone, ledgered and logged", async () => {
    routeRedo([archivedItem(21), archivedItem(22, { SameVersion: 0 })]);
    const response = await redoServiceScheduleImport(post({ importId: 7 }), context);
    expect(response.status).toBe(200);
    expect(response.jsonBody).toMatchObject({ ok: true, restored: 1 });
    const { leftAlone } = response.jsonBody as { leftAlone: Array<{ serviceScheduleId: number }> };
    expect(leftAlone.map((l) => l.serviceScheduleId)).toEqual([22]);
    const rows = ledgerInserts(db.executeQuery);
    expect(rows.map((r) => r.action)).toEqual(["service_schedule.restore"]);
    expect((rows[0].before as { archivedAt: string | null }).archivedAt).not.toBeNull();
    expect(rows[0].after).toMatchObject({ archivedAt: null });
    const [action] = callsMatching(db.executeQuery, ACTION_INSERT).map(paramsOf);
    expect(action).toMatchObject({ Action: "redo", LeftAlone: 1, ScheduleCount: 1 });
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("leaves a schedule alone when a live schedule with the same details now exists", async () => {
    routeRedo([archivedItem(21)]);
    const original = db.executeQuery.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    db.executeQuery.mockImplementation(async (conn: unknown, sql: string, params?: unknown) =>
      /FROM dbo\.ServiceSchedules WHERE ArchivedAt IS NULL/.test(sql)
        ? [{ AnchorDate: at("2026-04-28"), AssetId: 12, BuildingId: 1, ContractorId: 5, IntervalCount: 6, IntervalUnit: "months", LocationId: null, Name: "Service 21", Scope: null }]
        : original(conn, sql, params));
    const response = await redoServiceScheduleImport(post({ importId: 7 }), context);
    expect(response.jsonBody).toMatchObject({ restored: 0 });
    expect(callsMatching(db.executeQuery, RESTORE_UPDATE)).toHaveLength(0);
  });

  it("answers 409 when the import was never undone", async () => {
    routeRedo([archivedItem(21)], null);
    const response = await redoServiceScheduleImport(post({ importId: 7 }), context);
    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ code: "NOT_UNDONE" });
  });
});

describe("importServiceSchedules records the import", () => {
  const CHILLER = ["Tower A", "CH-01", "Six-monthly chiller service", "HVAC / mechanical", "", "Cool Air", "Y", 6, "months", "28/04/2026", 14, "", ""];

  async function upload(rows: Array<Array<string | number>>): Promise<HttpRequest> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Schedules");
    ws.addRow([...IMPORT_HEADERS]);
    rows.forEach((row) => ws.addRow(row));
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const file = { arrayBuffer: async () => buffer, name: "schedules.xlsx", size: buffer.length };
    return { formData: async () => ({ get: () => file }), headers: new Headers(), query: new URLSearchParams() } as unknown as HttpRequest;
  }

  function routeImport(prior: Row[]): void {
    let id = 40;
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"], now: new Date("2026-10-14T01:00:00Z") });
    routeQueries(db.executeQuery, [
      { match: /SELECT BuildingID, BuildingName, BuildingCode FROM dbo\.Buildings/, rows: [{ BuildingCode: "TWA", BuildingID: 1, BuildingName: "Tower A" }] },
      { match: /FROM dbo\.Assets WHERE ArchivedAt IS NULL AND AssetTag IS NOT NULL/, rows: [{ AssetId: 12, AssetTag: "CH-01", BuildingId: 1 }] },
      { match: /SELECT ContractorID, ContractorName FROM dbo\.Contractors/, rows: [{ ContractorID: 5, ContractorName: "Cool Air" }] },
      { match: /sp_getapplock/, rows: [{ LockResult: 0 }] },
      { match: /FROM dbo\.ServiceScheduleImports\b[^]*FileSha256 = @Sha/, rows: prior },
      { match: IMPORT_ROW_INSERT, rows: [{ Id: 3 }] },
      { match: /INSERT INTO dbo\.ServiceSchedules\b/, rows: () => [{ ServiceScheduleId: (id += 1) }] },
      { match: /WHERE s\.ServiceScheduleId = @Id/, rows: (params) => [scheduleRow({ ServiceScheduleId: params.Id })] },
      { match: /FROM dbo\.AppUsers WHERE EntraOid/, rows: [{ UserID: 9 }] },
    ]);
  }

  afterEach(() => jest.useRealTimers());

  it("stores the import with the file hash, and each schedule it made with its version, in the same transaction", async () => {
    routeImport([]);
    const response = await importServiceSchedules(await upload([CHILLER]), context);
    expect(response.status).toBe(200);
    expect(response.jsonBody).toMatchObject({ created: 1, importId: 3 });
    const [row] = callsMatching(db.executeQuery, IMPORT_ROW_INSERT).map(paramsOf);
    expect(row).toMatchObject({ ById: "oid-s", ByName: "Simone", FileName: "schedules.xlsx", RowTotal: 1 });
    expect(String(row.Sha)).toMatch(/^[0-9a-f]{64}$/);
    const [item] = callsMatching(db.executeQuery, ITEM_INSERT).map(paramsOf);
    expect(item).toMatchObject({ ImportId: 3, ScheduleId: 41 });
    expect(db.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("the same file imported twice is refused, naming the first import, and writes nothing", async () => {
    routeImport([{ FileName: "schedules.xlsx", Id: 3, ImportedAt: new Date("2026-10-13T01:00:00Z"), ImportedByName: "Simone" }]);
    const response = await importServiceSchedules(await upload([CHILLER]), context);
    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ code: "ALREADY_IMPORTED", previousImport: { importId: 3, importedByName: "Simone" } });
    expect(callsMatching(db.executeQuery, /INSERT INTO dbo\.ServiceSchedules\b/)).toHaveLength(0);
    expect(callsMatching(db.executeQuery, IMPORT_ROW_INSERT)).toHaveLength(0);
    expect(db.commitTransaction).not.toHaveBeenCalled();
  });

  it("a dry run of a file already imported still previews, and says it was imported before", async () => {
    routeImport([{ FileName: "schedules.xlsx", Id: 3, ImportedAt: new Date("2026-10-13T01:00:00Z"), ImportedByName: "Simone" }]);
    const request = await upload([CHILLER]);
    (request as unknown as { query: URLSearchParams }).query = new URLSearchParams({ dryRun: "true" });
    const response = await importServiceSchedules(request, context);
    expect(response.status).toBe(200);
    expect(response.jsonBody).toMatchObject({ previousImport: { importId: 3 } });
  });

  it("the same-file check counts only schedules that are still live (D3)", async () => {
    routeImport([]);
    await importServiceSchedules(await upload([CHILLER]), context);
    const check = db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1])).find((q: string) => /FileSha256 = @Sha/.test(q)) ?? "";
    expect(check).toMatch(/sc\.ArchivedAt IS NULL/);
  });

  describe("when the history tables are missing (D2)", () => {
    const missing = Object.assign(new Error("Invalid object name 'dbo.ServiceScheduleImports'."), { number: 208 });
    const routeWithoutHistory = () => {
      routeImport([]);
      const original = db.executeQuery.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
      db.executeQuery.mockImplementation(async (conn: unknown, sql: string, params?: unknown) => {
        if (/FROM dbo\.ServiceScheduleImports\b[^]*FileSha256 = @Sha/.test(sql)) throw missing;
        return original(conn, sql, params);
      });
    };

    it("the real import works as before: no history written, no same-file refusal, and the response says so", async () => {
      routeWithoutHistory();
      const response = await importServiceSchedules(await upload([CHILLER]), context);
      expect(response.status).toBe(200);
      expect(response.jsonBody).toMatchObject({ created: 1, importHistoryAvailable: false, importId: null, importHistoryNote: expect.stringMatching(/history/i) });
      expect(callsMatching(db.executeQuery, INSERT_SCHEDULE)).toHaveLength(1);
      expect(callsMatching(db.executeQuery, IMPORT_ROW_INSERT)).toHaveLength(0);
      expect(callsMatching(db.executeQuery, ITEM_INSERT)).toHaveLength(0);
    });

    it("the preview still previews", async () => {
      routeWithoutHistory();
      const request = await upload([CHILLER]);
      (request as unknown as { query: URLSearchParams }).query = new URLSearchParams({ dryRun: "true" });
      const response = await importServiceSchedules(request, context);
      expect(response.status).toBe(200);
      expect(response.jsonBody).toMatchObject({ importHistoryAvailable: false, previousImport: null, preview: [expect.objectContaining({ name: "Six-monthly chiller service" })] });
    });

    it("undo, put-back and the list answer 503 with a plain message, and write nothing", async () => {
      routeQueries(db.executeQuery, [
        { match: /FROM dbo\.ServiceScheduleImports\b/, throws: missing },
        { match: /sp_getapplock/, rows: [{ LockResult: 0 }] },
        { match: /FROM dbo\.AppUsers WHERE EntraOid/, rows: [{ UserID: 9 }] },
      ]);
      for (const response of [
        await getServiceScheduleImports(get({}), context),
        await undoServiceScheduleImport(post({ importId: 7 }), context),
        await redoServiceScheduleImport(post({ importId: 7 }), context),
      ]) {
        expect(response.status).toBe(503);
        expect(response.jsonBody).toMatchObject({ code: "IMPORT_HISTORY_UNAVAILABLE", error: expect.stringMatching(/history isn't available/) });
      }
      expect(db.commitTransaction).not.toHaveBeenCalled();
    });

    it("a missing object that is not an import history table is still an error", async () => {
      routeQueries(db.executeQuery, [{ match: /FROM dbo\.ServiceScheduleImports\b/, throws: Object.assign(new Error("Invalid object name 'dbo.Buildings'."), { number: 208 }) }]);
      expect((await getServiceScheduleImports(get({}), context)).status).toBe(500);
    });
  });
});

describe("getServiceScheduleImports", () => {
  it("lists the history with what an undo would do, and is manager-only", async () => {
    routeQueries(db.executeQuery, [
      { match: /SameVersion/, rows: [evidence(21), evidence(22, { SameVersion: 0 })].map((r) => ({ ImportId: 7, ...r })) },
      {
        match: /FROM dbo\.ServiceScheduleImports\b[^]*ORDER BY/,
        rows: [{ CreatedCount: 2, FileName: "a.xlsx", Id: 7, ImportedAt: new Date("2026-12-07T01:00:00Z"), ImportedByName: "Simone", LiveItems: 2, RowCnt: 3, SkippedCount: 1, UndoneAt: null, UndoneItems: 0 }],
      },
      { match: /FROM dbo\.ServiceScheduleImportActions/, rows: [] },
    ]);
    const response = await getServiceScheduleImports(get({}), context);
    expect(response.status).toBe(200);
    const { imports } = response.jsonBody as { imports: Array<Record<string, unknown>> };
    expect(imports[0]).toMatchObject({ canUndo: true, fileName: "a.xlsx", id: 7, state: "live", wouldArchive: 1 });
    expect((imports[0].wouldLeave as Array<{ reason: string }>)[0].reason).toBe("edited");
    auth.requireRole.mockResolvedValueOnce({ jsonBody: { error: "Forbidden" }, status: 403 });
    expect((await getServiceScheduleImports(get({}), context)).status).toBe(403);
  });

  const importRow = { CreatedCount: 2, FileName: "a.xlsx", Id: 7, ImportedAt: new Date("2026-12-07T01:00:00Z"), ImportedByName: "Simone", RowCnt: 2, SkippedCount: 0 };

  it("an import whose schedules are all archived is not undoable, and the same file is not held for good (D3)", async () => {
    routeQueries(db.executeQuery, [
      { match: /SameVersion/, rows: [evidence(21, { ArchivedAt: at("2026-12-01") })].map((r) => ({ ImportId: 7, ...r })) },
      { match: /FROM dbo\.ServiceScheduleImports\b[^]*ORDER BY/, rows: [{ ...importRow, LiveItems: 0, UndoneAt: null, UndoneItems: 0 }] },
      { match: /FROM dbo\.ServiceScheduleImportActions/, rows: [] },
    ]);
    const { imports } = (await getServiceScheduleImports(get({}), context)).jsonBody as { imports: Array<Record<string, unknown>> };
    expect(imports[0]).toMatchObject({ canUndo: false, wouldArchive: 0 });
    const sql = db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1]));
    expect(sql.find((q) => /AS LiveItems/.test(q))).toMatch(/sc\.ArchivedAt IS NULL/);
  });

  it("an import with a live untouched schedule is still undoable", async () => {
    routeQueries(db.executeQuery, [
      { match: /SameVersion/, rows: [evidence(21)].map((r) => ({ ImportId: 7, ...r })) },
      { match: /FROM dbo\.ServiceScheduleImports\b[^]*ORDER BY/, rows: [{ ...importRow, LiveItems: 1, UndoneAt: null, UndoneItems: 0 }] },
      { match: /FROM dbo\.ServiceScheduleImportActions/, rows: [] },
    ]);
    const { imports } = (await getServiceScheduleImports(get({}), context)).jsonBody as { imports: Array<Record<string, unknown>> };
    expect(imports[0]).toMatchObject({ canUndo: true, wouldBeOverdueOnPutBack: 0 });
  });

  it("a recorded run with no note counts as a run (D4)", async () => {
    routeQueries(db.executeQuery, [
      { match: /FROM dbo\.ServiceScheduleImports\b[^]*ORDER BY/, rows: [{ ...importRow, LiveItems: 1, UndoneAt: null, UndoneItems: 0 }] },
    ]);
    await getServiceScheduleImports(get({}), context);
    const sql = db.executeQuery.mock.calls.map((c: unknown[]) => String(c[1])).find((q) => /AS OtherRuns/.test(q)) ?? "";
    expect(sql).toMatch(/ISNULL\(r\.Note, N''\) = @ImportRunNote/);
    expect(sql).not.toMatch(/r\.Note = @ImportRunNote/);
  });

  it("the put-back confirm says how many restored schedules would be overdue at once; dates are not changed (D6)", async () => {
    routeQueries(db.executeQuery, [
      { match: /FROM dbo\.ServiceScheduleImports\b[^]*ORDER BY/, rows: [{ ...importRow, LiveItems: 0, UndoneAt: new Date("2026-12-02T00:00:00Z"), UndoneItems: 2 }] },
      { match: /AS OverdueCount/, rows: [{ ImportId: 7, OverdueCount: 2 }] },
      { match: /FROM dbo\.ServiceScheduleImportActions/, rows: [] },
    ]);
    const { imports } = (await getServiceScheduleImports(get({}), context)).jsonBody as { imports: Array<Record<string, unknown>> };
    expect(imports[0]).toMatchObject({ canRedo: true, state: "undone", wouldBeOverdueOnPutBack: 2 });
    const overdue = db.executeQuery.mock.calls.find((c: unknown[]) => /AS OverdueCount/.test(String(c[1])));
    expect(String(overdue?.[1])).toMatch(/s\.NextDue < @Today/);
    expect(callsMatching(db.executeQuery, /UPDATE/)).toHaveLength(0);
  });
});

describe("role gate", () => {
  it("the history, undo and redo routes sit behind the same gate as the import", () => {
    const entry = ACTION_ROLES.manageServiceSchedules;
    expect(entry.routes).toEqual(expect.arrayContaining(["importServiceSchedules", "getServiceScheduleImports", "undoServiceScheduleImport", "redoServiceScheduleImport"]));
  });
});
